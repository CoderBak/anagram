import {defaultRelease} from "../../lib/detectorReleases";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { CRASH_LIMIT, NativeTransport, RESTART_BACKOFF_MS, nativeTransport, type NativePort } from "../../lib/backend/nativeTransport";
import { NativeTransportError } from "../../lib/backend/transport";
import { trustedNativePage, validPageRequest, parseNativeReply, type NativeReply } from "../../lib/backend/nativeProtocol";
import { NativeScoreClient } from "../../lib/backend/nativeScoreClient";
import { parseComponent } from "../../lib/backend/nativeClient";
import { handleNativePageMessage } from "../../lib/backend/nativeBridge";
import { NATIVE_MESSAGE, NATIVE_UNINSTALL, PAGE_OPERATIONS } from "../../lib/backend/nativeProtocol";
import { isTransientFailure } from "../../lib/backend/retry";

function port() {
  const messages: Array<{id:string;op:string;payload:unknown}> = [];
  let receive: (value:unknown) => void = () => {};
  let disconnect: () => void = () => {};
  const p: NativePort = {
    postMessage: (value) => { messages.push(value as typeof messages[number]); },
    disconnect: vi.fn(() => disconnect()),
    onMessage: {addListener: (fn) => { receive = fn; }},
    onDisconnect: {addListener: (fn) => { disconnect = fn; }},
  };
  return {p,messages,receive:(value:unknown) => receive(value),disconnect:() => disconnect(),
    answer:(index:number,data:unknown={}) => receive({v:1,id:messages[index]!.id,ok:true,status:200,data})};
}
/** The local engine is the one in use: Native Messaging granted, as an update from a
 *  release that required it leaves it (lib/backend/engines.ts). */
function nativeGranted(): void {
  Object.assign(fakeBrowser.permissions as unknown as Record<string, unknown>, { contains: async () => true });
}
beforeEach(() => { fakeBrowser.reset(); nativeGranted(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("native port multiplexing and failure recovery", () => {
  it("shares one host between concurrent requests and matches out-of-order replies", async () => {
    const p = port(); const connect = vi.fn(() => p.p); const transport = new NativeTransport(connect);
    const first = transport.request("status"); const second = transport.request("health");
    expect(connect).toHaveBeenCalledTimes(1);
    p.answer(1,{name:"health"}); p.answer(0,{name:"status"});
    expect((await first).data).toEqual({name:"status"});
    expect((await second).data).toEqual({name:"health"}); transport.close();
  });
  it("withdraws queued text before it reaches the native host while token counts still run", async () => {
    const p = port(), transport = new NativeTransport(() => p.p);
    const controller = new AbortController();
    const first = transport.request("score", { blocks: [{ id: "a", text: "active" }] });
    const abandoned = transport.request("score", { blocks: [{ id: "b", text: "withdrawn" }] }, controller.signal);
    const cancelled = expect(abandoned).rejects.toMatchObject({ code: "cancelled" });
    const third = transport.request("score", { blocks: [{ id: "c", text: "current" }] });
    const tokens = transport.request("tokens");
    expect(p.messages.map(m => m.op)).toEqual(["score", "tokens"]);
    controller.abort();
    await cancelled;
    p.answer(1); await tokens;
    p.answer(0); await first;
    expect(p.messages.map(m => m.op)).toEqual(["score", "tokens", "score"]);
    expect(p.messages[2]!.payload).toMatchObject({ blocks: [{ text: "current" }] });
    p.answer(2); await third;
    transport.close();
  });

  it("lets visible work overtake a prefetch only after the host advertises pass scheduling", async () => {
    const p = port(), transport = new NativeTransport(() => p.p);
    const health = transport.request("health");
    p.answer(0, { interleaves_passes: true }); await health;
    const ctl = new AbortController();
    const active = transport.request("score", { priority: "background" }, ctl.signal);
    const cancelled = expect(active).rejects.toMatchObject({ code: "cancelled" });
    const waiting = transport.request("score", { priority: "background" });
    const visible = transport.request("score", { priority: "viewport" });
    expect(p.messages.map(m => m.op)).toEqual(["health", "score", "score"]);
    expect(p.messages[2]?.payload).toEqual({ priority: "viewport", interleave: true });
    ctl.abort(); await cancelled;
    expect(p.messages[3]).toMatchObject({ op: "score.cancel", payload: { id: p.messages[1]!.id } });
    p.answer(3); p.answer(2); await visible;
    expect(p.messages).toHaveLength(4);
    p.answer(1); expect(p.messages[4]?.payload).toEqual({ priority: "background" });
    p.answer(4); await waiting; transport.close();
  });

  it("prioritizes visible scores on a serial host and gives the oldest prefetch a turn under load", async () => {
    const p = port(), transport = new NativeTransport(() => p.p);
    const arrivals = ["active", "background", "near", "one", "two", "three", "four", "five"];
    const queued = arrivals.map(label => transport.request("score", {
      label, priority: label === "background" || label === "near" ? label : "viewport",
    }));
    expect(p.messages).toHaveLength(1);
    const expected = ["active", "one", "two", "three", "four", "background", "five", "near"];
    expected.forEach((label, index) => {
      expect(p.messages[index]?.payload).toMatchObject({ label });
      p.answer(index);
    });
    await Promise.all(queued);
    transport.close();
  });

  it("keeps an expedited score in flight when its prefetch ends and leaves the remaining text queued", async () => {
    const p = port(), transport = new NativeTransport(() => p.p);
    const health = transport.request("health");
    p.answer(0, { interleaves_passes: true }); await health;
    const first = transport.request("score", { priority: "background" });
    const oldest = transport.request("score", { priority: "background" });
    const visible = transport.request("score", { priority: "viewport" });
    expect(p.messages).toHaveLength(3);
    p.answer(1); await first;
    expect(p.messages).toHaveLength(3);
    p.answer(2); await visible;
    expect(p.messages[3]?.payload).toEqual({ priority: "background" });
    p.answer(3); await oldest;
    transport.close();
  });

  it("bounds held scores and advances the queue when a timed-out host replies during grace", async () => {
    vi.useFakeTimers();
    const p = port(), transport = new NativeTransport(() => p.p);
    const first = expect(transport.request("score", {}, undefined, 100)).rejects.toMatchObject({ code: "native_timeout" });
    const waiting = Array.from({ length: 7 }, () => transport.request("score"));
    await expect(transport.request("score")).rejects.toMatchObject({ code: "busy" });
    expect(p.messages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    await first;
    expect(p.messages).toHaveLength(1);
    p.answer(0);
    expect(p.messages).toHaveLength(2);
    p.answer(0); // A duplicate reply to the first score must leave the second one alone.
    expect(p.messages).toHaveLength(2);
    for (let i = 0; i < waiting.length; i++) {
      p.answer(i + 1);
      await waiting[i];
    }
    transport.close();
  });

  it("rejects outstanding work on disconnect and reconnects on a later request", async () => {
    vi.useFakeTimers(); const first = port(); const second = port();
    const connect = vi.fn().mockReturnValueOnce(first.p).mockReturnValue(second.p);
    const transport = new NativeTransport(connect);
    const pending = expect(transport.request("status")).rejects.toMatchObject({code:"native_unavailable"});
    first.disconnect(); await pending;
    await expect(transport.request("status")).rejects.toMatchObject({code:"native_unavailable"});
    await vi.advanceTimersByTimeAsync(1501);
    const next = transport.request("status"); second.answer(0); await next;
    // Late events from the retired port cannot tear down the new connection.
    first.disconnect(); const next2 = transport.request("health"); second.answer(1); await next2;
    expect(connect).toHaveBeenCalledTimes(2); transport.close();
  });
  it("cancels one request without interrupting another, ignoring late replies", async () => {
    const p = port(); const transport = new NativeTransport(() => p.p); const ctl = new AbortController();
    const cancelled = expect(transport.request("status",{},ctl.signal)).rejects.toMatchObject({code:"cancelled"});
    const other = transport.request("health"); ctl.abort(); await cancelled;
    p.answer(0); p.answer(1,{ready:true}); expect((await other).data).toEqual({ready:true});
    expect(p.p.disconnect).not.toHaveBeenCalled(); transport.close();
  });
  it("bounds a stuck request and rejects malformed host frames", async () => {
    vi.useFakeTimers(); const p = port(); const transport = new NativeTransport(() => p.p);
    const timed = expect(transport.request("status",{},undefined,100)).rejects.toMatchObject({code:"native_timeout"});
    await vi.advanceTimersByTimeAsync(100); await timed;
    const invalid = expect(transport.request("status")).rejects.toMatchObject({code:"native_protocol"});
    p.receive({v:2,id:"other",ok:true,status:200,data:{}}); await invalid;
    expect(p.p.disconnect).toHaveBeenCalledTimes(1);
  });
  it("refuses oversized requests before starting any native process", async () => {
    const connect = vi.fn(); const transport = new NativeTransport(connect);
    await expect(transport.request("score",{text:"x".repeat(1_000_001)})).rejects.toMatchObject({code:"request_too_large"});
    expect(connect).not.toHaveBeenCalled();
  });
  it("retires a startup-busy host so retry can acquire a released component lock", async () => {
    vi.useFakeTimers(); const first = port(); const second = port();
    const connect = vi.fn().mockReturnValueOnce(first.p).mockReturnValue(second.p);
    const transport = new NativeTransport(connect);
    const busy = transport.request("status");
    first.receive({v:1,id:first.messages[0]!.id,ok:false,status:409,error:{code:"busy",message:"Another browser owns the component"}});
    expect((await busy).error?.code).toBe("busy"); expect(first.p.disconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1501);
    const retried = transport.request("status"); second.answer(0,{state:"ready"});
    expect((await retried).data).toEqual({state:"ready"});
    const scoring = transport.request("score");
    second.receive({v:1,id:second.messages[1]!.id,ok:false,status:409,error:{code:"busy",message:"Scoring queue full"}});
    await scoring; expect(second.p.disconnect).not.toHaveBeenCalled(); transport.close();
  });
  it("starts a fresh host after one that could not start answers and exits", async () => {
    vi.useFakeTimers(); const first = port(); const second = port();
    const connect = vi.fn().mockReturnValueOnce(first.p).mockReturnValue(second.p);
    const transport = new NativeTransport(connect); const disconnected = vi.fn(); transport.onDisconnect(disconnected);
    const health = transport.request("health");
    first.receive({v:1,id:first.messages[0]!.id,ok:false,status:503,error:{code:"not_installed",message:"The owned native component marker is missing"}});
    first.disconnect();
    expect((await health).error?.code).toBe("not_installed"); expect(disconnected).toHaveBeenCalledTimes(1);
    await expect(transport.request("health")).rejects.toMatchObject({code:"native_unavailable"});
    await vi.advanceTimersByTimeAsync(1501);
    const retried = transport.request("health"); second.answer(0,{ok:true});
    expect((await retried).data).toEqual({ok:true}); expect(connect).toHaveBeenCalledTimes(2); transport.close();
  });
  it("reconnects an updated component even after the Settings page was closed", async () => {
    vi.useFakeTimers(); const first = port(); const second = port();
    const transport = new NativeTransport(vi.fn().mockReturnValueOnce(first.p).mockReturnValue(second.p));
    const health = transport.request("health");
    first.receive({v:1,id:first.messages[0]!.id,ok:false,status:503,error:{code:"component_updated",message:"Reconnect after update"}});
    expect((await health).error?.code).toBe("component_updated");
    expect(first.p.disconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1501);
    const retried = transport.request("health"); second.answer(0,{ok:true});
    expect((await retried).data).toEqual({ok:true}); transport.close();
  });
});

describe("a host that dies with work in flight", () => {
  type Port = ReturnType<typeof port>;
  /** Ports handed out in order; `hosts[n]` is the n-th host the transport started. */
  function hosts() {
    const started: Port[] = [];
    const connect = vi.fn(() => { const p = port(); started.push(p); return p.p; });
    return {started, connect, transport: new NativeTransport(connect)};
  }
  const statusOf = (p: Port, index: number, state: string) =>
    p.receive({v:1,id:p.messages[index]!.id,ok:true,status:200,data:{state}});
  const scoreReply = (p: Port, index: number) =>
    p.receive({v:1,id:p.messages[index]!.id,ok:true,status:200,data:{v:"3.0",results:[]}});
  /** A host that was running: it has answered a health check. */
  async function running(h: ReturnType<typeof hosts>) {
    const health = h.transport.request("health"); h.started.at(-1)!.answer(h.started.at(-1)!.messages.length - 1); await health;
  }
  /** Wait out the restart backoff and let the new host report its model loaded. */
  async function restarted(h: ReturnType<typeof hosts>, backoff: number) {
    await vi.advanceTimersByTimeAsync(backoff);
    const p = h.started.at(-1)!;
    expect(p.messages.at(-1)?.op).toBe("status");
    statusOf(p, p.messages.length - 1, "ready");
    await vi.advanceTimersByTimeAsync(0);
    return p;
  }

  it("starts it again, waits for its model and asks it what died with the first, once", async () => {
    vi.useFakeTimers(); const h = hosts(); const disconnected = vi.fn(); h.transport.onDisconnect(disconnected);
    await running(h);
    const first = h.started[0]!;
    const score = h.transport.request("score", {v:"3.0",blocks:[{id:"a",text:"text"}]});
    const done = vi.fn(); void score.then(done, done);
    first.disconnect();
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF_MS - 1);
    expect(h.connect).toHaveBeenCalledTimes(1); expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const second = h.started[1]!;
    // Loading: nothing is sent but the question how far it got.
    expect(second.messages.map((m) => m.op)).toEqual(["status"]);
    statusOf(second, 0, "loading"); await vi.advanceTimersByTimeAsync(250);
    expect(second.messages.map((m) => m.op)).toEqual(["status", "status"]);
    statusOf(second, 1, "ready"); await vi.advanceTimersByTimeAsync(0);
    expect(second.messages.map((m) => m.op)).toEqual(["status", "status", "score"]);
    expect(second.messages[2]!.payload).toEqual(first.messages[1]!.payload);
    scoreReply(second, 2);
    expect((await score).ok).toBe(true);
    expect(disconnected).not.toHaveBeenCalled(); // restarting is not down
    h.transport.close();
  });

  it("asks a restarted host that is slow to answer again, and sends what waits once its model is loaded", async () => {
    vi.useFakeTimers(); const h = hosts(); await running(h);
    const score = h.transport.request("score", {v:"3.0",blocks:[{id:"a",text:"text"}]});
    h.started[0]!.disconnect();
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF_MS);
    const second = h.started[1]!;
    await vi.advanceTimersByTimeAsync(5_000); // the first status went unanswered
    await vi.advanceTimersByTimeAsync(250);
    expect(second.messages.map((m) => m.op)).toEqual(["status", "status"]);
    statusOf(second, 1, "ready"); await vi.advanceTimersByTimeAsync(0);
    expect(second.messages.map((m) => m.op)).toEqual(["status", "status", "score"]);
    scoreReply(second, 2);
    await expect(score).resolves.toMatchObject({ok:true});
    h.transport.close();
  });

  it("holds requests made while it restarts and sends them to the new host", async () => {
    vi.useFakeTimers(); const h = hosts(); await running(h);
    const inFlight = h.transport.request("tokens", {v:"3.0",texts:["a"]});
    h.started[0]!.disconnect();
    const later = h.transport.request("score", {v:"3.0",blocks:[{id:"b",text:"later"}]});
    expect(h.connect).toHaveBeenCalledTimes(1);
    const second = await restarted(h, RESTART_BACKOFF_MS);
    expect(second.messages.map((m) => m.op)).toEqual(["status", "tokens", "score"]);
    second.answer(1, {alone:[1],following:[1],window:510}); scoreReply(second, 2);
    await expect(inFlight).resolves.toMatchObject({ok:true}); await expect(later).resolves.toMatchObject({ok:true});
    h.transport.close();
  });

  it("does not replay control operations, nor a request that was in flight when two hosts died", async () => {
    vi.useFakeTimers(); const h = hosts(); await running(h);
    const config = h.transport.request("runtime.config", {id:"cpu"});
    const score = h.transport.request("score", {v:"3.0",blocks:[{id:"a",text:"text"}]});
    const configFailed = expect(config).rejects.toMatchObject({code:"native_unavailable"});
    const scoreFailed = expect(score).rejects.toMatchObject({code:"engine_crashed"});
    h.started[0]!.disconnect(); await configFailed;
    const second = await restarted(h, RESTART_BACKOFF_MS);
    expect(second.messages.map((m) => m.op)).toEqual(["status", "score"]);
    second.disconnect(); await scoreFailed;
    h.transport.close();
  });

  it("gives up after CRASH_LIMIT deaths in a row, refuses scoring without starting a host, and a Retry starts one", async () => {
    vi.useFakeTimers(); const h = hosts(); const disconnected = vi.fn(); h.transport.onDisconnect(disconnected);
    await running(h);
    const score = h.transport.request("score", {v:"3.0",blocks:[{id:"a",text:"text"}]});
    const failed = expect(score).rejects.toMatchObject({code:"engine_crashed"});
    // Every host answers how far it got, then dies on the batch (a fresh one each time).
    let backoff = RESTART_BACKOFF_MS;
    h.started[0]!.disconnect();
    for (let crash = 2; crash < CRASH_LIMIT; crash++) {
      const next = await restarted(h, backoff); backoff *= 2;
      const again = h.transport.request("score", {v:"3.0",blocks:[{id:`x${crash}`,text:"another"}]}).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);
      next.disconnect(); void again;
    }
    const last = await restarted(h, backoff);
    last.disconnect();
    await failed;
    expect(disconnected).toHaveBeenCalledTimes(1);
    const starts = h.connect.mock.calls.length;
    await expect(h.transport.request("health")).rejects.toMatchObject({code:"engine_crashed"});
    await expect(h.transport.request("score", {})).rejects.toMatchObject({code:"engine_crashed"});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.connect).toHaveBeenCalledTimes(starts); // nothing loops
    h.transport.retry();
    const health = h.transport.request("health"); h.started.at(-1)!.answer(0, {ok:true});
    await expect(health).resolves.toMatchObject({ok:true});
    expect(h.connect).toHaveBeenCalledTimes(starts + 1);
    h.transport.close();
  });

  it("forgets earlier deaths once a batch is answered", async () => {
    vi.useFakeTimers(); const h = hosts(); await running(h);
    for (let round = 0; round < CRASH_LIMIT + 1; round++) {
      const score = h.transport.request("score", {v:"3.0",blocks:[{id:"a",text:`round ${round}`}]});
      await vi.advanceTimersByTimeAsync(0);
      h.started.at(-1)!.disconnect();
      const next = await restarted(h, RESTART_BACKOFF_MS);
      scoreReply(next, next.messages.length - 1);
      await expect(score).resolves.toMatchObject({ok:true});
    }
    h.transport.close();
  });

  it("treats a host that never answered as not there: work fails at once and a later request starts it again", async () => {
    vi.useFakeTimers(); const h = hosts(); const disconnected = vi.fn(); h.transport.onDisconnect(disconnected);
    await running(h);
    const score = h.transport.request("score", {v:"3.0",blocks:[{id:"a",text:"text"}]});
    const failed = expect(score).rejects.toMatchObject({code:"native_unavailable"});
    h.started[0]!.disconnect(); // crashed: it had answered
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF_MS);
    h.started[1]!.disconnect(); // gone before a word: stopped or uninstalled, not crashing
    await failed; expect(disconnected).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1501);
    const health = h.transport.request("health"); h.started[2]!.answer(0, {ok:true});
    await expect(health).resolves.toMatchObject({ok:true});
    h.transport.close();
  });

  it("close() during a restart ends it: what waits is rejected and no host is started", async () => {
    vi.useFakeTimers(); const h = hosts(); await running(h);
    const score = h.transport.request("score", {v:"3.0",blocks:[{id:"a",text:"text"}]});
    const failed = expect(score).rejects.toMatchObject({code:"component_updated"});
    h.started[0]!.disconnect();
    h.transport.close("component_updated", "Updated"); await failed;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.connect).toHaveBeenCalledTimes(1);
  });

  it("counts a death while the host works on a batch nobody waits for any more", async () => {
    vi.useFakeTimers(); const h = hosts(); const disconnected = vi.fn(); h.transport.onDisconnect(disconnected);
    await running(h);
    const ctl = new AbortController();
    const score = h.transport.request("score", {v:"3.0",blocks:[{id:"a",text:"text"}]}, ctl.signal);
    const cancelled = expect(score).rejects.toMatchObject({code:"cancelled"});
    ctl.abort(); await cancelled;
    h.started[0]!.disconnect(); // the host was still on it
    expect(disconnected).not.toHaveBeenCalled();
    const second = await restarted(h, RESTART_BACKOFF_MS);
    expect(second.messages.map((m) => m.op)).toEqual(["status"]); // and it is not asked again
    h.transport.close();
  });

  it("does not count an unsent score as a failed attempt when an earlier score crashes the host twice", async () => {
    vi.useFakeTimers();
    const h = hosts(); await running(h);
    const first = h.transport.request("score");
    const fails = expect(first).rejects.toMatchObject({ code: "engine_crashed" });
    const waiting = h.transport.request("score");
    h.started[0]!.disconnect();
    const second = await restarted(h, RESTART_BACKOFF_MS);
    expect(second.messages.map(m => m.op)).toEqual(["status", "score"]);
    second.disconnect(); await fails;
    const third = await restarted(h, 2 * RESTART_BACKOFF_MS);
    expect(third.messages.map(m => m.op)).toEqual(["status", "score"]);
    scoreReply(third, 1);
    expect((await waiting).ok).toBe(true);
    h.transport.close();
  });

  it("a request cancelled while it waits for the restarted host is never sent", async () => {
    vi.useFakeTimers(); const h = hosts(); await running(h);
    const ctl = new AbortController();
    const score = h.transport.request("score", {v:"3.0",blocks:[{id:"a",text:"text"}]}, ctl.signal);
    const cancelled = expect(score).rejects.toMatchObject({code:"cancelled"});
    h.started[0]!.disconnect(); ctl.abort(); await cancelled;
    const second = await restarted(h, RESTART_BACKOFF_MS);
    expect(second.messages.map((m) => m.op)).toEqual(["status"]);
    h.transport.close();
  });
});

describe("privileged native operation boundary", () => {
  const id = "a".repeat(32); const base = `chrome-extension://${id}/`;
  it("accepts our setup tab but rejects page scripts, other extensions and subframes", () => {
    expect(trustedNativePage({id,url:base+"onboarding.html",frameId:0},id,base)).toBe(true);
    expect(trustedNativePage({id,url:base+"options.html?x=1"},id,base)).toBe(true);
    for (const sender of [
      {id,url:"https://example.com/options.html"}, {id:"b".repeat(32),url:base+"options.html"},
      {id,url:base+"reader.html"}, {id,url:base+"options.html.evil"},
      {id,url:base+"options.html",frameId:1}, {url:base+"options.html"},
    ]) expect(trustedNativePage(sender,id,base)).toBe(false);
  });
  it("requires deletion confirmation and refuses arbitrary paths/commands", () => {
    expect(validPageRequest("models.delete",{confirm:true})).toBe(true);
    expect(validPageRequest("models.delete",{})).toBe(false);
    expect(validPageRequest("component.uninstall",{confirm:true,path:"/tmp/other"})).toBe(false);
    expect(validPageRequest("component.update",{url:"https://evil.example"})).toBe(false);
    expect(validPageRequest("execute",{command:"anything"})).toBe(false);
    expect(validPageRequest("runtime.benchmark",{budget_s:30})).toBe(true);
    expect(validPageRequest("runtime.benchmark",{budget_s:Infinity})).toBe(false);
  });
  it("pins an update only to a strict release version", () => {
    expect(validPageRequest("component.update",{})).toBe(true);
    expect(validPageRequest("component.update",{version:"0.6.1"})).toBe(true);
    expect(validPageRequest("component.update",{version:"10.0.12"})).toBe(true);
    for (const version of ["v0.6.1","0.6","0.6.1.2","0.6.1-rc.1","0.6.1+build","01.6.1","0.6.1 ","0.6.1\n","../0.6.1","",6,null])
      expect(validPageRequest("component.update",{version})).toBe(false);
    expect(validPageRequest("component.update",{version:"0.6.1",url:"https://evil.example"})).toBe(false);
  });
  it("accepts only an empty download payload: the profile is chosen in the terminal", () => {
    expect(validPageRequest("models.download",{})).toBe(true);
    for (const payload of [{profile:"recommended"}, {profile:"expanded"}, {profile:"all"}, {url:"https://example.com"},
      {path:"/tmp/models"}, {files:["model.safetensors"]}, null, []])
      expect(validPageRequest("models.download",payload)).toBe(false);
  });
  it("the actual bridge rejects a content-script mutation without touching the component", async () => {
    const controls = {invalidate:vi.fn(),componentReady:vi.fn(),clear:vi.fn()};
    const reply = await handleNativePageMessage({action:NATIVE_MESSAGE,op:"models.delete",payload:{confirm:true}},
      {id:fakeBrowser.runtime.id,url:"https://example.com"},controls);
    expect(reply).toMatchObject({ok:false,status:403,error:{code:"forbidden"}});
    expect(controls.invalidate).not.toHaveBeenCalled();
  });
  it("keeps active scores when setup reused the model, and still invalidates a replacement", async () => {
    const controls = { invalidate: vi.fn(), componentReady: vi.fn(), clear: vi.fn() };
    const sender = { id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL("/options.html") };
    const reply = { v: 1 as const, id: "bridge", ok: true as const, status: 200, data: { model_reused: true } };
    const request = vi.spyOn(nativeTransport(), "request").mockResolvedValue(reply);
    await handleNativePageMessage({ action: NATIVE_MESSAGE, op: "models.select", payload: { release: defaultRelease } }, sender, controls);
    await handleNativePageMessage({ action: NATIVE_MESSAGE, op: "models.download", payload: {} }, sender, controls);
    expect(controls.invalidate).not.toHaveBeenCalled();
    request.mockResolvedValue({ ...reply, data: { state: "loading" } });
    await handleNativePageMessage({ action: NATIVE_MESSAGE, op: "models.select", payload: { release: defaultRelease } }, sender, controls);
    expect(controls.invalidate).toHaveBeenCalledTimes(1);
  });

  it("drops scoring work only after operations that stop, reload or replace the engine", async () => {
    const sender = {id:fakeBrowser.runtime.id,url:fakeBrowser.runtime.getURL("/options.html")};
    const request = vi.spyOn(nativeTransport(),"request").mockResolvedValue({v:1,id:"bridge",ok:true,status:200,data:{}});
    const payloads: Record<string, Record<string, unknown>> = {"runtime.config":{id:"cpu"},"runtime.benchmark":{budget_s:30},
      "engine.settings":{idle_unload_s:600},"models.delete":{confirm:true},"component.uninstall":{confirm:true}};
    payloads["models.select"]={release:defaultRelease};
    const invalidated: string[] = [];
    for (const op of PAGE_OPERATIONS) {
      const controls = {invalidate:vi.fn(),componentReady:vi.fn(),clear:vi.fn()};
      await handleNativePageMessage({action:NATIVE_MESSAGE,op,payload:payloads[op] ?? {}},sender,controls);
      if (controls.invalidate.mock.calls.length) invalidated.push(op);
    }
    expect(request).toHaveBeenCalledTimes(PAGE_OPERATIONS.length); // every operation reached the host
    expect(invalidated).toEqual(PAGE_OPERATIONS.filter((op) => !["status","runtime","models.pause","engine.settings"].includes(op)));
  });
  it("cannot remove the extension using an invented cleanup receipt", async () => {
    const controls = {invalidate:vi.fn(),componentReady:vi.fn(),clear:vi.fn()};
    const reply = await handleNativePageMessage({action:NATIVE_UNINSTALL,receipt:"invented"},
      {id:fakeBrowser.runtime.id,url:fakeBrowser.runtime.getURL("/options.html")},controls);
    expect(reply).toMatchObject({ok:false}); expect(controls.clear).not.toHaveBeenCalled();
  });
});

const MODEL = {id:"editlens_roberta-large",ver:"verified-fp32",calibration:"editlens"};
const HEALTH = {ok:true,contract:"3.0",model:MODEL,n_buckets:4,buckets:["a","b","c","d"],max_tokens:512,device:"cpu",dtype:"fp32"};
const result = {id:"block",bucket:0,probs:[1,0,0,0],score:0};
const reply = (data:unknown) => ({v:1 as const,id:"test",ok:true,status:200,data});
describe("native scoring preserves the scoring contract", () => {
  it("preserves transient scoring failures without retrying malformed native data", async () => {
    const request = vi.fn().mockResolvedValueOnce(reply(HEALTH)).mockResolvedValueOnce({v:1,id:"score",ok:false,status:409,error:{code:"busy",message:"Queue full"}});
    const client = new NativeScoreClient(request);
    const error = await client.scoreBatch([{id:"block",text:"sample"}]).catch((e:unknown) => e);
    expect(error).toMatchObject({status:409,code:"busy"}); expect(isTransientFailure(error)).toBe(true);
    expect(isTransientFailure(new NativeTransportError("native_timeout", "Timed out"))).toBe(true);
    expect(isTransientFailure(new NativeTransportError("native_protocol", "Invalid frame"))).toBe(false);
    expect(isTransientFailure(new NativeTransportError("cancelled", "Cancelled"))).toBe(false);
  });
  it("caches health and adopts the actual producing model identity", async () => {
    const request = vi.fn().mockResolvedValueOnce(reply(HEALTH))
      .mockResolvedValueOnce(reply({v:"3.0",model:{...MODEL,ver:"verified-fp16"},results:[result]}));
    const client = new NativeScoreClient(request);
    await client.ready(); expect(client.model()).toEqual(MODEL);
    const batch = await client.scoreBatch([{id:"block",text:"sample"}]);
    expect(batch.model.ver).toBe("verified-fp16"); expect(client.model()).toEqual(batch.model);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("rejects invalid probabilities instead of showing or caching a verdict", async () => {
    const request = vi.fn().mockResolvedValueOnce(reply(HEALTH))
      .mockResolvedValueOnce(reply({v:"3.0",model:MODEL,results:[{...result,probs:[1,1,1,1]}]}));
    const client = new NativeScoreClient(request);
    await expect(client.scoreBatch([{id:"block",text:"sample"}])).rejects.toThrow(/probabilities/);
    expect(client.isUp()).toBe(false); expect(client.model().id).toBe("none");
  });
  it("does not let old health probes restore readiness after a user stops inference", async () => {
    let resolve!: (value:ReturnType<typeof reply>) => void;
    const client = new NativeScoreClient(() => new Promise((r) => {resolve=r;}));
    const started = client.ready(); client.invalidate(); resolve(reply(HEALTH)); await started;
    expect(client.isUp()).toBe(false);
  });
  it("rechecks an unavailable host after installation without assuming it is healthy", async () => {
    const request = vi.fn().mockRejectedValueOnce(new NativeTransportError("native_unavailable", "Not installed"))
      .mockResolvedValueOnce(reply(HEALTH));
    const client = new NativeScoreClient(request);
    expect((await client.status(false)).active).toBe("down");
    client.componentReady();
    expect(client.isUp()).toBe(false);
    expect((await client.status(false)).model).toEqual(MODEL);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("token counts come from the engine that scores", () => {
  const byOp = (health: unknown, tokens: (texts: string[]) => unknown) =>
    vi.fn(async (op: string, payload: unknown) => (op === "health" ? health : tokens((payload as {texts:string[]}).texts)) as NativeReply);
  it("asks for both counts and takes only an answer with both for every text", async () => {
    let answer = (texts: string[]): unknown =>
      reply({alone:texts.map((t) => t.length),following:texts.map((t) => t.length + 1),window:510});
    const request = byOp(reply(HEALTH), (texts) => answer(texts));
    const client = new NativeScoreClient(request);
    expect(await client.countTokens(["one","three"])).toEqual({alone:[3,5],following:[4,6],window:510});
    expect(request).toHaveBeenCalledWith("tokens", {v:"3.0",texts:["one","three"]}, undefined);
    answer = () => reply({alone:[1,2],following:[1],window:510});
    expect(await client.countTokens(["one","three"])).toBeNull();
    answer = () => ({v:1,id:"tokens",ok:false,status:503,error:{code:"not_ready",message:"Not ready"}});
    expect(await client.countTokens(["one"])).toBeNull();
  });
  it("answers no texts without asking", async () => {
    const request = byOp(reply(HEALTH), () => { throw new Error("asked"); });
    expect(await new NativeScoreClient(request).countTokens([])).toEqual({alone:[],following:[]});
    expect(request).not.toHaveBeenCalled();
  });
});

describe("component status validation", () => {
  const status = {schema_version:1,version:"0.4.0",home:"/owned/anagram",state:"needs_models",
    download:{status:"idle",bytes_received:0,total_bytes:100,file:null,error:null},runtime:null,
    storage:{models_bytes:0},error:null,operation:null};
  it.each(["not_ready", "engine_loading"])("refreshes %s as soon as Settings sees Ready after a restart", async (code) => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValueOnce({v:1,id:"health",ok:false,status:503,error:{code,message:"Starting"}})
      .mockResolvedValueOnce(reply(HEALTH)).mockResolvedValueOnce(reply({v:"3.0",model:MODEL,results:[result]}));
    const client = new NativeScoreClient(request);
    const sender = {id:fakeBrowser.runtime.id,url:fakeBrowser.runtime.getURL("/options.html")};
    const controls = {invalidate:()=>client.invalidate(),componentReady:()=>client.componentReady(),clear:vi.fn()};
    const poll = () => handleNativePageMessage({action:NATIVE_MESSAGE,op:"status",payload:{}},sender,controls);
    const component = vi.spyOn(nativeTransport(),"request").mockResolvedValue(reply({...status,state:"loading"}));
    await client.ready();
    const generation = client.revision();
    await poll();
    component.mockResolvedValue(reply({state:"ready"})); // malformed
    await poll();
    expect((await client.status(false)).active).toBe(code === "engine_loading" ? "loading" : "down");
    expect(request).toHaveBeenCalledTimes(1);

    // The next Settings poll is earlier than the 1.5 s health backoff.
    vi.advanceTimersByTime(1_000);
    component.mockResolvedValue(reply({...status,state:"ready"}));
    await poll();
    const [batch, health] = await Promise.all([client.scoreBatch([{id:"block",text:"sample"}]),client.status(false)]);
    expect(batch.model).toEqual(MODEL);
    expect(health.active).toBe("server");
    await poll();
    await client.ready();
    expect(client.revision()).toBe(generation);
    expect(request.mock.calls.map(([op]) => op)).toEqual(["health", "health", "score"]);
  });
  it("accepts bounded progress and truthful scheduled maintenance", () => {
    expect(parseComponent(status)?.state).toBe("needs_models");
    expect(parseComponent({...status,operation:{name:"uninstall",status:"scheduled",receipt:null}})?.operation?.status).toBe("scheduled");
  });
  it("rejects malformed progress, messages and unsupported schemas", () => {
    expect(parseComponent({...status,download:{...status.download,bytes_received:101}})).toBeNull();
    expect(parseComponent({...status,storage:{models_bytes:Infinity}})).toBeNull();
    expect(parseComponent({...status,schema_version:2})).toBeNull();
    expect(parseNativeReply({v:1,id:"x",ok:false,status:500})).toBeNull();
    expect(parseNativeReply({v:1,id:"x",ok:true,status:500,data:{}})).toBeNull();
  });
  it("accepts old components and device plans during detection, verification and reuse", () => {
    expect(parseComponent(status)?.download.plan).toBeUndefined();
    expect(parseComponent({...status,state:"downloading",download:{...status.download,status:"running",phase:"detecting",total_bytes:0}})?.download.phase).toBe("detecting");
    const plan = {devices:["Apple GPU (MPS)","CPU (arm64)"],total_bytes:100};
    const parsed = parseComponent({...status,download:{...status.download,phase:"verifying",bytes_received:100,
      plan:{...plan,profile:"recommended",files:["model.safetensors"],expanded_bytes:250}}}); // older components add profile details
    expect(parsed?.download.plan).toEqual(plan);
    expect(parsed?.download.bytes_received).toBe(100); // Reused verified files count toward preparation.
  });
  it("rejects malformed or unbounded plans instead of presenting false progress", () => {
    const plan = {devices:["CPU"],total_bytes:100};
    for (const bad of [null, {...plan,total_bytes:-1}, {...plan,total_bytes:Infinity}, {devices:["CPU"]},
      {...plan,devices:Array(65).fill("CPU")}, {...plan,devices:["x".repeat(2001)]}])
      expect(parseComponent({...status,download:{...status.download,plan:bad}})).toBeNull();
    expect(parseComponent({...status,download:{...status.download,phase:"converting"}})).toBeNull();
  });
});

describe("native scoring lifecycle generation", () => {
  it("allows an idle engine to receive score without waking it through health", async () => {
    const idle = {v:1,id:"health",ok:false,status:503,error:{code:"engine_idle",message:"Unloaded"}};
    const loading = {v:1,id:"score",ok:false,status:503,error:{code:"not_ready",message:"Loading"}};
    const request = vi.fn().mockResolvedValueOnce(idle).mockResolvedValueOnce(loading)
      .mockResolvedValueOnce(reply({v:"3.0",model:MODEL,results:[result]}));
    const client = new NativeScoreClient(request);
    await client.ready(); const generation = client.revision();
    expect(client.isUp()).toBe(false);
    expect(await client.status(false)).toMatchObject({active:"idle",model:null,server:{ok:false,code:"engine_idle"}});
    const controller = new AbortController();
    await expect(client.scoreBatch([{id:"block",text:"sample"}], controller.signal)).rejects.toMatchObject({code:"not_ready"});
    expect(client.revision()).toBe(generation);
    const batch = await client.scoreBatch([{id:"block",text:"sample"}], controller.signal);
    expect(batch.model).toEqual(MODEL);
    expect(await client.status(false)).toMatchObject({active:"server",model:MODEL,server:{ok:true}});
    expect(request.mock.calls.map(([operation]) => operation)).toEqual(["health", "score", "score"]);
    expect(request.mock.calls[1]![2]).toBe(controller.signal);
  });

  it("is down, saying why, when the engine kept dying under its work, and reads health again", async () => {
    vi.useFakeTimers();
    const crashed = new NativeTransportError("engine_crashed", "The local engine stopped unexpectedly 4 times in a row");
    const request = vi.fn().mockResolvedValueOnce(reply(HEALTH)).mockRejectedValueOnce(crashed)
      .mockRejectedValueOnce(crashed).mockResolvedValueOnce(reply(HEALTH));
    const client = new NativeScoreClient(request);
    await client.ready(); const generation = client.revision();
    await expect(client.scoreBatch([{id:"block",text:"sample"}])).rejects.toBe(crashed);
    expect(client.isUp()).toBe(false); expect(client.revision()).toBe(generation);
    client.componentReady(); // A late status from Settings must not reset the crash backoff.
    expect(await client.status(false)).toMatchObject({active:"down",server:{ok:false,code:"engine_crashed",error:crashed.message}});
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1501);
    // Its transport refuses the health read of an engine it gave up on: still down, still why.
    expect(await client.status(false)).toMatchObject({active:"down",server:{code:"engine_crashed"}});
    await vi.advanceTimersByTimeAsync(1501);
    expect(await client.status(false)).toMatchObject({active:"server",server:{ok:true}});
    expect(request.mock.calls.map(([operation]) => operation)).toEqual(["health", "score", "health", "health"]);
  });

  it("keeps the complete-document flag on the score request", async () => {
    const request = vi.fn().mockResolvedValueOnce(reply(HEALTH))
      .mockResolvedValueOnce(reply({v:"3.0",model:MODEL,results:[result]}));
    const client = new NativeScoreClient(request);
    await client.ready();
    const block = {id:"block",text:"long passage ".repeat(1700),fitted:true as const};
    await client.scoreBatch([block]);
    expect(request.mock.calls[1]?.[1]).toMatchObject({blocks:[block]});
  });

  it("keeps the engine up when it fails a batch and says the failure may be retried", async () => {
    const failed = {v:1,id:"score",ok:false,status:503,error:{code:"engine_failed",message:"The GPU runtime failed on this batch"}};
    const request = vi.fn().mockResolvedValueOnce(reply(HEALTH)).mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(reply({v:"3.0",model:MODEL,results:[result]}));
    const client = new NativeScoreClient(request);
    await client.ready(); const generation = client.revision();
    const error = await client.scoreBatch([{id:"block",text:"sample"}]).catch((e: unknown) => e);
    expect(error).toMatchObject({status:503,code:"engine_failed"}); expect(isTransientFailure(error)).toBe(true);
    expect(client.isUp()).toBe(true); expect(client.revision()).toBe(generation);
    expect((await client.scoreBatch([{id:"block",text:"sample"}])).model).toEqual(MODEL);
  });

  it("does not auto-wake an explicitly stopped component", async () => {
    const request = vi.fn().mockResolvedValue({v:1,id:"health",ok:false,status:503,error:{code:"not_ready",message:"Stopped"}});
    const client = new NativeScoreClient(request);
    await expect(client.scoreBatch([{id:"block",text:"sample"}])).rejects.toThrow(/not ready/);
    expect(request.mock.calls.map(([operation]) => operation)).toEqual(["health"]);
  });

  it("reads an in-browser engine loading its model as loading, not down, and sends it the batch", async () => {
    const loading = {v:1,id:"health",ok:false,status:503,error:{code:"engine_loading",message:"The model is loading; what is sent waits for it"}};
    const request = vi.fn().mockResolvedValueOnce(loading).mockResolvedValueOnce(reply({v:"3.0",model:MODEL,results:[result]}));
    const client = new NativeScoreClient(request);
    expect(await client.status(false)).toMatchObject({active:"loading",model:null,server:{ok:false,code:"engine_loading"}});
    expect(client.isUp()).toBe(false);
    // Within RECONNECT_MS of that health read, which is not read again: the batch is sent,
    // the engine answers once its model is in, and the client is up.
    expect((await client.scoreBatch([{id:"block",text:"sample"}])).model).toEqual(MODEL);
    expect(await client.status(false)).toMatchObject({active:"server",model:MODEL,server:{ok:true}});
    expect(request.mock.calls.map(([operation]) => operation)).toEqual(["health", "score"]);
    // A host that reports not_ready cannot accept a batch.
    const native = vi.fn().mockResolvedValue({v:1,id:"health",ok:false,status:503,error:{code:"not_ready",message:"Loading"}});
    const nativeClient = new NativeScoreClient(native);
    expect(await nativeClient.status(false)).toMatchObject({active:"down",model:null,server:{code:"not_ready"}});
    await expect(nativeClient.scoreBatch([{id:"block",text:"sample"}])).rejects.toThrow(/not ready/);
  });

  it("keeps the engine up and the other batches running when one request runs out of time", async () => {
    const { deferred } = await import("./scoreStore");
    const held = deferred<ReturnType<typeof reply>>();
    const request = vi.fn().mockResolvedValueOnce(reply(HEALTH)).mockReturnValueOnce(held.promise)
      .mockRejectedValueOnce(new NativeTransportError("native_timeout", "Local component did not answer in time"))
      .mockResolvedValueOnce(reply(HEALTH));
    const client = new NativeScoreClient(request);
    await client.ready(); const generation = client.revision();
    const running = client.scoreBatch([{id:"block",text:"a slow paragraph"}]);
    await expect(client.scoreBatch([{id:"block",text:"a paragraph queued behind it"}])).rejects.toMatchObject({code:"native_timeout"});
    expect(client.isUp()).toBe(true); expect(client.revision()).toBe(generation);
    // Health is asked again rather than assumed, and it says the engine is there.
    expect(await client.status(false)).toMatchObject({active:"server",server:{ok:true}});
    held.resolve(reply({v:"3.0",model:MODEL,results:[result]}));
    expect((await running).model).toEqual(MODEL);
    expect(request.mock.calls.map(([operation]) => operation)).toEqual(["health", "score", "score", "health"]);
  });

  it("rejects a late score after invalidate and advances on calibration changes", async () => {
    const { deferred } = await import("./scoreStore");
    const held = deferred<ReturnType<typeof reply>>();
    const request = vi.fn().mockResolvedValueOnce(reply(HEALTH)).mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(reply(HEALTH)).mockResolvedValueOnce(reply({...HEALTH,model:{...MODEL,calibration:"new"}}));
    const client = new NativeScoreClient(request);
    await client.ready(); const work = client.scoreBatch([{id:"block",text:"sample"}]);
    await Promise.resolve(); client.invalidate();
    held.resolve(reply({v:"3.0",model:MODEL,results:[result]}));
    await expect(work).rejects.toMatchObject({code:"cancelled"});
    await client.ready(); const generation = client.revision();
    await client.status(true); expect(client.revision()).toBe(generation + 1);
    const model = client.model(); model.calibration = "mutated";
    expect(client.model().calibration).toBe("new");
  });
});
