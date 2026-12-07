// test/node/portTransportTurns.test.ts — a request's timeout runs while the engine works on it,
// not while it waits its turn (lib/backend/portTransport.ts LANES). Both engines score one
// request at a time in the order it came; four batches of ten seconds each, posted at once,
// used to fail the fourth at 30 s although the engine was sound.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PortTransport, type NativePort } from "../../lib/backend/portTransport";

/** An engine that works through its score requests one at a time, `workMs` each (a request
 *  whose id is in `hang` is never answered), and answers a token count at once. */
function serialEngine(workMs: number, hang: ReadonlySet<number> = new Set()) {
  let receive: (value: unknown) => void = () => {};
  const queue: string[] = [];
  let busy = false;
  let n = 0;
  const reply = (id: string) => receive({ v: 1, id, ok: true, status: 200, data: { v: "3.0", model: { id: "m", ver: "1", calibration: "c" }, results: [] } });
  const next = (): void => {
    if (busy || queue.length === 0) return;
    const id = queue.shift()!;
    const index = n++;
    busy = true;
    if (hang.has(index)) return; // the engine never comes back from this one
    setTimeout(() => { busy = false; reply(id); next(); }, workMs);
  };
  const port: NativePort = {
    postMessage(message) {
      const { id, op } = message as { id: string; op: string };
      if (op === "tokens") { reply(id); return; }
      queue.push(id);
      next();
    },
    disconnect() { /* nothing */ },
    onMessage: { addListener: (fn) => { receive = fn; } },
    onDisconnect: { addListener: () => { /* the port stays up */ } },
  };
  return port;
}

const score = (transport: PortTransport, signal?: AbortSignal) => {
  let outcome: string | undefined;
  void transport.request("score", { v: "3.0", blocks: [{ id: "p", text: "x" }] }, signal)
    .then(() => { outcome = "answered"; }, (e: { code?: string }) => { outcome = e.code; });
  return () => outcome;
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a request's timeout starts at its turn", () => {
  it("answers four ten-second batches posted at once, the last at 40 s", async () => {
    const transport = new PortTransport(() => serialEngine(10_000), { cannotStart: "x" });
    const outcomes = [0, 1, 2, 3].map(() => score(transport));
    await vi.advanceTimersByTimeAsync(39_000);
    expect(outcomes.map((o) => o())).toEqual(["answered", "answered", "answered", undefined]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcomes.map((o) => o())).toEqual(["answered", "answered", "answered", "answered"]);
    transport.close();
  });

  it("cancels only a posted score on the supporting port, including a timed-out score", async () => {
    const port = serialEngine(50_000);
    const posts = vi.spyOn(port, "postMessage");
    const cancelScore = vi.fn();
    const transport = new PortTransport(() => port, { cannotStart: "x", cancelScore });
    const first = new AbortController();
    const outcome = score(transport, first.signal);
    first.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome()).toBe("cancelled");
    expect(cancelScore).toHaveBeenCalledExactlyOnceWith(port, (posts.mock.calls[0]![0] as { id: string }).id);
    await expect(transport.request("score", {}, first.signal)).rejects.toMatchObject({ code: "cancelled" });
    const next = score(transport);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(next()).toBe("native_timeout");
    expect(cancelScore).toHaveBeenCalledTimes(2);
    expect(cancelScore).toHaveBeenLastCalledWith(port, (posts.mock.calls[1]![0] as { id: string }).id);
    transport.close();
  });

  it("gives a browser score another timeout interval when its worker finishes a model pass", async () => {
    const port = serialEngine(45_000);
    const messages = vi.spyOn(port, "postMessage");
    const attach = vi.spyOn(port.onMessage, "addListener");
    const transport = new PortTransport(() => port, { cannotStart: "x", cancelScore: () => {} });
    const outcome = score(transport);
    const { id } = messages.mock.calls[0]![0] as { id: string };
    await vi.advanceTimersByTimeAsync(25_000);
    attach.mock.calls[0]![0]({ type: "scoreProgress", id });
    await vi.advanceTimersByTimeAsync(21_000);
    expect(outcome()).toBe("answered");
    transport.close();
  });

  it("still times out a request the engine works on for longer than its timeout", async () => {
    const transport = new PortTransport(() => serialEngine(40_000), { cannotStart: "x" });
    const first = score(transport), second = score(transport);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(first()).toBe("native_timeout");
    // The second's turn began when the first ran out of time, though the engine is still at it.
    expect(second()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second()).toBe("native_timeout");
    transport.close();
  });

  it("does not leave the requests behind a hung one waiting for ever, cancelled or not", async () => {
    const transport = new PortTransport(() => serialEngine(1_000, new Set([0])), { cannotStart: "x" });
    const controller = new AbortController();
    const first = score(transport, controller.signal), second = score(transport);
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(first()).toBe("cancelled");
    // The engine still has the cancelled one: the second waits its turn, and gets it when the
    // cancelled one has had its time.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(second()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(41_000);
    expect(second()).toBe("native_timeout");
    transport.close();
  });

  it("never makes a token count wait for a score batch's turn", async () => {
    const transport = new PortTransport(() => serialEngine(20_000), { cannotStart: "x" });
    score(transport); score(transport);
    let counted = false;
    void transport.request("tokens", { texts: ["x"] }).then(() => { counted = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(counted).toBe(true);
    transport.close();
  });
});

it.each(["timeout", "tab closes"])("a stuck native score releases the engine for another tab after %s", async reason => {
  const ports: { port: NativePort; scores: string[]; answer(id: string): void }[] = [];
  const connect = () => {
    let receive = (_message: unknown) => {};
    const scores: string[] = [];
    const answer = (id: string) => receive({ v: 1, id, ok: true, status: 200, data: { state: "ready" } });
    const port: NativePort = {
      postMessage(message) {
        const { id, op } = message as { id: string; op: string };
        if (op === "score") scores.push(id);
        else answer(id);
      },
      disconnect: vi.fn(),
      onDisconnect: { addListener() {} },
      onMessage: { addListener(fn) { receive = fn; } },
    };
    ports.push({ port, scores, answer });
    return port;
  };
  const transport = new PortTransport(connect, { cannotStart: "fixture", scoreQueueLimit: 8 });
  const tab = new AbortController();
  const first = transport.request("score", {}, tab.signal, 100).catch(e => e.code);
  const next = transport.request("score", {}, undefined, 30_000);
  await vi.advanceTimersByTimeAsync(90);
  if (reason === "tab closes") tab.abort();
  await vi.advanceTimersByTimeAsync(10);
  expect(await first).toBe(reason === "timeout" ? "native_timeout" : "cancelled");
  await vi.advanceTimersByTimeAsync(5251);
  expect(ports).toHaveLength(2);
  expect(ports[0]!.port.disconnect).toHaveBeenCalledOnce();
  expect(ports[0]!.scores).toHaveLength(1);
  expect(ports[1]!.scores).toHaveLength(1);
  ports[0]!.answer(ports[0]!.scores[0]!);
  ports[1]!.answer(ports[1]!.scores[0]!);
  await expect(next).resolves.toMatchObject({ ok: true });
  transport.close();
});

it("keeps the native connection if a timed-out pass finishes during its cancellation grace", async () => {
  const port = serialEngine(125);
  const connect = vi.fn(() => port);
  const transport = new PortTransport(connect, { cannotStart: "fixture", scoreQueueLimit: 8 });
  const first = transport.request("score", {}, undefined, 100).catch(e => e.code);
  const next = transport.request("score", {}, undefined, 1000);
  await vi.advanceTimersByTimeAsync(6000);
  expect(await first).toBe("native_timeout");
  await expect(next).resolves.toMatchObject({ ok: true });
  expect(connect).toHaveBeenCalledOnce();
  transport.close();
});
