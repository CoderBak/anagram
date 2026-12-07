import type { ScanPriority } from "./contract";

export const PRIORITY: Record<ScanPriority, number> = { viewport: 2, near: 1, background: 0 };

/** Among waiting passes, keep arrival order for ties. Reserve every fifth turn for the oldest. */
export function nextPassIndex(waiting: readonly { rank: number }[], turn: number): number {
  let next = 0;
  if (turn % 5 !== 0) {
    for (let i = 1; i < waiting.length; i++)
      if (waiting[i]!.rank > waiting[next]!.rank) next = i;
  }
  return next;
}
