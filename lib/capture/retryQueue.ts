// Two short waits while a passage is pending. A longer interruption leaves a
// readable status and backs off to one check every five minutes while shown.
const QUICK_MS = [1_000, 2_000];
const BACKOFF_MS = [15_000, 60_000, 300_000];
const MAX_WAIT = BACKOFF_MS[BACKOFF_MS.length - 1]!;

/** One timer per document. Only work whose delay has elapsed goes back to
 * the viewport scheduler. A hidden page or an offline engine keeps the work
 * without running timers or consuming attempts. */
export function createRetryQueue<T>(ready: (item: T) => void) {
  const waiting = new Map<T, { at: number; slow: boolean }>();
  let paused = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let next = Infinity;
  let lastWake = -Infinity;
  let returnedWhilePaused = false;

  function disarm(): void {
    clearTimeout(timer);
    timer = undefined;
    next = Infinity;
  }

  function arm(at: number): void {
    if (paused || at >= next) return;
    clearTimeout(timer);
    next = at;
    // performance.now() can stop advancing while a laptop sleeps. Count that
    // time too, and bound the wait if the wall clock was set back.
    timer = setTimeout(drain, Math.min(MAX_WAIT, Math.max(0, at - Date.now())));
  }

  function drain(): void {
    disarm();
    if (paused) return;
    const now = Date.now();
    for (const [item, {at}] of waiting) {
      if (at > now && at - now <= MAX_WAIT) { arm(at); continue; }
      waiting.delete(item);
      ready(item);
    }
  }

  // Pull long waits forward once on a real return. A burst of focus, resume
  // and visibility events must not turn a persistent failure into a tight loop.
  // Run on a timer so a site's own event handlers can edit or remove the text first.
  function schedule(returned: boolean): void {
    if (paused || !waiting.size) return;
    disarm();
    const now = Date.now();
    const expedite = returned && (now < lastWake || now - lastWake >= 5_000);
    for (const entry of waiting.values()) {
      if (entry.slow && expedite) {
        entry.at = now;
        lastWake = now;
      }
      arm(entry.at - now > MAX_WAIT ? now : entry.at);
    }
  }

  return {
    /** An actual refusal must never be retried automatically. */
    defer(item: T, attempts: number): "pending" | "recheck" | false {
      if (!Number.isFinite(attempts)) return false;
      let entry = waiting.get(item);
      if (!entry) {
        const slow = attempts >= QUICK_MS.length;
        const delay = QUICK_MS[attempts] ?? BACKOFF_MS[attempts - QUICK_MS.length] ?? MAX_WAIT;
        const at = Date.now() + delay;
        entry = {at, slow};
        waiting.set(item, entry);
        arm(at);
      }
      return entry.slow ? "recheck" : "pending";
    },
    has: (item: T) => waiting.has(item),
    items: () => waiting.keys(),
    drop(item: T) {
      if (waiting.delete(item) && !waiting.size) disarm();
    },
    clear() { waiting.clear(); disarm(); lastWake = -Infinity; returnedWhilePaused = false; },
    pause() { paused = true; disarm(); },
    wake() {
      if (paused) returnedWhilePaused = waiting.size > 0;
      else schedule(true);
    },
    resume() {
      if (!paused) return;
      paused = false;
      // A health probe can temporarily report success between two malformed
      // replies. Only a reader coming back should shorten the next wait.
      schedule(returnedWhilePaused);
      returnedWhilePaused = false;
    },
  };
}
