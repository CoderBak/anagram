// test/node/webengineEngine.test.ts — the in-browser engine's lifecycle and operations,
// on the in-memory store, a fake server and a fake forward pass.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, type EngineInit, type LoadedSession } from "../../lib/webengine/engine";
import { parseEngineRequest, parseScorePayload, parseTokensPayload } from "../../lib/webengine/protocol";
import { sha256Hex } from "../../lib/webengine/sha256";
import { MemoryStore } from "../../lib/webengine/storage";
import { probeRuntimes, wasmThreads, type Candidate } from "../../lib/webengine/session";
import { tinyTokenizerJson } from "../fixtures/webengine/tinyTokenizer.mjs";
import { fakeServer, FullDisk, type FakeServerOptions } from "./webengineFake";
import { parseComponent } from "../../lib/backend/nativeClient";
import { engineSetup, setupStage } from "../../lib/backend/engineSetup";

const FIXTURES = join(__dirname, "..", "fixtures", "webengine");
const MODEL = new Uint8Array(readFileSync(join(FIXTURES, "tiny.onnx")));
const LID = new Uint8Array(readFileSync(join(FIXTURES, "tiny-lid.bin")));
const TOKENIZER = new TextEncoder().encode(JSON.stringify(tinyTokenizerJson()));
const FILES = { "/model.onnx": MODEL, "/tokenizer.json": TOKENIZER };
/** The package's lid.176.ftz, as the engine fetches it: here a data: URL of `bytes`. */
const packaged = (bytes: Uint8Array) => `data:application/octet-stream;base64,${Buffer.from(bytes).toString("base64")}`;
const pin = (lid: Uint8Array = LID) => ({
  files: [
    { name: "model.onnx", size_bytes: MODEL.length, sha256: sha256Hex(MODEL), url: "https://huggingface.co/model.onnx" },
    { name: "tokenizer.json", size_bytes: TOKENIZER.length, sha256: sha256Hex(TOKENIZER), url: "https://huggingface.co/tokenizer.json" },
  ],
  lid: { name: "lid.176.ftz", size_bytes: LID.length, sha256: sha256Hex(LID), url: packaged(lid) },
  model: { id: "editlens_roberta-large", calibration: "editlens-4bucket-cosine(0.03,0.15)" },
  license: "CC-BY-NC-SA-4.0",
});
const ASSETS = { ort: "x", mjs: "x", wasm: "x" };

/** make-fixtures.py's table: what the tiny ONNX model computes. */
const row = (i: number) => [((i % 7) / 7 - 0.5) * 0.4, ((i % 11) / 11 - 0.5) * 0.4, ((i % 13) / 13 - 0.5) * 0.4, ((i % 17) / 17 - 0.5) * 0.4];
const candidates = (): Candidate[] => [
  { id: "webgpu:fp32", label: "GPU", device: "gpu", runtime: "onnxruntime-web/webgpu", precision: "fp32", experimental: false, available: true, reason: null },
  { id: "wasm:fp32", label: "CPU", device: "cpu", runtime: "onnxruntime-web/wasm", precision: "fp32", experimental: false, available: true, reason: null },
];

async function fakeSession(candidate: Candidate, model: Blob, log: string[], holdScore?: Promise<void>, onScore?: () => void): Promise<LoadedSession> {
  expect(new Uint8Array(await model.arrayBuffer())).toEqual(MODEL);
  log.push(`create ${candidate.id}`);
  return {
    info: { candidate, createMs: 5, firstRunMs: 1 },
    device: candidate.id === "webgpu:fp32" ? "webgpu" : "wasm",
    async logits(ids, mask) {
      onScore?.();
      await holdScore;
      const out = new Float32Array(ids.length * 4);
      ids.forEach((r, i) => r.forEach((id, j) => { if (mask[i]![j]) row(id).forEach((v, k) => { out[i * 4 + k]! += v; }); }));
      return out;
    },
    async release() { log.push(`release ${candidate.id}`); },
  };
}

interface Made { engine: Engine; store: MemoryStore; log: string[]; server: ReturnType<typeof fakeServer> }
function make(options: { store?: MemoryStore; server?: FakeServerOptions; failing?: string[]; probe?: Candidate[]; idle?: boolean; gpuOnly?: boolean; lid?: Uint8Array; hold?: Promise<void>; wakeTimeoutMs?: number;
  idleSnapshot?: EngineInit["idleSnapshot"]; onIdle?: EngineInit["onIdle"]; pinned?: EngineInit["pin"];
  /** Blocks a session's creation (which may honour the load's abort signal, as the real one does). */
  gate?: (candidate: Candidate, signal: AbortSignal) => Promise<void>; holdScore?: Promise<void>; onScore?: () => void } = {}): Made {
  const store = options.store ?? new MemoryStore();
  const log: string[] = [];
  const server = fakeServer(FILES, options.server);
  const engine = new Engine({
    pin: options.pinned ?? pin(options.lid), assets: ASSETS, version: "9.9.9", store, transport: server.fetch, retryWaits: [0],
    createSession: async (candidate, model, signal) => {
      if (options.failing?.includes(candidate.id)) { log.push(`fail ${candidate.id}`); throw new Error("no such device"); }
      await options.gate?.(candidate, signal);
      await options.hold; // a model that takes its time to load
      return fakeSession(candidate, model, log, options.holdScore, options.onScore);
    },
    probe: async () => options.probe ?? candidates(),
    ...(options.wakeTimeoutMs ? { wakeTimeoutMs: options.wakeTimeoutMs } : {}),
    idle: options.idle,
    idleSnapshot: options.idleSnapshot,
    gpuOnly: options.gpuOnly,
    onIdle: snapshot => { log.push("idle"); options.onIdle?.(snapshot); },
  });
  return { engine, store, log, server };
}
const ready = async (engine: Engine) => {
  for (let i = 0; i < 200; i++) {
    const { data } = await engine.handle("status", {});
    const state = (data as { state: string }).state;
    if (state === "ready" || state === "error") return data as { state: string; error: unknown };
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(5);
    else await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("never ready");
};
const fails = (p: Promise<unknown>, code: string, status: number) => expect(p).rejects.toMatchObject({ code, status });

let engines: Engine[] = [];
beforeEach(() => { engines = []; });
afterEach(async () => {
  try { for (const e of engines) await e.close(); } finally { vi.useRealTimers(); }
});
const track = (m: Made) => { engines.push(m.engine); return m; };

describe("the engine's lifecycle", () => {
  it("needs the models first, downloads them on request, verifies each and loads the model", async () => {
    const m = track(make());
    let { data } = await m.engine.handle("status", {});
    expect(data).toMatchObject({ schema_version: 1, version: "9.9.9", state: "needs_models", runtime: null, download: { status: "idle" }, storage: { models_bytes: 0 } });
    await fails(m.engine.handle("health", {}), "not_ready", 503);
    await fails(m.engine.handle("runtime", {}), "not_ready", 503);
    ({ data } = await m.engine.handle("models.download", {}));
    expect((data as { state: string }).state).toBe("downloading");
    const status = await ready(m.engine);
    expect(status.state).toBe("ready");
    ({ data } = await m.engine.handle("status", {}));
    // lid.176.ftz is the package's: setup downloads and counts the model and tokenizer only.
    const total = MODEL.length + TOKENIZER.length;
    expect(data).toMatchObject({ download: { status: "completed", phase: "complete", bytes_received: total, total_bytes: total }, storage: { models_bytes: expect.any(Number) } });
    // The model files, not the state file beside them.
    expect((data as { storage: { models_bytes: number } }).storage.models_bytes).toBe(total);
    expect(m.server.requests.map((r) => r.url)).toEqual(["https://huggingface.co/model.onnx", "https://huggingface.co/tokenizer.json"]);
    expect(await m.store.list()).toEqual(["model.onnx", "state.json", "tokenizer.json"]);
    expect(m.log).toEqual(["create webgpu:fp32"]);
    ({ data } = await m.engine.handle("health", {}));
    expect(data).toMatchObject({ ok: true, contract: "3.0", app_version: "9.9.9", model: { id: "editlens_roberta-large", calibration: "editlens-4bucket-cosine(0.03,0.15)" }, n_buckets: 4, max_tokens: 512, device: "webgpu", dtype: "fp32", lid: "fasttext-lid.176" });
    expect((data as { model: { ver: string } }).model.ver).toMatch(/^sha256:[0-9a-f]{12}-p[0-9a-f]{8}-web1$/);
    ({ data } = await m.engine.handle("runtime", {}));
    expect(data).toMatchObject({ state: "ready", active_id: "webgpu:fp32", recommended_id: "webgpu:fp32", selected_id: "webgpu:fp32", benchmark: { status: "idle", results: [{ candidate_id: "webgpu:fp32", status: "ok" }] } });
  });

  it("reads lid.176.ftz from the package whenever it loads, and refuses bytes that are not the pinned ones", async () => {
    const tampered = LID.slice();
    tampered[100] = tampered[100]! ^ 0xff;
    const m = track(make({ lid: tampered }));
    await m.engine.handle("models.download", {});
    const status = await ready(m.engine);
    expect(status).toMatchObject({ state: "error", error: { code: "not_ready", message: "lid.176.ftz in the extension is not the pinned file" } });
    expect(m.log).toEqual([]);
    expect(m.server.requests.map((r) => r.url)).not.toContain(expect.stringContaining("lid"));
  });

  it("retires a GPU lost during scoring and serves the next request on WASM", async () => {
    let lose = true;
    const m = track(make({ onScore: () => {
      if (lose) { lose = false; throw new Error("GPU device was lost"); }
    } }));
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    const request = { v: "3.0", blocks: [{ id: "a", text: "hello world" }] };
    await fails(m.engine.handle("score", request), "not_ready", 503);
    await ready(m.engine);
    expect(m.log).toEqual(["create webgpu:fp32", "release webgpu:fp32", "create wasm:fp32"]);
    expect((await m.engine.handle("score", request)).data).toMatchObject({results: [{id:"a"}]});
  });

  it("tries one fresh session after a GPU reset on a GPU-only browser", async () => {
    const m = track(make({gpuOnly: true, onScore: () => { throw new Error("GPUDeviceLost"); }}));
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    const request = {v: "3.0", blocks: [{id: "a", text: "hello world"}]};
    await fails(m.engine.handle("score", request), "not_ready", 503);
    expect((await ready(m.engine)).state).toBe("ready");
    await fails(m.engine.handle("score", request), "not_ready", 503);
    expect(await ready(m.engine)).toMatchObject({state: "error", error: {code: "webgpu_unavailable"}});
    expect(m.log).toEqual(["create webgpu:fp32", "release webgpu:fp32", "create webgpu:fp32", "release webgpu:fp32"]);
  });

  it("scores English through the gate and refuses the rest, in the contract's shapes", async () => {
    const m = track(make());
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    const { data } = await m.engine.handle("score", { v: "3.0", blocks: [
      { id: "a", text: "hello world" }, { id: "b", text: "bonjour le monde" }, { id: "c", text: "   " }, { id: "d", text: "the the" },
    ] });
    const response = data as { v: string; model: { id: string }; results: Array<Record<string, unknown>> };
    expect(response.v).toBe("3.0");
    expect(response.model.id).toBe("editlens_roberta-large");
    expect(response.results.map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
    const [a, b, c, d] = response.results;
    expect(a).toMatchObject({ lang: "en", tokens: expect.any(Number), truncated: false });
    expect(a!.lang_prob).toBe(0.535);
    expect((a!.probs as number[]).reduce((x, y) => x + y)).toBeCloseTo(1, 3);
    expect(b).toMatchObject({ bucket: 0, probs: [0.25, 0.25, 0.25, 0.25], score: 0, tokens: 0, truncated: false, lang: "fr", lang_prob: 0.529, unsupported: true });
    expect(c).toMatchObject({ bucket: 0, score: 0, tokens: 0, degraded: true });
    // The tiny model sums a fixed row per token: the expected logits are known.
    const ids = [0, ...[0, 0].map(() => 0), 2];
    void ids;
    expect(d!.tokens).toBe(4);
    const { data: counts } = await m.engine.handle("tokens", { v: "3.0", texts: ["the the", ""] });
    expect(counts).toEqual({ alone: [2, 0], following: [2, 0], window: 510 });
  });

  it("refuses malformed requests as the native host does", async () => {
    const m = track(make());
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    await fails(m.engine.handle("score", { v: "2.0", blocks: [] }), "invalid_request", 422);
    await fails(m.engine.handle("score", { v: "3.0", blocks: [{ id: "x", text: "a" }, { id: "x", text: "b" }] }), "invalid_request", 422);
    await fails(m.engine.handle("score", { v: "3.0", blocks: [{ id: "", text: "a" }] }), "invalid_request", 422);
    await fails(m.engine.handle("score", { v: "3.0", blocks: [{ id: "x", text: "a".repeat(16001) }] }), "invalid_request", 422);
    await fails(m.engine.handle("score", { v: "3.0", blocks: new Array(257).fill(0).map((_, i) => ({ id: String(i), text: "a" })) }), "invalid_request", 422);
    await fails(m.engine.handle("tokens", { v: "3.0", texts: [1] }), "invalid_request", 422);
    await fails(m.engine.handle("status", { extra: 1 }), "invalid_request", 422);
    await fails(m.engine.handle("engine.settings", { idle_unload_s: 30 }), "invalid_request", 422);
    await fails(m.engine.handle("models.delete", { confirm: false }), "invalid_request", 422);
    await fails(m.engine.handle("runtime.config", { id: "nope" }), "invalid_request", 422);
    expect(parseEngineRequest({ v: 1, id: "a-1", op: "status", payload: {} })).not.toBeNull();
    expect(parseEngineRequest({ v: 1, id: "a-1", op: "component.update", payload: {} })).toBeNull();
    expect(parseEngineRequest({ v: 1, id: "bad id", op: "status", payload: {} })).toBeNull();
    expect(parseEngineRequest({ v: 1, id: "a", op: "status", payload: {}, more: 1 })).toBeNull();
    expect(() => parseScorePayload({ v: "3.0" })).not.toThrow();
    expect(() => parseTokensPayload({ v: "3.0", texts: ["a".repeat(16000), "b".repeat(16000)].concat(new Array(15).fill("c".repeat(16000))) })).toThrow();
  });

  it("pauses a download, resumes it from where it stopped, and carries on after a restart", async () => {
    const m = track(make({ server: { stallAfter: 2000 } }));
    await m.engine.handle("models.download", {});
    await new Promise((r) => setTimeout(r, 30));
    let { data } = await m.engine.handle("status", {});
    expect(data).toMatchObject({ state: "downloading", download: { status: "running", phase: "downloading", file: "model.onnx", bytes_received: 2000 } });
    ({ data } = await m.engine.handle("models.pause", {}));
    expect(data).toMatchObject({ state: "paused", download: { status: "paused", bytes_received: 2000 } });
    await fails(m.engine.handle("models.pause", {}), "busy", 409);
    expect(await m.store.size("model.onnx.part")).toBe(2000);
    // A new engine over the same store (the browser restarted): still paused, then resumed.
    await m.engine.close();
    const next = track(make({ store: m.store }));
    ({ data } = await next.engine.handle("status", {}));
    expect(data).toMatchObject({ state: "paused", download: { status: "paused" } });
    await next.engine.handle("engine.resume", {});
    expect((await ready(next.engine)).state).toBe("ready");
    expect(next.server.requests[0]).toEqual({ url: "https://huggingface.co/model.onnx", range: "bytes=2000-" });
  });

  it("says it is retrying a dropped connection only until the bytes come again", async () => {
    // The first answer is cut after 50 bytes; the retry's delivers 200 more and then waits.
    const cut = fakeServer(FILES, { cutAfter: 50 }), slow = fakeServer(FILES, { stallAfter: 200 });
    let calls = 0;
    const engine = new Engine({
      pin: pin(), assets: ASSETS, version: "9.9.9", store: new MemoryStore(), retryWaits: [20],
      transport: ((url: string, init?: RequestInit) => (calls++ === 0 ? cut : slow).fetch(url, init)) as typeof fetch,
      createSession: async (candidate, model) => fakeSession(candidate, model, []), probe: async () => candidates(),
    });
    engines.push(engine);
    await engine.handle("models.download", {});
    type Download = { status: string; bytes_received: number; detail: string | null };
    const seen: Download[] = [];
    for (let i = 0; i < 400 && seen.at(-1)?.bytes_received !== 250; i++) {
      seen.push(((await engine.handle("status", {})).data as { download: Download }).download);
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(seen.some((d) => d.detail === "Retrying model.onnx in 0 s")).toBe(true);
    expect(seen.at(-1)).toMatchObject({ status: "running", bytes_received: 250, detail: null });
  });

  it("downloads both files from hf-mirror.com where Hugging Face is blocked, and says so all the way", async () => {
    const mirror = fakeServer(FILES, { stallAfter: 300 });
    const hosts: string[] = [];
    const mirrored = pin();
    for (const file of mirrored.files) Object.assign(file, { url: `https://huggingface.co/${file.name}`, mirrors: [`https://hf-mirror.com/${file.name}`] });
    const engine = new Engine({
      pin: mirrored, assets: ASSETS, version: "9.9.9", store: new MemoryStore(), retryWaits: [0],
      transport: (async (url: string, init?: RequestInit) => {
        hosts.push(new URL(url).hostname);
        if (new URL(url).hostname === "huggingface.co") throw new TypeError("Failed to fetch");
        return mirror.fetch(url, init);
      }) as typeof fetch,
      createSession: async (candidate, model) => fakeSession(candidate, model, []), probe: async () => candidates(),
    });
    engines.push(engine);
    await engine.handle("models.download", {});
    type Download = { status: string; bytes_received: number; detail: string | null };
    let last: Download | undefined;
    for (let i = 0; i < 400 && last?.bytes_received !== 300; i++) {
      last = ((await engine.handle("status", {})).data as { download: Download }).download;
      await new Promise((r) => setTimeout(r, 2));
    }
    // Bytes keep coming from the mirror, and the notice stays: it is where they come from.
    expect(last).toMatchObject({ status: "running", bytes_received: 300, detail: "Hugging Face is unreachable; downloading from hf-mirror.com" });
    expect(setupStage(parseComponent((await engine.handle("status", {})).data)!)).toMatchObject({ stage: "downloading", mirror: "hf-mirror.com", retrying: false });
    expect(hosts).toEqual(["huggingface.co", "hf-mirror.com"]);
  });

  it("reports a failed download and retries it on request", async () => {
    const m = track(make({ server: { status: 500 } }));
    await m.engine.handle("models.download", {});
    const status = await ready(m.engine);
    expect(status).toMatchObject({ state: "error", error: { code: "download_failed" }, download: { status: "failed" } });
    m.server.options.status = undefined;
    await m.engine.handle("models.download", {});
    expect((await ready(m.engine)).state).toBe("ready");
  });

  it("stops at once on a disk that fills up mid-download, says how much room to make, and Retry carries on from the part", async () => {
    // The state file is written first; then 2,000 bytes of the model fit, and every write after
    // that, the state file's included, is refused as a full disk refuses it.
    const store = new FullDisk(Infinity);
    const m = track(make({ store }));
    await m.engine.handle("status", {});
    store.room = store.used() + 400 + 2000;
    await m.engine.handle("models.download", {});
    const status = await ready(m.engine) as unknown as { state: string; download: { error: string } };
    expect(status).toMatchObject({ state: "error", error: { code: "download_failed" }, download: { status: "failed", file: "model.onnx" } });
    expect(status.download.error).toBe("There is not enough free disk space for model.onnx");
    // One request, no retry; the part keeps every byte the disk took.
    expect(m.server.requests).toEqual([{ url: "https://huggingface.co/model.onnx", range: null }]);
    const kept = (await store.size("model.onnx.part"))!;
    expect(kept).toBeGreaterThan(1900);
    // What the setup page, the popup and the panel make of it: a disk-full failure, and the
    // room it asks for is what is left to download.
    const snapshot = parseComponent(status)!;
    const stage = setupStage(snapshot);
    const total = MODEL.length + TOKENIZER.length;
    expect(stage).toMatchObject({ stage: "failed", failure: "storage", total });
    expect(stage.stage === "failed" && stage.total - stage.received).toBe(total - kept);
    expect(engineSetup(snapshot)).toEqual({ state: "failed", percent: Math.floor((kept * 100) / total), failure: "storage" });
    // The browser restarts, the disk still full: the same failure is said, over the same bytes.
    await m.engine.close();
    const next = track(make({ store }));
    let again: { download: { status: string; error: string } } | undefined;
    for (let i = 0; i < 200 && again?.download.status !== "failed"; i++) {
      again = (await next.engine.handle("status", {})).data as typeof again;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(again!.download).toMatchObject({ status: "failed", error: "There is not enough free disk space for model.onnx" });
    expect(await store.size("model.onnx.part")).toBe(kept);
    // Room again, and Retry: the rest of the model only, then the tokenizer, then ready.
    store.room = Infinity;
    await next.engine.handle("models.download", {});
    expect((await ready(next.engine)).state).toBe("ready");
    expect(next.server.requests.at(-2)).toEqual({ url: "https://huggingface.co/model.onnx", range: `bytes=${kept}-` });
  });

  it("says why a failed download stopped after a restart too", async () => {
    const m = track(make({ server: { status: 404 } }));
    await m.engine.handle("models.download", {});
    const failed = (await ready(m.engine) as unknown as { download: { error: string } }).download.error;
    expect(failed).toBe("The server answered model.onnx with status 404");
    await m.engine.close();
    const next = track(make({ store: m.store }));
    const { data } = await next.engine.handle("status", {});
    expect(data).toMatchObject({ state: "needs_models", download: { status: "failed", error: failed }, error: { code: "download_failed", message: failed } });
    expect(next.server.requests).toEqual([]);
  });

  it("keeps no idle timer before setup, while unloading is disabled, or after a stop", async () => {
    vi.useFakeTimers();
    const { engine } = track(make());
    await engine.handle("status", {});
    expect(vi.getTimerCount()).toBe(0);
    await engine.handle("models.download", {});
    await ready(engine);
    expect(vi.getTimerCount()).toBe(1);
    await engine.handle("engine.settings", { idle_unload_s: 0 });
    expect(vi.getTimerCount()).toBe(0);
    await engine.handle("engine.settings", { idle_unload_s: 60 });
    expect(vi.getTimerCount()).toBe(1);
    await engine.handle("engine.stop", {});
    expect(vi.getTimerCount()).toBe(0);
  });

  it("extends the unload deadline for token counts and waits for an active score to finish", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const m = track(make({ holdScore: new Promise<void>(resolve => { finish = resolve; }) }));
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    await m.engine.handle("engine.settings", { idle_unload_s: 60 });
    await vi.advanceTimersByTimeAsync(55_000);
    await m.engine.handle("tokens", { v: "3.0", texts: ["hello"] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(m.log).toEqual(["create webgpu:fp32"]);
    const score = m.engine.handle("score", { v: "3.0", blocks: [{ id: "a", text: "hello world" }] });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(m.log).toEqual(["create webgpu:fp32"]);
    finish();
    await score;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(m.engine.idle).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(m.engine.idle).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains a verified model across an idle worker restart only for the same runtime and inputs", async () => {
    vi.useFakeTimers();
    let snapshot: EngineInit["idleSnapshot"];
    const first = track(make({onIdle: value => { snapshot = structuredClone(value); }}));
    await first.engine.handle("models.download", {});
    await ready(first.engine);
    const health = (await first.engine.handle("health", {})).data;
    await first.engine.handle("engine.settings", {idle_unload_s: 60});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(snapshot).toBeDefined();
    expect(first.engine.idleHealth).toEqual(health);
    await first.engine.close();
    const options = {store: first.store, idle: true, idleSnapshot: snapshot};
    const resumed = track(make(options));
    await resumed.engine.start();
    await fails(resumed.engine.handle("health", {}), "engine_idle", 503);
    expect(resumed.engine.idleHealth).toEqual(health);
    expect(resumed.log).toEqual([]);
    const changed = track(make({...options, probe:candidates().slice(1)}));
    await changed.engine.start();
    expect(changed.engine.idle).toBe(true);
    expect(changed.engine.idleHealth).toBeNull();
    const replacement = LID.slice();
    replacement[0] = replacement[0]! ^ 1;
    const pinned = pin(replacement);
    pinned.lid.sha256 = sha256Hex(replacement);
    const newInput = track(make({...options, pinned}));
    await newInput.engine.start();
    expect(newInput.engine.idle).toBe(true);
    expect(newInput.engine.idleHealth).toBeNull();
    await resumed.engine.handle("engine.stop", {});
    expect(resumed.engine.idleHealth).toBeNull();
  });

  it("keeps the last automatic CPU scores while idle even if a GPU becomes available again", async () => {
    vi.useFakeTimers();
    let snapshot: EngineInit["idleSnapshot"];
    const first = track(make({failing: ["webgpu:fp32"], onIdle: value => { snapshot = structuredClone(value); }}));
    await first.engine.handle("models.download", {});
    await ready(first.engine);
    const health = (await first.engine.handle("health", {})).data;
    expect(health).toMatchObject({device:"wasm"});
    await first.engine.handle("engine.settings", {idle_unload_s:60});
    await vi.advanceTimersByTimeAsync(60_000);
    await first.engine.close();

    const resumed = track(make({store:first.store, idle:true, idleSnapshot:snapshot}));
    await resumed.engine.start();
    expect(resumed.engine.idleHealth).toEqual(health);
    expect(resumed.log).toEqual([]);
    await resumed.engine.handle("score", {v:"3.0", blocks:[{id:"a", text:"hello world"}]});
    expect(resumed.log).toEqual(["create webgpu:fp32"]);
    expect(resumed.engine.idleHealth).toBeNull();
    expect((await resumed.engine.handle("health", {})).data).toMatchObject({device:"webgpu"});
  });

  it.each(["engine.resume", "models.download"] as const)("rechecks an exhausted runtime list on %s without another download", async op => {
    const failing = ["webgpu:fp32", "wasm:fp32"];
    const m = track(make({failing}));
    await m.engine.handle("models.download", {});
    expect((await ready(m.engine)).state).toBe("error");
    const downloads = m.server.requests.length;
    failing.length = 0;
    await m.engine.handle(op, {});
    expect((await ready(m.engine)).state).toBe("ready");
    expect(m.server.requests).toHaveLength(downloads);
    expect(m.log).toEqual(["fail webgpu:fp32", "fail wasm:fp32", "create webgpu:fp32"]);
  });

  it("rechecks the last working model once if both devices fail to wake, then leaves Retry usable", async () => {
    vi.useFakeTimers();
    let failures = 0;
    const attempts: string[] = [];
    const m = track(make({gate: async candidate => {
      attempts.push(candidate.id);
      if (failures > 0) { failures--; throw Error("temporary session failure"); }
    }}));
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    await m.engine.handle("engine.settings", {idle_unload_s:60});
    const score = () => m.engine.handle("score", {v:"3.0", blocks:[{id:"a", text:"hello world"}]});
    await vi.advanceTimersByTimeAsync(60_000);
    failures = 2;
    await score();
    expect(attempts).toEqual(["webgpu:fp32", "webgpu:fp32", "wasm:fp32", "webgpu:fp32"]);
    await vi.advanceTimersByTimeAsync(60_000);
    failures = 100;
    await fails(score(), "not_ready", 503);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(attempts.length).toBeLessThanOrEqual(8);
    expect((await ready(m.engine)).state).toBe("error");
    failures = 0;
    await m.engine.handle("engine.resume", {});
    expect((await ready(m.engine)).state).toBe("ready");
  });

  it("lets the model go when idle and loads it again for the next score", async () => {
    vi.useFakeTimers();
    const m = track(make());
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    await m.engine.handle("engine.settings", { idle_unload_s: 60 });
    await vi.advanceTimersByTimeAsync(60_000);
    let { data } = await m.engine.handle("status", {});
    expect(data).toMatchObject({ state: "idle", runtime: { state: "idle", active_id: null } });
    expect(m.log).toEqual(["create webgpu:fp32", "release webgpu:fp32", "idle"]);
    await fails(m.engine.handle("health", {}), "engine_idle", 503);
    ({ data } = await m.engine.handle("score", { v: "3.0", blocks: [{ id: "a", text: "hello world" }] }));
    expect((data as { results: Array<{ lang: string }> }).results[0]!.lang).toBe("en");
    expect(m.log).toEqual(["create webgpu:fp32", "release webgpu:fp32", "idle", "create webgpu:fp32"]);
    ({ data } = await m.engine.handle("status", {}));
    expect((data as { state: string }).state).toBe("ready");
    expect(vi.getTimerCount()).toBe(1);
  }, 10_000);

  it("warms an idle model on request, which the first score then finds loaded, and lets a warmed model go when nothing asks", async () => {
    vi.useFakeTimers();
    const m = track(make());
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    await m.engine.handle("engine.settings", { idle_unload_s: 60 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.log).toEqual(["create webgpu:fp32", "release webgpu:fp32", "idle"]);
    // Warmed: it loads without a score, and answers one with the model already in.
    let { data } = await m.engine.handle("warm", {});
    expect(data).toEqual({ state: "loading" });
    expect((await ready(m.engine)).state).toBe("ready");
    expect(m.log.at(-1)).toBe("create webgpu:fp32");
    ({ data } = await m.engine.handle("score", { v: "3.0", blocks: [{ id: "a", text: "hello world" }] }));
    expect((data as { results: Array<{ lang: string }> }).results[0]!.lang).toBe("en");
    expect(m.log.filter((l) => l.startsWith("create"))).toHaveLength(2);
    // A warm-up of a loaded model changes nothing, not even the idle clock: sixty seconds
    // after the score, warmed again all along, the model is let go as it would be anyway.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      ({ data } = await m.engine.handle("warm", {}));
      expect(data).toEqual({ state: "ready" });
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await m.engine.handle("status", {})).data).toMatchObject({ state: "idle" });
    // Warmed and then never asked for: let go after the idle time too.
    await m.engine.handle("warm", {});
    expect((await ready(m.engine)).state).toBe("ready");
    const idles = m.log.filter((l) => l === "idle").length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await m.engine.handle("status", {})).data).toMatchObject({ state: "idle" });
    expect(m.log.filter((l) => l === "idle")).toHaveLength(idles + 1);
  }, 15_000);

  it("warms nothing that is not set up, and nothing it was not asked to", async () => {
    const m = track(make());
    expect((await m.engine.handle("warm", {})).data).toEqual({ state: "needs_models" });
    await fails(m.engine.handle("warm", { now: true }), "invalid_request", 422);
    expect(m.log).toEqual([]);
    expect(m.server.requests).toEqual([]);
    // A worker that starts idle after an idle one loads on a warm-up as it would on a score.
    const first = track(make());
    await first.engine.handle("models.download", {});
    await ready(first.engine);
    await first.engine.close();
    const next = track(make({ store: first.store, idle: true }));
    expect((await next.engine.handle("warm", {})).data).toEqual({ state: "loading" });
    expect((await ready(next.engine)).state).toBe("ready");
    expect(next.log).toEqual(["create webgpu:fp32"]);
  });

  it("shares the tokenizer read for idle counts and discards an answer after Stop", async () => {
    const first = track(make());
    await first.engine.handle("models.download", {});
    await ready(first.engine);
    await first.engine.close();
    const m = track(make({ store: first.store, idle: true }));
    await m.engine.start();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = m.store.read.bind(m.store);
    const opened = vi.spyOn(m.store, "read").mockImplementation(async name => {
      if (name === "tokenizer.json") { entered.resolve(); await resume.promise; }
      return read(name);
    });
    const count = () => m.engine.handle("tokens", { v: "3.0", texts: ["the"] });
    const one = count(), two = count();
    await entered.promise;
    await m.engine.handle("engine.stop", {});
    resume.resolve();
    await Promise.all([fails(one, "not_ready", 503), fails(two, "not_ready", 503)]);
    expect(opened.mock.calls.filter(([name]) => name === "tokenizer.json")).toHaveLength(1);
    expect(m.log).toEqual([]);
  });

  it("starts idle in the worker that follows an idle one, and loads for the next score", async () => {
    const first = track(make());
    await first.engine.handle("models.download", {});
    await ready(first.engine);
    await first.engine.close();
    const m = track(make({ store: first.store, idle: true }));
    let { data } = await m.engine.handle("status", {});
    expect(data).toMatchObject({ state: "idle", runtime: { state: "idle", active_id: null } });
    await fails(m.engine.handle("health", {}), "engine_idle", 503);
    const counts = await m.engine.handle("tokens", { v: "3.0", texts: ["the", ""] });
    expect(counts.data).toMatchObject({ alone: [1, 0], following: [1, 0] });
    expect(m.engine.idle).toBe(true);
    expect(m.log).toEqual([]);
    ({ data } = await m.engine.handle("score", { v: "3.0", blocks: [{ id: "a", text: "hello world" }] }));
    expect((data as { results: Array<{ lang: string }> }).results[0]!.lang).toBe("en");
    expect(m.log).toEqual(["create webgpu:fp32"]);
    expect(m.server.requests).toEqual([]);
  });

  it("says it is loading, not down, while the model loads, and holds a score until it is in", async () => {
    const first = track(make());
    await first.engine.handle("models.download", {});
    await ready(first.engine);
    await first.engine.close();
    let loaded!: () => void;
    const m = track(make({ store: first.store, hold: new Promise<void>((resolve) => { loaded = resolve; }) }));
    expect(((await m.engine.handle("status", {})).data as { state: string }).state).toBe("loading");
    await fails(m.engine.handle("health", {}), "engine_loading", 503);
    let answered = false;
    const score = m.engine.handle("score", { v: "3.0", blocks: [{ id: "a", text: "hello world" }] }).finally(() => { answered = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(answered).toBe(false);
    loaded();
    expect(((await score).data as { results: Array<{ lang: string }> }).results[0]!.lang).toBe("en");
    expect((await m.engine.handle("health", {})).data).toMatchObject({ ok: true, device: "webgpu" });
  });

  it("restarts a load cleanly when the runtime is chosen during it, and marks no candidate unavailable for being cancelled", async () => {
    const entered: string[] = [];
    // The first session's creation hangs until the load is aborted, and then fails as the real one does.
    const gate = (candidate: Candidate, signal: AbortSignal): Promise<void> => {
      entered.push(candidate.id);
      if (entered.length > 1) return Promise.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
    };
    const m = track(make({ gate }));
    await m.engine.handle("models.download", {});
    for (let i = 0; i < 200 && entered.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(entered).toEqual(["webgpu:fp32"]);
    expect(((await m.engine.handle("status", {})).data as { state: string }).state).toBe("loading");
    let { data } = await m.engine.handle("runtime.config", { id: "wasm:fp32" });
    expect(data).toMatchObject({ selected_id: "wasm:fp32", candidates: [{ id: "webgpu:fp32", available: true, reason: null }, { id: "wasm:fp32", available: true }] });
    expect((await ready(m.engine)).state).toBe("ready");
    expect(entered).toEqual(["webgpu:fp32", "wasm:fp32"]);
    ({ data } = await m.engine.handle("runtime", {}));
    // Nothing was marked "Failed to load: cancelled"; the GPU is still there to choose.
    expect(data).toMatchObject({ state: "ready", active_id: "wasm:fp32", error: null, candidates: [{ id: "webgpu:fp32", available: true, reason: null }, { id: "wasm:fp32", available: true, reason: null }] });
    expect(JSON.stringify(data)).not.toContain("cancelled");
    await m.engine.handle("runtime.config", { id: "webgpu:fp32" });
    expect((await ready(m.engine)).state).toBe("ready");
    expect((await m.engine.handle("health", {})).data).toMatchObject({ device: "webgpu" });
  });

  it("holds a score for a model that is still loading past the old wake time, up to its own bound", async () => {
    const first = track(make());
    await first.engine.handle("models.download", {});
    await ready(first.engine);
    await first.engine.close();
    // The default waits minutes (the old 25 s answered "still loading" and the page asked again, in a cycle).
    let loaded!: () => void;
    const slow = track(make({ store: first.store, hold: new Promise<void>((resolve) => { loaded = resolve; }) }));
    const score = slow.engine.handle("score", { v: "3.0", blocks: [{ id: "a", text: "hello world" }] });
    const reader = new AbortController();
    const abandoned = slow.engine.handle("score", { v: "3.0", blocks: [{ id: "b", text: "hello world" }] }, reader.signal);
    await new Promise((r) => setTimeout(r, 120));
    reader.abort();
    try { await expect(abandoned).rejects.toMatchObject({name: "AbortError"}); }
    finally { loaded(); }
    expect(((await score).data as { results: Array<{ lang: string }> }).results[0]!.lang).toBe("en");
    // A load that hangs is still answered, at the bound.
    const hung = track(make({ store: first.store, wakeTimeoutMs: 60, gate: (_c, signal) => new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })) }));
    await fails(hung.engine.handle("score", { v: "3.0", blocks: [{ id: "a", text: "hello world" }] }), "not_ready", 503);
  });

  it("stops and resumes, and deletes the model files", async () => {
    const m = track(make());
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    let { data } = await m.engine.handle("engine.stop", {});
    expect(data).toMatchObject({ state: "stopped" });
    expect(m.log).toContain("release webgpu:fp32");
    await fails(m.engine.handle("score", { v: "3.0", blocks: [] }), "not_ready", 503);
    await m.engine.handle("engine.resume", {});
    expect((await ready(m.engine)).state).toBe("ready");
    ({ data } = await m.engine.handle("models.delete", { confirm: true }));
    expect(data).toMatchObject({ state: "needs_models", operation: { name: "delete_models", status: "completed" }, storage: { models_bytes: expect.any(Number) } });
    expect(await m.store.list()).toEqual(["state.json"]);
    // A restart finds nothing to load and does not download by itself.
    await m.engine.close();
    const next = track(make({ store: m.store }));
    expect((await next.engine.handle("status", {})).data).toMatchObject({ state: "needs_models" });
    expect(next.server.requests).toEqual([]);
  });

  it("falls back to the CPU provider when the GPU one fails, and honours a chosen runtime", async () => {
    const m = track(make({ failing: ["webgpu:fp32"] }));
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    expect(m.log).toEqual(["fail webgpu:fp32", "create wasm:fp32"]);
    let { data } = await m.engine.handle("runtime", {});
    expect(data).toMatchObject({ active_id: "wasm:fp32", candidates: [{ id: "webgpu:fp32", available: false, reason: expect.stringContaining("no such device") }, { id: "wasm:fp32", available: true }] });
    await fails(m.engine.handle("runtime.config", { id: "webgpu:fp32" }), "invalid_request", 422);
    const both = track(make());
    await both.engine.handle("models.download", {});
    await ready(both.engine);
    ({ data } = await both.engine.handle("runtime.config", { id: "wasm:fp32" }));
    expect(data).toMatchObject({ selected_id: "wasm:fp32" });
    expect((await ready(both.engine)).state).toBe("ready");
    expect(both.log).toEqual(["create webgpu:fp32", "release webgpu:fp32", "create wasm:fp32"]);
    expect((await both.engine.handle("health", {})).data).toMatchObject({ device: "wasm" });
  });

  it("refuses to download on a damaged preference file until told to", async () => {
    const store = new MemoryStore();
    const writer = await store.writer("state.json", false);
    await writer.write(new TextEncoder().encode("{not json"));
    await writer.close();
    const m = track(make({ store }));
    expect((await m.engine.handle("status", {})).data).toMatchObject({ state: "stopped", error: { code: "invalid_request" } });
    expect(m.server.requests).toEqual([]);
    await m.engine.handle("models.download", {});
    expect((await ready(m.engine)).state).toBe("ready");
  });

  it("drops a cancelled score waiting its turn and scores again on the loaded session", async () => {
    let finish!: () => void;
    const m = track(make({ holdScore: new Promise<void>(resolve => { finish = resolve; }) }));
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    const payload = { v: "3.0", blocks: [{ id: "a", text: "hello world" }] };
    const first = m.engine.handle("score", payload);
    const controller = new AbortController();
    const abandoned = m.engine.handle("score", payload, controller.signal);
    controller.abort();
    const next = m.engine.handle("score", payload);
    const cancelled = expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    finish();
    const result = await first;
    await cancelled;
    expect(await next).toEqual(result);
    expect(m.log).toEqual(["create webgpu:fp32"]);
  });

  it("persists overlapping settings updates in order and retries after a full disk", async () => {
    const m = track(make());
    await m.engine.start();
    let allow!: () => void;
    const blocked = new Promise<void>(resolve => { allow = resolve; });
    const save = m.store.replace.bind(m.store);
    const writes = vi.spyOn(m.store, "replace").mockImplementationOnce(async (name, bytes) => {
      await blocked;
      await save(name, bytes);
    });
    const set = (seconds: number) => m.engine.handle("engine.settings", { idle_unload_s: seconds });
    const first = set(120), second = set(240);
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
    allow();
    await Promise.all([first, second]);
    const saved = async () => JSON.parse(new TextDecoder().decode(await m.store.read("state.json")));
    expect((await saved()).idle_unload_s).toBe(240);
    writes.mockRejectedValueOnce(new DOMException("Disk full", "QuotaExceededError"));
    await fails(set(360), "settings_storage_full", 507);
    expect((await m.engine.handle("status", {})).data).toMatchObject({ settings: { idle_unload_s: 240 } });
    expect((await saved()).idle_unload_s).toBe(240);
    await set(480);
    expect((await saved()).idle_unload_s).toBe(480);
  });

  it("keeps a shared model load when setup is requested again", async () => {
    const first = track(make());
    await first.engine.handle("models.download", {});
    await ready(first.engine);
    await first.engine.close();
    let allow!: () => void;
    const m = track(make({ store: first.store, hold: new Promise<void>(resolve => { allow = resolve; }) }));
    await m.engine.start();
    const writes = vi.spyOn(m.store, "replace");
    try {
      expect((await m.engine.handle("models.download", {})).data).toMatchObject({ state: "loading" });
    } finally { allow(); }
    await ready(m.engine);
    expect((await m.engine.handle("models.download", {})).data).toMatchObject({ state: "ready" });
    expect(writes).not.toHaveBeenCalled();
    expect(m.log).toEqual(["create webgpu:fp32"]);
    await m.store.delete("model.onnx");
    await m.engine.handle("models.download", {});
    expect((await ready(m.engine)).state).toBe("ready");
    expect(await m.store.read("model.onnx")).toEqual(MODEL);
  });

  it("finishes the active pass before releasing its session and withdraws outstanding scores on Stop", async () => {
    let finish!: () => void, entered!: () => void;
    const began = new Promise<void>(resolve => { entered = resolve; });
    const onScore = vi.fn(() => entered());
    const m = track(make({ onScore, holdScore: new Promise<void>(resolve => { finish = resolve; }) }));
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    const payload = { v: "3.0", blocks: [{ id: "a", text: "hello world" }] };
    const active = m.engine.handle("score", payload);
    await began;
    const waiting = m.engine.handle("score", payload);
    const outcomes = Promise.allSettled([active, waiting]);
    const stopped = m.engine.handle("engine.stop", {});
    try {
      await vi.waitFor(async () => expect(JSON.parse(new TextDecoder().decode(await m.store.read("state.json"))).engine_stopped).toBe(true));
      expect(m.log).not.toContain("release webgpu:fp32");
    } finally { finish(); }
    expect((await stopped).data).toMatchObject({ state: "stopped" });
    for (const outcome of await outcomes) expect(outcome).toMatchObject({ status: "rejected", reason: { code: "cancelled" } });
    expect(onScore).toHaveBeenCalledTimes(1);
    expect(m.log).toEqual(["create webgpu:fp32", "release webgpu:fp32"]);
    await m.engine.handle("engine.resume", {});
    await ready(m.engine);
    expect((await m.engine.handle("score", payload)).data).toMatchObject({ results: [{ id: "a" }] });
  });

  it("bounds the score queue", async () => {
    const m = track(make());
    await m.engine.handle("models.download", {});
    await ready(m.engine);
    const many = Array.from({ length: 9 }, (_, i) => m.engine.handle("score", { v: "3.0", blocks: [{ id: String(i), text: "hello world" }] }));
    const settled = await Promise.allSettled(many);
    expect(settled.filter((s) => s.status === "rejected")).toHaveLength(1);
    expect((settled[8] as PromiseRejectedResult).reason).toMatchObject({ code: "busy", status: 409 });
  });
});

describe("the runtimes a browser offers", () => {
  const wasm = globalThis.WebAssembly as { Suspending?: unknown };
  afterEach(() => { delete wasm.Suspending; });

  it("needs WebAssembly JSPI on both paths, the runtime's only build", async () => {
    delete wasm.Suspending;
    const without = await probeRuntimes();
    expect(without.map((c) => [c.id, c.available])).toEqual([["webgpu:fp32", false], ["wasm:fp32", false]]);
    expect(without.every((c) => c.reason?.includes("JSPI"))).toBe(true);
    wasm.Suspending = function Suspending() {};
    const withJspi = await probeRuntimes();
    // Node offers no WebGPU: the CPU path only.
    expect(withJspi.map((c) => [c.id, c.available])).toEqual([["webgpu:fp32", false], ["wasm:fp32", true]]);
    expect(withJspi[0]!.reason).toMatch(/no WebGPU/);
  });

  it("retries a cold adapter probe once and stops when the adapter stays unavailable", async () => {
    wasm.Suspending = function Suspending() {};
    const adapter = { limits: { maxStorageBufferBindingSize: 2 ** 31, maxBufferSize: 2 ** 31 } };
    const requestAdapter = vi.fn().mockResolvedValue(null).mockResolvedValueOnce(null).mockResolvedValueOnce(adapter);
    vi.stubGlobal("navigator", { gpu: { requestAdapter } });
    try {
      expect((await probeRuntimes())[0]?.available).toBe(true);
      expect(requestAdapter).toHaveBeenCalledTimes(2);
      expect((await probeRuntimes())[0]?.available).toBe(false);
      expect(requestAdapter).toHaveBeenCalledTimes(4);
    } finally { vi.unstubAllGlobals(); }
  });

  it("takes a software WebGPU adapter for no GPU, unless the engine's own suites ask", async () => {
    wasm.Suspending = function Suspending() {};
    const limits = { maxStorageBufferBindingSize: 2 ** 31, maxBufferSize: 2 ** 31 };
    const offer = (adapter: object) => vi.stubGlobal("navigator", { hardwareConcurrency: 10, gpu: { requestAdapter: async () => adapter } });
    try {
      // SwiftShader, which Chrome offers a machine without a usable GPU when WebGPU is forced on.
      offer({ limits, info: { vendor: "google", architecture: "swiftshader", isFallbackAdapter: true } });
      const [software, cpu] = await probeRuntimes();
      expect(software).toMatchObject({ id: "webgpu:fp32", available: false, reason: expect.stringMatching(/software/) });
      expect(cpu).toMatchObject({ id: "wasm:fp32", available: true });
      expect((await probeRuntimes({ softwareGpu: true }))[0]).toMatchObject({ available: true, label: "GPU (WebGPU, FP32) — google swiftshader" });
      // Browsers before GPUAdapterInfo carried the flag on the adapter.
      offer({ limits, isFallbackAdapter: true });
      expect((await probeRuntimes())[0]!.available).toBe(false);
      offer({ limits, info: { vendor: "apple", architecture: "metal-3", isFallbackAdapter: false } });
      expect((await probeRuntimes())[0]).toMatchObject({ available: true, reason: null });
    } finally { vi.unstubAllGlobals(); }
  });

  it("gives the CPU path two threads fewer than the processor has, at most eight, and one without isolation", () => {
    const threads = (cores: number, isolated = true) => {
      vi.stubGlobal("navigator", { hardwareConcurrency: cores });
      vi.stubGlobal("crossOriginIsolated", isolated);
      try { return wasmThreads(); } finally { vi.unstubAllGlobals(); }
    };
    expect([1, 2, 4, 6, 8, 10, 16, 64].map((cores) => threads(cores))).toEqual([1, 1, 2, 4, 6, 8, 8, 8]);
    expect(threads(10, false)).toBe(1);
  });
});

it("checks a CPU-only Qwen download before requesting weights, including on retry with a cached config", async () => {
  const {pin: releasePin} = await import("../../lib/webengine/pin");
  const {defaultRelease} = await import("../../lib/detectorReleases");
  const configPath = "backbone/config.json";
  const config = new TextEncoder().encode(JSON.stringify({
    model_type: "qwen3_5_text",
    layer_types: Array.from({length: 24}, (_, i) => (i + 1) % 4 ? "linear_attention" : "full_attention"),
  }));
  // Weight files may come first in a saved release manifest.
  const release = {...defaultRelease, files: [...defaultRelease.files].reverse().map(f => f.path === configPath
    ? {...f, size_bytes: config.length, sha256: sha256Hex(config)} : f)};
  const urlPath = `/${release.repository}/resolve/${release.revision}/${configPath}`;
  const server = fakeServer({[urlPath]: config});
  const store = new MemoryStore();
  const create = () => new Engine({store, pin: releasePin(packaged(LID), "fp32", release), assets: ASSETS, version: "test",
    probe: async () => candidates().filter(c => c.device === "cpu"), transport: server.fetch, retryWaits: []});
  let engine = create();
  vi.stubGlobal("navigator", {deviceMemory: 4});
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await engine.handle("models.download", {});
      const status = await ready(engine);
      expect(status).toMatchObject({state: "error", error: {code: "detector_memory", message: expect.stringMatching(/smaller detector/)}});
      expect(engineSetup(parseComponent(status)!)).toEqual({state: "error", percent: 0, problem: "memory"});
      expect(server.requests.map(r => new URL(r.url).pathname)).toEqual([urlPath]);
    }
    await engine.close();
    engine = create();
    const restored = parseComponent((await engine.handle("status", {})).data)!;
    expect(engineSetup(restored)).toMatchObject({state: "error", problem: "memory"});
    expect(server.requests).toHaveLength(1);
  } finally {
    await engine.close();
    vi.unstubAllGlobals();
  }
});

it("switches dated releases, reuses unchanged weights and restores the last working release on failure", async () => {
  const {pin: releasePin} = await import("../../lib/webengine/pin");
  const {defaultRelease} = await import("../../lib/detectorReleases");
  const json=(data:unknown)=>new TextEncoder().encode(JSON.stringify(data));
  const data:Record<string,Uint8Array>={};
  function release(day:string,revision:string,broken=false) {
    const meta={format:"anagram-detector/1",classes:["human","ai_assisted","ai_generated"],heads:["token","segment","mixed"],
      decoder:"linear_chain_crf",language:"en",release_date:day,size:"10m",window:512,stride:256,min_words:50};
    const payloads:Record<string,Uint8Array>={
      "config.json":json(meta),"backbone/config.json":json({}),"crf.json":json({W:[[0,0,0,0,0,0],[0,0,0,0,0,0],[0,0,0,0,0,0]],alpha:[0,0,0],delta:[0,0,0],lambda:1,gamma:1,l_min:1}),
      "tokenizer/tokenizer.json":TOKENIZER,"backbone/model.safetensors":MODEL,"head.safetensors":Uint8Array.of(1,2),
    };
    const files=Object.entries(payloads).map(([path,bytes])=>{
      if(!broken || path!=="config.json") data[`/${defaultRelease.repository}/resolve/${revision}/${path}`]=bytes;
      return {path,sha256:sha256Hex(bytes),size_bytes:bytes.length};
    });
    return {...defaultRelease,release:day+"-10m",revision,files};
  }
  const first=release("2026-12-01","1".repeat(40)),next=release("2026-12-02","2".repeat(40)),bad=release("2026-12-03","3".repeat(40),true);
  const store=new MemoryStore(),server=fakeServer(data);
  const initial={...releasePin(packaged(LID),"fp32",first),lid:pin().lid};
  const makeEngine=(idle = false)=>new Engine({idle,pin:initial,store,assets:ASSETS,version:"test",probe:async()=>candidates(),
    transport:server.fetch,retryWaits:[],createSession:async(c)=>({device:"wasm",info:{candidate:c,createMs:0,firstRunMs:0},async logits(){throw new Error("unexpected legacy pass");},async release(){}})});
  let engine=makeEngine();
  try {
    await engine.handle("models.download",{});expect((await ready(engine)).state).toBe("ready");
    await engine.handle("models.select",{release:next});expect((await ready(engine)).state).toBe("ready");
    expect((await engine.handle("health",{})).data).toMatchObject({model:{id:next.release,ver:next.revision+"-crf4-wasm"},n_buckets:3});
    expect(server.requests.filter(r=>r.url.endsWith("/backbone/model.safetensors"))).toHaveLength(1);
    await engine.handle("models.select",{release:bad});
    await vi.waitFor(async()=>expect((await engine.handle("health",{})).data).toMatchObject({model:{id:next.release}}));
    const requests=server.requests.length;
    await engine.close();
    // The same verified files must reopen offline after the Hub repository moves.
    const state = JSON.parse(new TextDecoder().decode(await store.read("state.json")));
    expect(state.release.revision).toBe(next.revision);
    expect(state.release.repository).toBe(defaultRelease.repository);
    state.release.repository = "CoderBak/anagram-detectors";
    state.release.files.find((f: {path: string}) => f.path === "config.json").path = "model.json";
    await store.replace("state.json", new TextEncoder().encode(JSON.stringify(state)));
    const writes = vi.spyOn(store, "replace").mockRejectedValue(new DOMException("Disk full", "QuotaExceededError"));
    engine=makeEngine();
    expect((await ready(engine)).state).toBe("ready");
    expect((await engine.handle("health",{})).data).toMatchObject({model:{id:next.release}});
    expect(server.requests).toHaveLength(requests);
    expect((await engine.handle("models.select", { release: next })).data).toMatchObject({ state: "ready" });
    const payload = { v: "3.0", texts: ["The", "the", ""] };
    const warm = await engine.handle("tokens", payload);
    await engine.close();
    engine = makeEngine(true);
    const weights = vi.spyOn(store, "withFile");
    await engine.handle("models.select", { release: next });
    await engine.handle("models.download", {});
    expect(engine.idle).toBe(true);
    expect(await engine.handle("tokens", payload)).toEqual(warm);
    expect(warm.data).toMatchObject({ window: 512 });
    expect(engine.idle).toBe(true);
    expect(weights).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  } finally { await engine.close(); }
});
