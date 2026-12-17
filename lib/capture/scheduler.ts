// lib/capture/scheduler.ts — 3-lane priority queue + epoch/generation guard.
//
// Lanes: viewport > near > background. Units are micro-batched up to a per-lane char
// budget with a bounded fan-out (maxInFlight). A live passage can have one active revision and one
// waiting revision. Updates replace that waiting revision. Distinct paragraphs sharing
// the same text still need their own badges (send() shares their model work). A unit
// already queued in a LOWER lane is upgraded when enqueued for a higher one (the idle
// prefetch never pulls anything down); requeue() follows the reader both ways, so a
// paragraph that was on screen for a moment of a fast scroll goes back behind the one
// the reader stopped at. What has been sent stays sent: nothing recalls a batch in
// flight. Each enqueue captures the current epoch; responses from a superseded
// generation are discarded.
//
// The queue moves UNITS and nothing smaller. What a unit becomes on the wire — one block,
// or several windows when it is longer than the model reads in one pass — is send()'s
// business, and send() answers with one verdict per unit, so a long unit can never be
// split across two batches or rendered half-done. `V` is that verdict; the scheduler
// never looks inside it.
//
// Budgets are per lane because the trade-off differs: the viewport lane sends one unit a
// batch, so each chip is up after its own paragraph's pass, while the near and background
// lanes can afford larger ones where the engine is fast (lib/capture/orchestrator.ts).
// Batching buys less than one would hope — it amortises the per-request overhead (native
// framing, tokenizer, language id), not the forward pass, which is already
// compute-bound: on our own M4 24GB benchmark (2026-09, roberta-large) 60-word paragraphs
// go 32.9 → 51.1 → 52.5 per second at batch 1 / 8 / 32
// (about 1.5×, flat after 8) while 400-word ones stay at 8.2 → 8.4 → 8.2, i.e. gain
// nothing at all. The background lane is also capped to `maxBackgroundInFlight`
// concurrent batches so prefetch never starves what the reader can actually see.
import { domProperty, parentOf } from "../dom/element";
import type { Unit, Lane } from "../types";
import { MAX_READ_CHARS } from "./windows";
import { soleParent } from "../dom/siblings";

export interface Scheduler {
  /** Queue a unit, or move it UP to `lane` when it waits in a lower one. */
  enqueue(unit: Unit, lane: Lane): void;
  /** Queue a unit in exactly `lane`, moving it down as well as up. One in flight stays. */
  requeue(unit: Unit, lane: Lane): void;
  /** Release an invalidated unit still waiting for a scoring turn. */
  withdraw(unit: Unit): void;
  bumpEpoch(): number; // SPA route change / teardown
  stop(): void;
  /** Units currently queued (any lane) or in flight. */
  pendingCount(): number;
  /** Hold dispatch (backend down): queued units wait, in-flight batches finish. */
  pause(): void;
  resume(): void;
}

const LANES: Lane[] = ["viewport", "near", "background"];
const LANE_RANK: Record<Lane, number> = { viewport: 0, near: 1, background: 2 };
const DEFAULT_BUDGET = 800;
/** A background lane held with no end in sight is looked at again this often. */
const HOLD_LOOK_MS = 30_000;

type PassageKey = Node | string;

/** A renderer can replace the text between capture and the first intersection
 *  report, or while a queued passage waits for a slot. Its old node no longer
 *  identifies the live paragraph. A later scan will enqueue the replacement. */
function attached(unit: Unit): boolean {
  return unit.parts.every(({ nodes }) => nodes.every(node => node.isConnected));
}

interface Pending {
  unit: Unit;
  epoch: number;
}

export function createScheduler<V>(opts: {
  /** Characters a batch may carry, per lane; a function is asked at each batch. */
  batchCharBudget: number | Partial<Record<Lane, number | (() => number)>>;
  maxInFlight: number;
  maxBackgroundInFlight?: number;
  send(units: Unit[], lane: Lane): Promise<V[]>;
  render(verdicts: V[], epoch: number): void;
  /** Nothing queued and nothing in flight any more (fired after each batch settles). */
  onIdle?(): void;
  /** How long background batches wait yet, in ms, asked before each one: the background's
   *  pace (lib/capture/pace.ts). The lane is asked again when that is up. */
  backgroundDelay?(): number;
  /** How long the viewport and near lanes wait yet, in ms: while the reader flings the page
   *  past, what is on screen for a moment is not what will be read. Asked like backgroundDelay. */
  foregroundDelay?(): number;
}): Scheduler {
  const maxInFlight = opts.maxInFlight || 4;
  const maxBackground = Math.max(1, opts.maxBackgroundInFlight ?? 1);
  const budgetFor = (lane: Lane): number => {
    if (typeof opts.batchCharBudget === "number") return opts.batchCharBudget || DEFAULT_BUDGET;
    const budget = opts.batchCharBudget[lane];
    return (typeof budget === "function" ? budget() : budget) || DEFAULT_BUDGET;
  };

  // Insertion order gives FIFO within each lane. A passage moving lanes or leaving the
  // document can be removed by key, even behind thousands of other passages.
  const queues: Record<Lane, Map<PassageKey, Pending>> = {
    viewport: new Map(),
    near: new Map(),
    background: new Map(),
  };
  const queuedLane = new Map<PassageKey, Lane>();
  const active = new Map<PassageKey, Unit>();
  const latest = new Map<PassageKey, { unit: Unit; lane: Lane }>();
  const keys = new WeakMap<Unit, PassageKey>();

  function keyFor(unit: Unit): PassageKey {
    const known = keys.get(unit);
    if (known !== undefined) return known;
    let key: PassageKey = unit.id;
    if (!unit.textFixed && unit.parts.length === 1) {
      const { nodes, container } = unit.parts[0]!;
      const first = nodes[0];
      if (first) {
        key = first;
        // A renderer can replace all the inline markup or the block itself.
        // Only the leading run may use a block's identity (think <br>).
        while (key !== container) {
          const parent = parentOf(key);
          if (!parent || domProperty(parent, "firstChild") !== key) break;
          key = parent;
        }
        if (key === container) key = soleParent(container) ?? container;
        // A wrapper can acquire a second passage before the first one runs.
        // Coalesce replacements only while the old anchor really is gone.
        const lane = queuedLane.get(key);
        const previous = lane ? queues[lane].get(key)?.unit : latest.get(key)?.unit ?? active.get(key);
        if (previous && previous.parts[0]?.nodes[0] !== first && attached(previous)) key = first;
      }
    }
    // A renderer may already have detached these nodes when the batch settles.
    keys.set(unit, key);
    return key;
  }

  let currentEpoch = 0;
  let inFlight = 0;
  let inFlightUnits = 0;
  let inFlightBackground = 0;
  let pumpScheduled = false;
  let paused = false;
  /** The pump that looks at a held background lane again, and when it runs. */
  let wake: ReturnType<typeof setTimeout> | null = null;
  let wakeAt = Infinity;

  function place(unit: Unit, lane: Lane, down: boolean): void {
    if (!attached(unit)) return;
    const key = keyFor(unit);
    const running = active.get(key);
    if (running) {
      if (running.id === unit.id) return;
      const waiting = latest.get(key);
      if (waiting?.unit.id === unit.id && !down && LANE_RANK[lane] >= LANE_RANK[waiting.lane]) return;
      latest.set(key, { unit, lane });
      return;
    }
    const existing = queuedLane.get(key);
    if (existing !== undefined) {
      const waiting = queues[existing].get(key)!;
      if (waiting.unit.id === unit.id && (existing === lane || (!down && LANE_RANK[lane] > LANE_RANK[existing]))) return;
      if (existing !== lane) queues[existing].delete(key);
    }
    queuedLane.set(key, lane);
    queues[lane].set(key, { unit, epoch: currentEpoch });
    schedulePump();
  }

  function withdraw(unit: Unit): void {
    const key = keys.get(unit);
    if (key === undefined) return;
    const lane = queuedLane.get(key);
    if (lane && queues[lane].get(key)?.unit === unit) {
      queues[lane].delete(key);
      queuedLane.delete(key);
    }
    if (latest.get(key)?.unit === unit) latest.delete(key);
  }

  const enqueue = (unit: Unit, lane: Lane): void => place(unit, lane, false);
  const requeue = (unit: Unit, lane: Lane): void => place(unit, lane, true);

  function schedulePump(): void {
    if (pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      pump();
    });
  }

  /** Pull the next batch from the highest-priority eligible non-empty lane, up to its budget. */
  function pickBatch(): { lane: Lane; batch: Pending[] } | null {
    let held = -1;
    for (const lane of LANES) {
      const q = queues[lane];
      if (q.size === 0) continue;
      if (lane !== "background") {
        if (held < 0) held = opts.foregroundDelay?.() ?? 0;
        if (held > 0) {
          wakeIn(held);
          continue;
        }
      }
      if (lane === "background") {
        if (inFlightBackground >= maxBackground) continue;
        const wait = opts.backgroundDelay?.() ?? 0;
        if (wait > 0) {
          wakeIn(wait);
          continue;
        }
      }
      const budget = budgetFor(lane);
      const batch: Pending[] = [];
      let chars = 0;
      for (const [key, next] of q) {
        if (!attached(next.unit)) {
          q.delete(key);
          queuedLane.delete(key);
          continue;
        }
        // A unit costs what is sent for it: all of a long one's windows, up to the cap.
        // One that outweighs the budget alone still goes — in a batch of its own when it
        // leads the queue, and closing the batch in front of it when it does not.
        const len = Math.min(next.unit.text.length, MAX_READ_CHARS);
        if (batch.length > 0 && chars + len > budget) break;
        batch.push(next);
        q.delete(key);
        queuedLane.delete(key);
        chars += len;
        if (chars >= budget) break;
      }
      if (batch.length) return { lane, batch };
    }
    return null;
  }

  function wakeIn(ms: number): void {
    const at = Date.now() + Math.min(ms, HOLD_LOOK_MS);
    if (wake !== null && wakeAt <= at) return;
    if (wake !== null) clearTimeout(wake);
    wakeAt = at;
    wake = setTimeout(() => {
      wake = null;
      wakeAt = Infinity;
      schedulePump();
    }, at - Date.now());
  }

  function pump(): void {
    if (paused) return;
    while (inFlight < maxInFlight) {
      const picked = pickBatch();
      if (!picked) break;
      dispatch(picked.lane, picked.batch);
    }
  }

  function dispatch(lane: Lane, batch: Pending[]): void {
    inFlight++;
    inFlightUnits += batch.length;
    if (lane === "background") inFlightBackground++;
    for (const { unit } of batch) active.set(keyFor(unit), unit);
    // pickBatch never makes an empty batch.
    const batchEpoch = batch[0]!.epoch;

    opts
      .send(batch.map((p) => p.unit), lane)
      .then((verdicts) => {
        if (batchEpoch === currentEpoch) {
          opts.render(verdicts, batchEpoch);
        }
      })
      .catch(() => {
        // The router owns retry + neutral fallback; swallow so the pump survives.
      })
      .finally(() => {
        inFlight--;
        inFlightUnits -= batch.length;
        if (lane === "background") inFlightBackground--;
        if (batchEpoch === currentEpoch) {
          for (const { unit } of batch) {
            const key = keyFor(unit);
            active.delete(key);
            const waiting = latest.get(key);
            if (!waiting) continue;
            latest.delete(key);
            place(waiting.unit, waiting.lane, true);
          }
        }
        schedulePump();
        // Only now is the batch fully released — a pendingCount() check inside render()
        // still saw these ids in flight, which is how the idle prefetch stalled after
        // its first pass on very long pages.
        if (pendingCount() === 0) opts.onIdle?.();
      });
  }

  function bumpEpoch(): number {
    currentEpoch++;
    for (const lane of LANES) queues[lane].clear();
    queuedLane.clear();
    active.clear();
    latest.clear();
    return currentEpoch;
  }

  function stop(): void {
    bumpEpoch();
    paused = false;
    if (wake !== null) clearTimeout(wake);
    wake = null;
    wakeAt = Infinity;
  }

  function pendingCount(): number {
    return queuedLane.size + inFlightUnits + latest.size;
  }

  function pause(): void {
    paused = true;
  }

  function resume(): void {
    if (!paused) return;
    paused = false;
    schedulePump();
  }

  return { enqueue, requeue, withdraw, bumpEpoch, stop, pendingCount, pause, resume };
}
