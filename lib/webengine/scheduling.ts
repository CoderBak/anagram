import type { ScanPriority } from "../contract";
import { nextPassIndex, PRIORITY } from "../inferencePriority";

/** Give queued control messages a turn before another synchronous worker operation. */
export function yieldToMessages(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: {
    postTask?(callback: () => void, options: { priority: "background" }): Promise<void>;
  } }).scheduler;
  // A boosted scheduler.yield() continuation can run ahead of queued messages.
  const timer = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  return scheduler?.postTask ? scheduler.postTask(() => {}, { priority: "background" }).catch(timer) : timer();
}

/** One inference at a time. Every fifth turn serves the oldest waiting pass so a paused
 * document continues to advance under continuous viewport requests. */
export class InferencePassQueue {
  private turn = 0;
  private busy = false;
  private waiting: { rank: number; yieldBefore: boolean; start(): void }[] = [];

  run<T>(priority: ScanPriority, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted();
      const cancel = () => {
        const at = this.waiting.indexOf(pass);
        if (at >= 0) this.waiting.splice(at, 1);
        reject(signal?.reason);
      };
      const start = () => {
        // A running model call owns the slot until it returns, even if its reader leaves.
        signal?.removeEventListener("abort", cancel);
        void Promise.resolve().then(work).then(resolve, reject).finally(() => {
          this.busy = false;
          this.next();
        });
      };
      const pass = { rank: PRIORITY[priority], yieldBefore: !!signal, start };
      this.waiting.push(pass);
      signal?.addEventListener("abort", cancel, { once: true });
      this.next();
    });
  }

  private next(): void {
    if (this.busy || !this.waiting.length) return;
    this.busy = true;
    // Read pending request and cancellation messages before choosing the next model pass.
    if (this.waiting[0]!.yieldBefore) void yieldToMessages().then(() => this.dispatch());
    else this.dispatch();
  }

  private dispatch(): void {
    if (!this.waiting.length) { this.busy = false; return; }
    const index = nextPassIndex(this.waiting, this.turn++);
    this.waiting.splice(index, 1)[0]!.start();
  }
}
