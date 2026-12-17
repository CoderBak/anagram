// test/node/webengineHost.test.ts — the engine's worker seen as a port (lib/webengine/host.ts),
// on a fake Worker: requests wait for the engine, a crash is a disconnect, and a worker
// that let the model go while idle is ended quietly and followed by an idle one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineHost } from "../../lib/webengine/host";

class FakeWorker {
  static all: FakeWorker[] = [];
  posted: Array<{ type: string; idle?: boolean; request?: { id: string } }> = [];
  terminated = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  constructor() { FakeWorker.all.push(this); }
  postMessage(message: FakeWorker["posted"][number]): void { this.posted.push(message); }
  terminate(): void { this.terminated = true; }
  emit(data: unknown): void { this.onmessage?.({ data }); }
}

const saved = (globalThis as { Worker?: unknown }).Worker;
beforeEach(() => { FakeWorker.all = []; (globalThis as { Worker?: unknown }).Worker = FakeWorker; });
afterEach(() => { (globalThis as { Worker?: unknown }).Worker = saved; });

function host() {
  const h = new EngineHost({ workerUrl: "worker.min.mjs", init: { pin: {} as never, assets: {} as never, version: "1" } });
  const replies: unknown[] = [];
  let disconnects = 0;
  h.onMessage.addListener((r) => replies.push(r));
  h.onDisconnect.addListener(() => { disconnects++; });
  return { h, replies, disconnects: () => disconnects };
}

describe("EngineHost", () => {
  it("disconnects pending requests when browser storage or worker startup fails", () => {
    const { h, disconnects } = host();
    h.postMessage({ id: "a" });
    FakeWorker.all[0]!.emit({ type: "failed", message: "Browser storage is unavailable" });
    expect(disconnects()).toBe(1);
    expect(h.error?.message).toBe("Browser storage is unavailable");
    expect(FakeWorker.all[0]!.terminated).toBe(true);
  });
  it("queues requests until the engine is up, then passes replies on", () => {
    const { h, replies } = host();
    h.postMessage({ id: "a" });
    const w = FakeWorker.all[0]!;
    expect(w.posted).toEqual([{ type: "init", pin: {}, assets: {}, version: "1", idle: false }]);
    w.emit({ type: "ready" });
    expect(w.posted.slice(1)).toEqual([{ type: "request", request: { id: "a" } }]);
    w.emit({ type: "reply", reply: { id: "a", ok: true } });
    expect(replies).toEqual([{ id: "a", ok: true }]);
  });

  it("drops cancelled scores before startup and only sends requests that still have readers", () => {
    const { h, replies } = host();
    const cancel = { type: "cancelScore", id: "a" };
    h.postMessage(cancel);
    expect(h.running).toBe(false);
    const request = { id: "a", op: "score" };
    h.postMessage(request);
    const remaining = { id: "b", op: "score" };
    h.postMessage(remaining);
    h.postMessage(cancel);
    h.postMessage(cancel);
    const worker = FakeWorker.all[0]!;
    worker.emit({ type: "ready" });
    expect(worker.posted.slice(1)).toEqual([{ type: "request", request: remaining }]);
    expect(replies).toMatchObject([{ id: "a", ok: false, error: { code: "cancelled" } }]);
    const abort = { type: "cancelScore", id: "b" };
    h.postMessage(abort);
    expect(worker.posted.at(-1)).toEqual(abort);
    worker.emit({ type: "idle" });
    expect(worker.terminated).toBe(false);
    worker.emit({ type: "reply", reply: { id: "b", ok: false }, idle: true });
    expect(worker.terminated).toBe(true);
    expect(replies).toHaveLength(2);
  });

  it("ends an idle worker once nothing waits on it, and starts the next one idle", () => {
    const { h, replies, disconnects } = host();
    h.postMessage({ id: "a" });
    const first = FakeWorker.all[0]!;
    first.emit({ type: "ready" });
    const snapshot = {configuration:"same-pin", health:{model:{id:"previous"}}};
    first.emit({ type: "idle", snapshot });
    expect(first.terminated).toBe(false);
    first.emit({ type: "reply", reply: { id: "a" }, idle: true });
    expect(first.terminated).toBe(true);
    expect(h.running).toBe(false);
    expect(disconnects()).toBe(0);
    h.postMessage({ id: "b" });
    const second = FakeWorker.all[1]!;
    expect(second.posted[0]).toMatchObject({ type: "init", idle: true, idleSnapshot:snapshot });
    second.emit({ type: "ready" });
    second.emit({ type: "reply", reply: { id: "b" }, idle: true });
    expect(second.terminated).toBe(false);
    expect(replies).toEqual([{ id: "a" }, { id: "b" }]);
    h.disconnect();
    h.postMessage({ id: "c" });
    expect(FakeWorker.all[2]!.posted[0]).toMatchObject({ type: "init", idle: false });
    expect(FakeWorker.all[2]!.posted[0]).not.toHaveProperty("idleSnapshot", snapshot);
  });

  it("keeps a worker that a request woke before the idle notice was acted on", () => {
    const { h } = host();
    h.postMessage({ id: "a" });
    const w = FakeWorker.all[0]!;
    w.emit({ type: "ready" });
    w.emit({ type: "reply", reply: { id: "a" }, idle: false });
    h.postMessage({ id: "score" });
    w.emit({ type: "idle" });
    w.emit({ type: "reply", reply: { id: "score" }, idle: false });
    expect(w.terminated).toBe(false);
    expect(h.running).toBe(true);
    w.emit({ type: "idle" });
    expect(w.terminated).toBe(true);
  });

  it("sends an init that has to be read (the chosen tier) once it is, and no earlier", async () => {
    let give!: (init: { pin: never; assets: never; version: string }) => void;
    const h = new EngineHost({ workerUrl: "w", init: () => new Promise((resolve) => { give = resolve; }) });
    h.postMessage({ id: "a" });
    const w = FakeWorker.all[0]!;
    expect(w.posted).toEqual([]);
    give({ pin: { tier: "fp16" } as never, assets: {} as never, version: "1" });
    await Promise.resolve();
    expect(w.posted).toEqual([{ type: "init", pin: { tier: "fp16" }, assets: {}, version: "1", idle: false }]);
    w.emit({ type: "ready" });
    expect(w.posted.slice(1)).toEqual([{ type: "request", request: { id: "a" } }]);
  });

  it("gives startup its loading budget and initializes a fresh worker after it expires", async () => {
    vi.useFakeTimers();
    const init = Promise.withResolvers<{ pin: never; assets: never; version: string }>();
    const h = new EngineHost({ workerUrl: "w", init: () => init.promise });
    try {
      h.postMessage({ id: "first", op: "score" });
      vi.advanceTimersByTime(60_001);
      expect(h.running).toBe(true);
      vi.advanceTimersByTime(240_000);
      expect(FakeWorker.all[0]!.terminated).toBe(true);
      h.postMessage({ id: "next", op: "score" });
      await Promise.resolve();
      expect(h.running).toBe(true);
      init.resolve({ pin: {} as never, assets: {} as never, version: "1" });
      await Promise.resolve();
      expect(FakeWorker.all[1]!.posted[0]).toMatchObject({ type: "init" });
    } finally { h.disconnect(); vi.useRealTimers(); }
  });

  it("allows a slow model to load but retires one that hangs after worker initialization", () => {
    vi.useFakeTimers();
    const { h } = host();
    try {
      h.postMessage({ id: "a", op: "score" });
      const slow = FakeWorker.all[0]!;
      slow.emit({ type: "modelLoad", running: true });
      slow.emit({ type: "ready" });
      vi.advanceTimersByTime(240_000);
      expect(slow.terminated).toBe(false);
      slow.emit({ type: "modelLoad", running: false });
      vi.advanceTimersByTime(300_000);
      expect(slow.terminated).toBe(false);
      slow.emit({ type: "modelLoad", running: true });
      vi.advanceTimersByTime(300_001);
      expect(slow.terminated).toBe(true);
    } finally { h.disconnect(); vi.useRealTimers(); }
  });

  it("retires a worker stuck inside inference even after its tab cancels, then serves a new tab", () => {
    vi.useFakeTimers();
    const { h, replies, disconnects } = host();
    try {
      h.postMessage({ id: "a", op: "score" });
      const blocked = FakeWorker.all[0]!;
      blocked.emit({ type: "ready" });
      blocked.emit({ type: "passStarted", id: "a" });
      h.postMessage({ type: "cancelScore", id: "a" });
      vi.advanceTimersByTime(60_001);
      expect(blocked.terminated).toBe(true);
      expect(disconnects()).toBe(1);
      h.postMessage({ id: "b", op: "score" });
      const fresh = FakeWorker.all[1]!;
      fresh.emit({ type: "ready" });
      fresh.emit({ type: "passStarted", id: "b" });
      blocked.emit({ type: "scoreProgress", id: "a" });
      fresh.emit({ type: "scoreProgress", id: "b" });
      fresh.emit({ type: "reply", reply: { id: "b", ok: true } });
      vi.advanceTimersByTime(120_000);
      expect(fresh.terminated).toBe(false);
      expect(replies.at(-1)).toMatchObject({ id: "b", ok: true });
    } finally { h.disconnect(); vi.useRealTimers(); }
  });

  it("turns a crashed worker into a disconnect", () => {
    const { h, disconnects } = host();
    h.postMessage({ id: "a" });
    FakeWorker.all[0]!.onerror?.({ message: "boom" });
    expect(disconnects()).toBe(1);
    expect(h.error?.message).toBe("boom");
    expect(FakeWorker.all[0]!.terminated).toBe(true);
  });
});
