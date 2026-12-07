import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { signedScoreKeys } from "../../lib/backend/scoreCacheKeys";
import { sessionScores } from "../../lib/backend/sessionScores";
import { createSwCache, type Stored } from "../../lib/backend/swCache";
import { deferred, fakeScoreStore } from "./scoreStore";

const verdict = {id: "r", bucket: 2, probs: [0, 0, 1], score: 1};
const row = (key: string): Stored => ({key, b: 2, p: verdict.probs, s: 1, t: Date.now()});

beforeEach(() => { fakeBrowser.reset(); vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("keeps verdicts in memory while the session API is unavailable", async () => {
  const store = fakeScoreStore(), cache = createSwCache(store);
  await cache.setMode("session", true);
  const key = cache.keyOf("normal", "m");
  const area = fakeBrowser.storage.session;
  Object.defineProperty(fakeBrowser.storage, "session", {value: undefined});
  try {
    expect(await sessionScores.get([key])).toEqual([undefined]);
    expect(await sessionScores.put([row(key)])).toBe(false);
    cache.set("normal", verdict, "m");
    await cache.flush();
    expect((await cache.getMany([key])).get(key)?.score).toBe(1);
    expect(await cache.count()).toBe(1);
    expect(store.rows.size).toBe(0);
  } finally {
    Object.defineProperty(fakeBrowser.storage, "session", {value: area});
  }
  await cache.getMany([key]);
  await cache.flush();
  expect((await sessionScores.get([key]))[0]?.key).toBe(key);
});

it("retains four colliding passages, evicts the oldest, and stores signed keys and long labels", async () => {
  await fakeBrowser.storage.session.set({reader: "open"});
  const candidates = Array.from({length: 3000}, (_, i) => "text-" + i);
  const signed = await signedScoreKeys(candidates);
  const groups = new Map<number, string[]>();
  for (const [i, opaque] of signed.entries()) {
    const bytes = atob(opaque);
    const slot = ((bytes.charCodeAt(0) << 8) | bytes.charCodeAt(1)) & 511;
    const group = groups.get(slot) ?? [];
    group.push(candidates[i]!);
    groups.set(slot, group);
  }
  const colliding = [...groups.values()].find(group => group.length >= 5)!.slice(0, 5);
  const labels = Array.from({length: 16000}, (_, i) => i % 3);
  await sessionScores.put(colliding.slice(0, 4).map(row));
  expect((await sessionScores.get(colliding)).filter(Boolean)).toHaveLength(4);
  await sessionScores.put([{...row(colliding[4]!), sl: labels}]);
  const hits = await sessionScores.get(colliding);
  expect(hits.map(hit => hit?.key)).toEqual([undefined, ...colliding.slice(1)]);
  expect(hits[4]?.sl).toEqual(labels);
  expect(JSON.stringify(await fakeBrowser.storage.session.get(null))).not.toContain("text-");
  await sessionScores.clear();
  expect(await fakeBrowser.storage.session.get(null)).toEqual({reader: "open"});
});

it("keeps private reads in the worker and serves normal reads from memory after a quota rejection", async () => {
  const store = fakeScoreStore();
  const cache = createSwCache(store);
  await cache.setMode("session", true);
  const put = vi.spyOn(sessionScores, "put").mockRejectedValueOnce(new Error("Quota exceeded"));
  cache.set("private", verdict, "m", false);
  await vi.advanceTimersByTimeAsync(300);
  expect(put).not.toHaveBeenCalled();
  cache.set("normal", verdict, "m");
  await vi.advanceTimersByTimeAsync(300);
  const key = cache.keyOf("normal", "m");
  expect((await cache.getMany([key])).get(key)?.score).toBe(1);
  await cache.flush(); // Reading the hot entry retries the rejected write.
  const fresh = createSwCache(store);
  await fresh.setMode("session", true);
  expect([...(await fresh.getMany([key, cache.keyOf("private", "m")])).keys()]).toEqual([key]);
  expect(store.rows.size).toBe(0);
});

it("finishes an admitted write before clearing the session or storing a new verdict", async () => {
  const store = fakeScoreStore(), cache = createSwCache(store);
  await cache.setMode("session", true);
  const started = deferred<void>(), release = deferred<void>();
  const put = sessionScores.put;
  vi.spyOn(sessionScores, "put").mockImplementationOnce(async rows => {
    started.resolve(); await release.promise; return put(rows);
  });
  cache.set("old", verdict, "m");
  await vi.advanceTimersByTimeAsync(300); await started.promise;
  const clear = cache.clear();
  cache.set("new", verdict, "m");
  await vi.advanceTimersByTimeAsync(300);
  release.resolve(); await clear; await cache.flush();
  expect(await sessionScores.keysSince(0)).toEqual(await signedScoreKeys([cache.keyOf("new", "m")]));
});
