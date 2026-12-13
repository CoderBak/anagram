// lib/capture/backendWatch.ts — whether the engine answers, as a page sees it.
//
// The toolbar explains a shared outage. The page holds unfinished paragraphs
// outside the verdict cache until the engine is up, idle or loading again.
// Loading is the in-browser engine's, which holds what it is sent until its model is in (the
// local engine says "not ready" while it loads: down). The orchestrator says what follows a
// change (lib/capture/orchestrator.ts); this keeps the state, the polling and the probe.
import type { ModelInfo } from "../contract";
import type { BackendStatus } from "../messaging/protocol";

export interface BackendWatch {
  /** The engine stopped answering: dispatch is paused until a probe finds it again. */
  readonly down: boolean;
  /** What a reply said of the engine ("down", "up", or nothing about it). */
  heard(backend: string | undefined): void;
  /** Ask the worker now. `force`: somebody's Retry, which may start an engine it gave up on. */
  check(force: boolean): Promise<void>;
  /** Background tabs can wait for a visible reader before asking again. */
  setHidden(hidden: boolean): void;
  /** The page froze: no more polling, and what was heard stays. */
  halt(): void;
  /** The run is over: no more polling, and up for the next run. */
  reset(): void;
}

export function createBackendWatch(o: {
  /** While down, how often the worker is asked again. */
  pollMs: number;
  /** Ask the worker where the engine stands. */
  probe(force: boolean): Promise<BackendStatus | undefined>;
  /** The extension's context is still alive; when it is not, the page freezes. */
  alive(): boolean;
  freeze(): void;
  /** The engine went down (true) or came back (false). */
  changed(down: boolean): void;
  /** What a probe heard, whatever it was (the device the engine runs on). */
  learned(status: BackendStatus | undefined): void;
  /** A probe found the engine up, with this model: it may have come back as another. */
  adopt(model: ModelInfo | null): void;
  /** The capture's generation: a probe answered after the run moved on counts for nothing. */
  generation(): number;
}): BackendWatch {
  let down = false;
  let hidden = false;
  let pending: { generation: number; forced: boolean; promise: Promise<void> } | undefined;
  let timer: ReturnType<typeof setInterval> | null = null;
  const stopPolling = (): void => {
    pending = undefined;
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  function startPolling(): void {
    if (hidden || !down) return;
    timer ??= setInterval(() => void watch.check(false), o.pollMs);
    void watch.check(false);
  }
  const watch: BackendWatch = {
    get down() { return down; },
    heard(backend) {
      if (backend === "down" && !down) {
        down = true;
        o.changed(true);
        // The engine may be down for want of setup, which the popup says at once.
        startPolling();
      } else if (backend === "up" && down) {
        down = false;
        stopPolling();
        o.changed(false);
      }
    },
    setHidden(value) {
      if (hidden === value) return;
      hidden = value;
      if (hidden) stopPolling();
      else startPolling();
    },
    check(force) {
      const generation = o.generation();
      if (hidden && !force) return Promise.resolve();
      // A slow check can outlast the polling interval. A deliberate Retry may
      // supersede it, but the older reply must never adopt a stale model.
      if (pending?.generation === generation && (!force || pending.forced)) return pending.promise;
      if (!o.alive()) {
        o.freeze();
        return Promise.resolve();
      }
      const promise = o.probe(force).then(status => {
        if (pending?.promise !== promise || generation !== o.generation()) return;
        o.learned(status);
        if (status?.active === "server" || status?.active === "idle" || status?.active === "loading") {
          watch.heard("up");
          // A page whose paragraphs are all cache hits sends no request at all, so the probe
          // is the only place such a tab can notice the engine came back as another model.
          o.adopt(status.model);
        }
      }).catch(() => { /* worker restarting — next tick */ }).finally(() => {
        if (pending?.promise === promise) pending = undefined;
      });
      pending = { generation, forced: force, promise };
      return promise;
    },
    halt: stopPolling,
    reset() {
      stopPolling();
      down = false;
      hidden = false;
    },
  };
  return watch;
}
