import {fittedModel} from "../fitted/release";
// Service-worker score scheduling: bounded admission, per-request cancellation, shared
// inference, and complete model provenance. Browser authority supplies document keys.
import type { ModelInfo, ScanPriority, ScoreClient, ScoreBlock, ScoreResult, ScoredBatch,
  ScoreBatchRequest, ScoreBatchResponse } from "../contract";
import { BUCKET_COUNT, DOCUMENT_SHARE, modelDim } from "../contract";
import { detectorText } from "../dom/text";
import type { ScoreCacheMode } from "../cachePolicy";
import { createSwCache, type SwCache } from "./swCache";
import { retryWaitMs } from "./retry";
import { createLogger } from "../log";
import { PRIORITY } from "../inferencePriority";

const log = createLogger("router");
const ENGINE_BATCH_CHARS = 6000;
/**
 * How long one engine batch should take at most: a third of the 30 s a request has from its
 * turn in the engine (lib/backend/portTransport.ts). On a processor several times slower than
 * an M4's (about a second a thousand characters), a full batch of a long paragraph's windows
 * took the whole 30 s and the paragraph came back Unavailable; a slow engine's batches are
 * made smaller instead, by its pace as measured here — the median of the last few batches of
 * at least PACE_MIN_CHARS, so a model loading after an idle spell does not shrink them all.
 */
const BATCH_TARGET_MS = 10_000;
const PACE_SAMPLES = 5;
const PACE_MIN_CHARS = 500;
const MAX_IN_FLIGHT = 4;
const MAX_DOCUMENT_IN_FLIGHT = 2;
/** Admission includes requests waiting on cache/discovery and deduplicated subscribers,
 * so a slow store or many identical requests cannot bypass the memory bounds. A tab holds
 * half of them at most, all its frames together: four frames of a page that kept their
 * documents' shares full (each a quarter of the whole) left every other tab Unavailable for
 * as long as the page was open. */
export const ROUTER_LIMITS = Object.freeze({
  requests: 256, blocks: 1024, chars: 1_000_000,
  tabRequests: 128, tabBlocks: 512, tabChars: 500_000,
  // One site's tabs together: no more than one tab of it, so two tabs of a hostile site cannot
  // take the whole router either, while every other site's pages are still answered.
  siteRequests: 128, siteBlocks: 512, siteChars: 500_000,
  documentRequests: 16, documentBlocks: DOCUMENT_SHARE.blocks, documentChars: DOCUMENT_SHARE.chars,
});

export interface RequestOrigin {
  /** Private-only work never writes persistent data. */
  private?: boolean;
  /**
   * Where the text was read: the tab's top-level site, the frame's own origin and whether the
   * window is private (placeOf, entrypoints/background.ts). Verdicts — cached and being
   * worked out — are shared within a partition only, as the browser partitions storage: a
   * verdict that came back at once would tell a page that the user had read the same text on
   * another site, or in a private window, within the cache's thirty days.
   */
  partition?: string;
  /** Trusted document identity; independent of a page-supplied scan/session id. */
  documentKey?: string;
  /** The tab the document is in (the sender's, as the browser names it): its documents share
   *  a tab's part of the limits (ROUTER_LIMITS). Absent, the document is a tab of its own. */
  tab?: number;
  /** The registered domain of the page the tab shows: a site's tabs share a site's part of the
   *  limits. Absent where the browser names no address, the tab's part holds alone. */
  site?: string;
  signal?: AbortSignal;
}
export interface BackendRouter {
  handle(req: ScoreBatchRequest, origin?: RequestOrigin): Promise<ScoreBatchResponse>;
  clear(): Promise<void>;
  /** `restored`: the mode the worker had before it slept, which invalidates nothing. */
  setCacheMode(mode: ScoreCacheMode, restored?: boolean): Promise<void>;
  count(): Promise<number>;
}
const snapshot = (m: ModelInfo): ModelInfo => ({ id: m.id, ver: m.ver, calibration: m.calibration });
function neutral(block: ScoreBlock): ScoreResult {
  return { id: block.id, bucket: 0, probs: new Array<number>(BUCKET_COUNT).fill(1 / BUCKET_COUNT),
    score: 0, degraded: true };
}
interface Produced { result: ScoreResult; model: ModelInfo | null }
interface Reader {
  document: string; persist: boolean; active: boolean; entries: Set<Entry>;
  cancelled: Promise<undefined>; cancel(): void;
}
interface Entry {
  key: string; block: ScoreBlock; partition: string; batch: Batch; readers: Set<Reader>;
  promise: Promise<Produced>; resolve(value: Produced): void;
}
interface Batch {
  priority: ScanPriority; queuedAt: number; owner?: string;
  entries: Entry[]; controller: AbortController; epoch: number; cacheEpoch: number;
  revision: number | undefined;
}
interface Usage { requests: number; blocks: number; chars: number }

export function createRouter(client: ScoreClient, cache: SwCache = createSwCache()): BackendRouter {
  const inFlight = new Map<string, Entry>();
  const readers = new Set<Reader>();
  const waiting: Batch[] = [];
  const documentUsage = new Map<string, Usage>();
  const tabUsage = new Map<string, Usage>();
  const siteUsage = new Map<string, Usage>();
  const runningByDocument = new Map<string, number>();
  const lastServed = new Map<string, number>();
  const total: Usage = { requests: 0, blocks: 0, chars: 0 };
  let epoch = 0, serial = 0, turn = 0, running = 0;
  /** The engine's pace (ms per thousand characters) over its last batches, and when it was
   *  last free: it reads one batch at a time, so a batch started at the later of being sent
   *  and the one before it coming back. */
  const paces: number[] = [];
  let engineFreeAt = 0;
  const noteEngine = (sentAt: number, blocks: readonly ScoreBlock[], produced: ScoredBatch): void => {
    const doneAt = Date.now();
    const began = Math.max(sentAt, engineFreeAt);
    engineFreeAt = Math.max(engineFreeAt, doneAt);
    const read = new Set(produced.results.filter((r) => !r.degraded).map((r) => r.id));
    const chars = blocks.reduce((n, b) => n + (read.has(b.id) ? b.text.length : 0), 0);
    if (chars < PACE_MIN_CHARS) return;
    paces.push(((doneAt - began) * 1000) / chars);
    if (paces.length > PACE_SAMPLES) paces.shift();
  };
  /** Characters an engine batch carries: ENGINE_BATCH_CHARS, or what the engine reads in
   *  BATCH_TARGET_MS at its measured pace where that is less (one block at the least). */
  const batchChars = (): number => {
    if (paces.length < 3) return ENGINE_BATCH_CHARS;
    const pace = paces.toSorted((a, b) => a - b)[paces.length >> 1]!;
    return pace > 0 ? Math.min(ENGINE_BATCH_CHARS, Math.floor((BATCH_TARGET_MS * 1000) / pace)) : ENGINE_BATCH_CHARS;
  };
  let cacheMode: ScoreCacheMode = "persistent";
  const revisionMatches = (revision: number | undefined): boolean =>
    revision === undefined || client.revision?.() === revision;

  function settle(entry: Entry, value: Produced): void {
    if (inFlight.get(entry.key) === entry) inFlight.delete(entry.key);
    entry.resolve(value);
  }
  function detach(reader: Reader): void {
    const batches = new Set<Batch>();
    for (const entry of reader.entries) {
      entry.readers.delete(reader);
      batches.add(entry.batch);
      if (!entry.readers.size) settle(entry, { result: neutral(entry.block), model: null });
    }
    reader.entries.clear();
    for (const batch of batches) if (batch.entries.every((entry) => !entry.readers.size)) {
      batch.controller.abort();
      const index = waiting.indexOf(batch);
      if (index >= 0) waiting.splice(index, 1);
    }
    pump();
  }
  function invalidate(): void {
    epoch++;
    for (const reader of readers) reader.cancel();
  }
  async function score(batch: Batch, blocks: ScoreBlock[]) {
    for (let attempt = 0; ; attempt++) {
      if (batch.controller.signal.aborted || batch.epoch !== epoch || !revisionMatches(batch.revision)) return null;
      try {
        const sentAt = Date.now();
        const produced = await client.scoreBatch(blocks, batch.controller.signal, batch.priority);
        noteEngine(sentAt, blocks, produced);
        return produced;
      }
      catch (error) {
        if (batch.controller.signal.aborted) return null;
        const wait = attempt < 1 ? retryWaitMs(error) : null;
        if (wait === null) { log.warn("score failed; returning unavailable", error); return null; }
        await new Promise<void>((resolve) => {
          const signal = batch.controller.signal;
          const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
          const timer = setTimeout(done, wait);
          signal.addEventListener("abort", done, { once: true });
          if (signal.aborted) done();
        });
      }
    }
  }
  async function run(batch: Batch): Promise<void> {
    const live = batch.entries.filter((entry) => entry.readers.size);
    let produced: Awaited<ReturnType<typeof score>> = null;
    try { if (live.length) produced = await score(batch, live.map((entry) => entry.block)); }
    catch (error) { log.warn("batch failed", error); }
    finally {
      const valid = batch.epoch === epoch && batch.cacheEpoch === cache.epoch() &&
        revisionMatches(batch.revision) && !batch.controller.signal.aborted;
      const model = valid && produced ? snapshot(produced.model) : null;
      const results = new Map(valid && produced ? produced.results.map((r) => [r.id, r]) : []);
      for (const entry of batch.entries) {
        const result = entry.readers.size ? results.get(entry.block.id) ?? neutral(entry.block) : neutral(entry.block);
        if (model && !result.degraded && entry.readers.size) {
          const persist = [...entry.readers].some((reader) => reader.active && reader.persist);
          cache.set(entry.block.text, result, modelDim(model), persist, batch.cacheEpoch, entry.partition);
        }
        settle(entry, { result, model: result.degraded ? null : model });
      }
      running--;
      const owner = batch.owner!;
      const remaining = (runningByDocument.get(owner) ?? 1) - 1;
      if (remaining) runningByDocument.set(owner, remaining); else runningByDocument.delete(owner);
      if (!documentUsage.has(owner)) lastServed.delete(owner);
      pump();
    }
  }
  function pump(): void {
    while (running < MAX_IN_FLIGHT) {
      let chosen = -1, chosenOwner = "", bestPriority = -Infinity, bestTurn = Infinity;
      for (let i = 0; i < waiting.length; i++) {
        const batch = waiting[i]!;
        // Leave admission for a newly visible paragraph even if several tabs are prefetching.
        const reserve = client.interleavesPasses?.() && batch.priority !== "viewport" ? 1 : 0;
        if (running >= MAX_IN_FLIGHT - reserve) continue;
        const owners = new Set(batch.entries.flatMap((entry) => [...entry.readers].map((reader) => reader.document)));
        const owner = [...owners].filter((doc) => (runningByDocument.get(doc) ?? 0) < MAX_DOCUMENT_IN_FLIGHT - reserve)
          .sort((a, b) => (lastServed.get(a) ?? 0) - (lastServed.get(b) ?? 0))[0];
        if (!owner) continue;
        // Aging prevents a sustained stream of viewport work starving old background work.
        const priority = PRIORITY[batch.priority] + Math.floor((Date.now() - batch.queuedAt) / 1000);
        const served = lastServed.get(owner) ?? 0;
        if (priority > bestPriority || (priority === bestPriority && served < bestTurn)) {
          chosen = i; chosenOwner = owner; bestPriority = priority; bestTurn = served;
        }
      }
      if (chosen < 0) return;
      const batch = waiting.splice(chosen, 1)[0]!;
      batch.owner = chosenOwner;
      lastServed.set(chosenOwner, ++turn);
      runningByDocument.set(chosenOwner, (runningByDocument.get(chosenOwner) ?? 0) + 1);
      running++;
      void run(batch);
    }
  }

  async function handle(req: ScoreBatchRequest, origin: RequestOrigin = {}): Promise<ScoreBatchResponse> {
    let model = snapshot(client.model());
    const response = (results = req.blocks.map(neutral)): ScoreBatchResponse =>
      ({ v: req.v, model, results });
    const document = origin.documentKey ?? `anonymous:${++serial}`;
    const tab = origin.tab !== undefined ? `tab:${origin.tab}` : document;
    const partition = origin.partition ?? "";
    const usage = documentUsage.get(document) ?? { requests: 0, blocks: 0, chars: 0 };
    const held = tabUsage.get(tab) ?? { requests: 0, blocks: 0, chars: 0 };
    const site = origin.site !== undefined ? `site:${origin.site}` : null;
    const shared = (site && siteUsage.get(site)) || { requests: 0, blocks: 0, chars: 0 };
    const chars = req.blocks.reduce((sum, block) => sum + block.text.length, 0), blocks = req.blocks.length;
    if (origin.signal?.aborted || !blocks || total.requests >= ROUTER_LIMITS.requests ||
      total.blocks + blocks > ROUTER_LIMITS.blocks || total.chars + chars > ROUTER_LIMITS.chars ||
      held.requests >= ROUTER_LIMITS.tabRequests || held.blocks + blocks > ROUTER_LIMITS.tabBlocks ||
      held.chars + chars > ROUTER_LIMITS.tabChars ||
      shared.requests >= ROUTER_LIMITS.siteRequests || shared.blocks + blocks > ROUTER_LIMITS.siteBlocks ||
      shared.chars + chars > ROUTER_LIMITS.siteChars ||
      usage.requests >= ROUTER_LIMITS.documentRequests || usage.blocks + blocks > ROUTER_LIMITS.documentBlocks ||
      usage.chars + chars > ROUTER_LIMITS.documentChars) return response();
    total.requests++; total.blocks += blocks; total.chars += chars;
    held.requests++; held.blocks += blocks; held.chars += chars; tabUsage.set(tab, held);
    if (site) { shared.requests++; shared.blocks += blocks; shared.chars += chars; siteUsage.set(site, shared); }
    usage.requests++; usage.blocks += blocks; usage.chars += chars; documentUsage.set(document, usage);
    const cancellation = Promise.withResolvers<undefined>();
    const reader: Reader = { document, persist: origin.private !== true, active: true, entries: new Set(),
      cancelled: cancellation.promise,
      cancel() { if (!reader.active) return; reader.active = false; cancellation.resolve(undefined); detach(reader); } };
    readers.add(reader);
    origin.signal?.addEventListener("abort", reader.cancel, { once: true });
    const requestEpoch = epoch, cacheEpoch = cache.epoch();
    const alive = () => reader.active && requestEpoch === epoch && cacheEpoch === cache.epoch();
    // Cleared caches or a new cache mode leave a request with no answer, not a failed one:
    // the page asks again instead of painting "Unavailable" for its own clear.
    const unanswered = (): ScoreBatchResponse =>
      requestEpoch === epoch && cacheEpoch === cache.epoch() ? response() : { v: req.v, model, results: [] };
    try {
      await Promise.race([client.ready?.(), reader.cancelled]);
      if (!alive()) return unanswered();
      model = snapshot(client.model());
      const revision = client.revision?.(), dim = modelDim(model);
      // The cache and the actual payload use precisely the same bytes: the model form, which
      // a page's blocks are in already (detectorText is a fixed point).
      const sent = fittedModel(model) ? req.blocks : req.blocks.map((block) => ({ ...block, text: detectorText(block.text) }));
      const keys = sent.map((block) => cache.keyOf(block.text, dim, partition));
      const hits = await Promise.race([cache.getMany(keys, reader.persist), reader.cancelled]);
      if (!alive() || !hits || !revisionMatches(revision)) return unanswered();
      const results = new Map<string, ScoreResult>();
      const producers = new Map<string, ModelInfo>();
      const groups = new Map<string, ScoreBlock[]>();
      sent.forEach((block, index) => {
        const key = keys[index]!, hit = hits.get(key);
        if (hit) { results.set(block.id, { ...hit, id: block.id, cached: true }); producers.set(dim, model); }
        else { const group = groups.get(key) ?? []; group.push(block); groups.set(key, group); }
      });
      const promises: Promise<void>[] = [];
      const batches: Batch[] = [];
      const most = batchChars();
      let batch: Batch | undefined, size = 0;
      for (const [cacheKey, group] of groups) {
        const key = `${revision ?? "none"}:${cacheKey}`;
        // A group is made with its first block (above).
        const first = group[0]!;
        let entry = inFlight.get(key);
        if (!entry) {
          if (!batch || (size && size + first.text.length > most)) {
            batch = { priority: req.priority, queuedAt: Date.now(),
              entries: [], controller: new AbortController(), epoch: requestEpoch, cacheEpoch, revision };
            batches.push(batch); size = 0;
          }
          const { promise, resolve } = Promise.withResolvers<Produced>();
          entry = { key, block: first, partition, batch, readers: new Set(), promise, resolve };
          batch.entries.push(entry); size += first.text.length; inFlight.set(key, entry);
        }
        entry.readers.add(reader); reader.entries.add(entry);
        if (PRIORITY[req.priority] > PRIORITY[entry.batch.priority]) entry.batch.priority = req.priority;
        promises.push(entry.promise.then(({ result, model: producer }) => {
          if (!alive()) return;
          if (producer) producers.set(modelDim(producer), snapshot(producer));
          for (const block of group) results.set(block.id, { ...result, id: block.id });
        }));
      }
      waiting.push(...batches); pump();
      await Promise.race([Promise.all(promises), reader.cancelled]);
      if (reader.persist && alive()) await Promise.race([cache.flush().catch(error => log.warn("score cache write failed", error)), reader.cancelled]);
      if (!alive() || !revisionMatches(revision) || producers.size > 1) return unanswered();
      // Cached and fresh results may never be labelled with one arbitrarily chosen model.
      model = producers.values().next().value ?? model;
      return response(req.blocks.map((block) => results.get(block.id) ?? neutral(block)));
    } catch (error) { log.warn("request failed; returning unavailable", error); return response(); }
    finally {
      origin.signal?.removeEventListener("abort", reader.cancel);
      reader.active = false; detach(reader); readers.delete(reader);
      total.requests--; total.blocks -= blocks; total.chars -= chars;
      held.requests--; held.blocks -= blocks; held.chars -= chars;
      if (!held.requests) tabUsage.delete(tab);
      if (site) { shared.requests--; shared.blocks -= blocks; shared.chars -= chars; if (!shared.requests) siteUsage.delete(site); }
      usage.requests--; usage.blocks -= blocks; usage.chars -= chars;
      if (!usage.requests) { documentUsage.delete(document); if (!runningByDocument.has(document)) lastServed.delete(document); }
    }
  }
  return { handle,
    clear() { invalidate(); return cache.clear(); },
    setCacheMode(mode, restored = false) {
      if (mode !== cacheMode) { cacheMode = mode; if (!restored) invalidate(); }
      return cache.setMode(mode, restored);
    },
    count: () => cache.count() };
}
