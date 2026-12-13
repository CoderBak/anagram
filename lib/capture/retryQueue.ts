// A first miss waits one second, a second two. Keep the same total wait as
// two 1.5 s retries, without letting one passage spend another's retry budget.
const RETRY_DELAYS_MS = [1000, 2000];

/** One timer per document. Only work whose delay has elapsed goes back to
 * the viewport scheduler. A hidden page or an offline engine keeps the work
 * without running timers or consuming attempts. */
export function createRetryQueue<T>(ready: (item: T) => void) {
  const waiting = new Map<T, number>();
  let paused = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let next = Infinity;

  function disarm(): void {
    clearTimeout(timer);
    timer = undefined;
    next = Infinity;
  }

  function arm(at: number): void {
    if (paused || at >= next) return;
    clearTimeout(timer);
    next = at;
    timer = setTimeout(drain, Math.max(0, Math.ceil(at - performance.now())));
  }

  function drain(): void {
    disarm();
    const now = performance.now();
    for (const [item, at] of waiting) {
      if (at > now) { arm(at); continue; }
      waiting.delete(item);
      ready(item);
    }
  }

  return {
    /** False for an exhausted or refused request. */
    defer(item: T, attempts: number): boolean {
      const delay = RETRY_DELAYS_MS[attempts];
      if (delay === undefined) return false;
      if (!waiting.has(item)) {
        const at = performance.now() + delay;
        waiting.set(item, at);
        arm(at);
      }
      return true;
    },
    has: (item: T) => waiting.has(item),
    items: () => waiting.keys(),
    drop(item: T) {
      if (waiting.delete(item) && !waiting.size) disarm();
    },
    clear() { waiting.clear(); disarm(); },
    pause() { paused = true; disarm(); },
    resume() {
      if (!paused) return;
      paused = false;
      for (const at of waiting.values()) arm(at);
    },
  };
}
