import {unsuitableProse} from "../fitted/release";
// lib/render/band.ts — the four words a verdict can read as, plus the two non-verdicts.
//
// The model classifies the EXTENT of AI editing into four buckets. The word is the
// bucket whose slice of the scale contains the score (lib/render/scale.ts), not the most
// likely bucket, so the word and the number never disagree. "unknown" is not a model
// output — it is what a degraded (backend-failure) result renders as.
import type { ScoreResult } from "../contract";
import { messageLocale, t, type MessageKey } from "../i18n";
import { levelOf } from "./scale";
import { DEFAULT_FLAG_FROM, flagLevel, type FlagFrom } from "./flagLevel";

export type Band = "human" | "light" | "heavy" | "ai" | "unknown" | "unsupported" | "assisted" | "short" | "inapplicable";

/** Bucket index → band, in model order. */
export const BUCKET_BANDS: readonly Band[] = ["human", "light", "heavy", "ai"];

export const DETECTOR_BANDS: readonly Band[] = ["human","assisted","ai"];
export const resultBands = (r:ScoreResult) => r.probs.length === 3 ? DETECTOR_BANDS : BUCKET_BANDS;
export const resultLevel = (r:ScoreResult) => r.probs.length === 3 ? [0,1,3][r.bucket]! : levelOf(r.score);

/** Derive the human-facing band from the contract: from the score, not the bucket. */
export function band(r: ScoreResult): Band {
  if (r.insufficient) return unsuitableProse(r) ? "inapplicable" : "short";
  if (r.degraded) return "unknown";
  if (r.unsupported) return "unsupported";
  return r.probs.length === 3 ? DETECTOR_BANDS[r.bucket]! : BUCKET_BANDS[levelOf(r.score)]!;
}

const BAND_KEY: Record<Band, MessageKey> = {
  assisted: "bandAssisted", short:"bandShort", inapplicable:"bandInapplicable",
  human: "bandHuman",
  light: "bandLight",
  heavy: "bandHeavy",
  ai: "bandAi",
  unknown: "bandUnavailable",
  unsupported: "bandUnsupported",
};

/** Badge text for each band — the model's own vocabulary, never "98 % certain". A
 *  function, not a table: the language is the browser's and is read at paint time. */
export function bandLabel(b: Band): string {
  return t(BAND_KEY[b]);
}

/** Bands that carry no verdict and therefore get no mark and no distribution readout. */
export function isNoVerdict(b: Band): boolean {
  return b === "unknown" || b === "unsupported" || b === "short" || b === "inapplicable";
}

/** "Chinese (zh)" via the browser's own display-name tables, in the UI's own language;
 *  falls back to the code. */
export function languageName(code: string | undefined): string {
  if (!code) return t("langUnknown");
  try {
    const name = new Intl.DisplayNames([messageLocale()], { type: "language" }).of(code);
    return name && name !== code ? `${name} (${code})` : code;
  } catch {
    return code;
  }
}

export function detectedLanguage(result:ScoreResult):string {
  const name=languageName(result.lang);
  return result.lang_prob===undefined ? name : `${name}, ${Math.round(result.lang_prob*100)}%`;
}

export { DEFAULT_FLAG_FROM, flagFromOf, flagLevel, type FlagFrom } from "./flagLevel";

/**
 * Bands that count as "flagged" — the counter, the toolbar menu's list, the toolbar badge,
 * flagged-only mode, and the underlines: `from` and every word above it.
 */
export function isFlaggedBand(b: Band, from: FlagFrom = DEFAULT_FLAG_FROM): boolean {
  const level = b === "assisted" ? 1 : BUCKET_BANDS.indexOf(b);
  return level >= 0 && level >= flagLevel(from);
}

export function isFlagged(r: ScoreResult, from: FlagFrom = DEFAULT_FLAG_FROM): boolean {
  if (r.sentenceLabels && !r.degraded && !r.unsupported && !r.insufficient)
    return r.sentenceLabels.some(k=>isFlaggedBand(DETECTOR_BANDS[k]!,from));
  return isFlaggedBand(band(r), from);
}
