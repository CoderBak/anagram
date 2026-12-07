import type { ScoreResult } from "../contract";
// The upstream scorer selects preprocessing by checkpoint, not by model size or date alone.
export function fittedRelease(id?: string): boolean {
  return (
    id === "2026-11-28-400m-ettin_research" ||
    id === "2026-11-28-0.8b-qwen3.5_research"
  );
}

/** Older installed native hosts can serve the same weights with the previous scorer. */
export function fittedModel(
  model?: { id: string; ver: string } | null,
): boolean {
  return fittedRelease(model?.id) && /-fit040(?:-|$)/.test(model?.ver ?? "");
}

export function unsuitableProse(result: ScoreResult): boolean {
  return (
    !!result.insufficient &&
    !!result.preprocessing?.reasons.some(
      (reason) =>
        reason !== "insufficient_passage_length" &&
        reason !== "insufficient_usable_text",
    )
  );
}
