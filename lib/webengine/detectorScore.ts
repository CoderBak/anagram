import type {Prepared} from "../fitted/filter";
import type {ScoreResult} from "../contract";
import {fittedRelease} from "../fitted/release";
import { labeledCharacterBucket } from "../detectorFormat";
import type { Tokenizer } from "./tokenizer";
import type { DetectorMeta, Crf } from "../detectorFormat";
export { checkDetector, type DetectorMeta, type Crf } from "../detectorFormat";
export interface Heads {
  token: Float32Array;
  segment: Float32Array;
  mixed: Float32Array;
}
// The checkpoint uses Python str.isspace(), which also includes NEL and the
// ASCII information separators. Every member of this set fits in one UTF-16 unit.
const space = String.raw`[\p{White_Space}\u001c-\u001f]`;
const detectorWhitespace = new RegExp(space, "u");
// Try the leading padding only at the start of a whitespace run. Retrying at
// every space in an indented paste makes the no-dash case quadratic.
const spacedDash = new RegExp(`(?:(?<!${space})${space}+)?([—–])${space}*`, "gu");
export function trimDetectorWhitespace(text: string): string {
  let start = 0, end = text.length;
  while (start < end && detectorWhitespace.test(text[start]!)) start++;
  while (end > start && detectorWhitespace.test(text[end - 1]!)) end--;
  return text.slice(start, end);
}

export function normalizeDetector(s: string): string {
  const normalized = s
    .normalize("NFC")
    .replace(/[‘’‚′]/gu, "'")
    .replace(/[“”„″]/gu, '"')
    .replace(/(?<=[\p{L}\p{N}_])–(?=[\p{L}\p{N}_])/gu, "-")
    .replace(spacedDash, (_, dash) => dash === "—" ? " -- " : " - ")
    .replace(/…/gu, "...")
    .replace(/[\u00a0\u2009\u202f]/gu, " ")
    .replace(/[\u200b-\u200d\ufeff]/gu, "")
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n");
  return trimDetectorWhitespace(normalized);
}
const maxIndex = (v: ArrayLike<number>) => (v[1]! > v[0]! ? (v[2]! > v[1]! ? 2 : 1) : v[2]! > v[0]! ? 2 : 0);
/** The release's word count. Eligibility checks can stop at the minimum. */
export function detectorWordCount(text: string, limit = Infinity): number {
  if (!/\p{L}/u.test(text)) return 0;
  const words = /[\p{L}\p{N}_]+(?:['’][\p{L}\p{N}_]+)*/gu;
  let count = 0;
  while (count < limit && words.test(text)) count++;
  return count;
}

export function enoughDetectorWords(text: string, minimum: number): boolean {
  return detectorWordCount(text, minimum) === minimum;
}

async function decodePassage(
  text: string,
  tok: Pick<Tokenizer, "clsId" | "sepId" | "encodeWithOffsets">,
  meta: Pick<DetectorMeta, "min_words" | "window" | "stride" | "architecture" | "document_fraction_basis">,
  crf: Crf,
  run: (ids: number[]) => Promise<Heads>,
  visit?: (unit: number, bucket: number) => void,
) {
  const {ids, offsets} = tok.encodeWithOffsets(text);
  const n = ids.length,
    last = Math.max(0, n - meta.window);
  const features = new Float64Array(n * 6),
    counts = new Uint32Array(n),
    mix = new Float64Array(n),
    weights = new Float64Array(n);
  for (let start = 0; ; start = Math.min(last, start + meta.stride)) {
    const end = Math.min(n, start + meta.window),
      len = end - start;
    const input = ids.slice(start, end);
    const qwen = meta.architecture === "qwen3_5_text";
    const { token, segment, mixed } = await run(qwen ? input : [tok.clsId, ...input, tok.sepId]);
    if (!token.every(Number.isFinite) || !segment.every(Number.isFinite) || !mixed.every(Number.isFinite))
      throw new Error("Detector produced invalid logits");
    const prior = [0, 0, 0],
      max = Math.max(...segment);
    segment.forEach((value, i) => {
      const weight = Math.exp(value - max);
      for (let k = 0; k < 3; k++)
        prior[k]! += weight * Math.max(0, 1 - 2 * Math.abs(i / 14 - k / 2));
    });
    const sum = prior.reduce((a, b) => a + b);
    const logPrior = prior.map(p => Math.log(Math.max(1e-6, p / sum)));
    const mixedDelta = mixed[1]! - mixed[0]!;
    for (let i = start; i < end; i++) {
      for (let k = 0; k < 3; k++) {
        features[i * 6 + k]! += token[(i - start + (qwen ? 0 : 1)) * 3 + k]!;
        features[i * 6 + 3 + k]! += logPrior[k]!;
      }
      const centre = 1 - Math.abs(i - start - (len - 1) / 2) / ((len + 1) / 2);
      weights[i]! += centre;
      mix[i]! += centre * mixedDelta;
      counts[i]!++;
    }
    if (start === last) break;
  }
  const back = new Uint8Array(n * 3);
  let score = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    mix[i]! /= weights[i]!;
    const cost = i ? Math.min(0, -crf.lambda + (crf.gamma * (mix[i - 1]! + mix[i]!)) / 2) : 0;
    score = crf.W.map((w, k) => {
      let best = k,
        previous = score[k]!;
      for (let j = 0; j < 3; j++)
        if (j !== k && score[j]! + cost > previous) {
          best = j;
          previous = score[j]! + cost;
        }
      back[i * 3 + k] = best;
      return (
        previous +
        crf.alpha[k]! +
        crf.delta[k]! +
        w.reduce((v, a, j) => v + (a * features[i * 6 + j]!) / counts[i]!, 0)
      );
    });
  }
  let label = maxIndex(score);
  const labels = new Uint8Array(n);
  for (let i = n - 1; i >= 0; i--) {
    labels[i] = label;
    label = back[i * 3 + label]!;
  }
  const ends: { offset: number; hasText: boolean }[] = [];
  let units = 0,
    scalars = 0;
  for (const m of text.matchAll(/[.!?…]+["'”’)\]]*(?=[\p{White_Space}\u001c-\u001f]|$)|\n[\p{White_Space}\u001c-\u001f]*\n/gu)) {
    const end = m.index + m[0].length;
    const span = text.slice(units, end);
    scalars += Array.from(span).length;
    units = end;
    ends.push({ offset: scalars, hasText: !!trimDetectorWhitespace(span) });
  }
  const sentenceStarts: number[] = [];
  let start = 0;
  ends.push({ offset: Infinity, hasText: !!trimDetectorWhitespace(text.slice(units)) });
  for (const end of ends) {
    let i = start;
    const votes = [0, 0, 0];
    while (i < n) {
      const [a, b] = offsets[i]!;
      if (Math.floor((a + Math.max(a, b - 1)) / 2) >= end.offset) break;
      votes[labels[i]!]!++;
      i++;
    }
    if (start < i && end.hasText) sentenceStarts.push(start);
    labels.fill(maxIndex(votes), start, i);
    start = i;
  }
  if (crf.l_min > 1) {
    const runs: { label: number; length: number }[] = [];
    for (const label of labels) {
      const last = runs.at(-1);
      if (last?.label === label) last.length++;
      else runs.push({ label, length: 1 });
    }
    while (runs.length > 1) {
      const i = runs.findIndex((r) => r.length < crf.l_min);
      if (i < 0) break;
      const left = runs[i - 1],
        right = runs[i + 1];
      const into =
        left && (!right || left.label === right.label || left.length >= right.length) ? left : right!;
      into.length += runs[i]!.length;
      runs.splice(i, 1);
      if (left && right && left.label === right.label) {
        left.length += right.length;
        runs.splice(i, 1);
      }
    }
    let offset = 0;
    for (const run of runs) {
      labels.fill(run.label, offset, offset + run.length);
      offset += run.length;
    }
  }
  const countsByLabel = [0, 0, 0];
  const allChars = meta.document_fraction_basis === "all_labeled_characters";
  let tokenIndex = 0, position = 0, total = 0;
  let unit = 0;
  for (const character of text) {
    while (tokenIndex + 1 < n && offsets[tokenIndex + 1]![0] <= position) tokenIndex++;
    if (allChars || !detectorWhitespace.test(character)) {
      countsByLabel[labels[tokenIndex]!]!++;
      total++;
    }
    visit?.(unit, labels[tokenIndex]!);
    unit += character.length;
    position++;
  }
  const probs = countsByLabel.map(v => v / Math.max(1, total));
  const bucket = allChars ? labeledCharacterBucket(countsByLabel, total) : maxIndex(probs);
  return { documentFractionBasis: meta.document_fraction_basis, sentenceLabels:sentenceStarts.map(start=>labels[start]!), bucket, probs, score: probs[2]! + probs[1]! / 2, tokens: n, truncated: false };
}

export async function detectorScore(
  raw: string,
  tok: Parameters<typeof decodePassage>[1],
  meta: Parameters<typeof decodePassage>[2] & Pick<DetectorMeta, "release_id">,
  crf: Crf,
  run: Parameters<typeof decodePassage>[4],
  prepared?: Prepared,
): Promise<Omit<ScoreResult, "id">> {
  const empty = {
    bucket: 0,
    probs: [1 / 3, 1 / 3, 1 / 3],
    score: 0,
    tokens: 0,
    truncated: false,
    insufficient: true,
  };
  if (!prepared && !fittedRelease(meta.release_id))
    return enoughDetectorWords(raw, meta.min_words)
      ? decodePassage(normalizeDetector(raw), tok, meta, crf, run)
      : empty;
  const { passages, info } =
    prepared ?? (await import("../fitted/filter")).prepareFitted(raw);
  if (!passages.length) return { ...empty, preprocessing: info };
  const counts = [0, 0, 0],
    sentenceLabels: number[] = [];
  const sourceRanges: NonNullable<ScoreResult["sourceRanges"]> = [];
  const evidence = new Uint8Array(raw.length);
  let tokens = 0;
  for (const view of passages) {
    const part = await decodePassage(
      view.text,
      tok,
      meta,
      crf,
      run,
      (unit, bucket) => {
        counts[bucket]!++;
        for (
          let i = view.starts[unit]!, end = view.ends[unit]!;
          i >= 0 && i < end;
          i++
        )
          evidence[i]! |= 1 << bucket;
      },
    );
    sentenceLabels.push(...part.sentenceLabels);
    tokens += part.tokens;
  }
  for (let a = 0; a < evidence.length; ) {
    const bits = evidence[a]!;
    let b = a + 1;
    while (b < evidence.length && evidence[b] === bits) b++;
    if (bits === 1 || bits === 2 || bits === 4)
      sourceRanges.push([a, b, bits === 1 ? 0 : bits === 2 ? 1 : 2]);
    a = b;
  }
  const labeledChars = counts.reduce((a, b) => a + b),
    probs = counts.map((n) => n / labeledChars);
  return {
    preprocessing: info,
    labeledChars,
    sourceRanges,
    sentenceLabels,
    documentFractionBasis: "all_labeled_characters",
    bucket: labeledCharacterBucket(counts, labeledChars),
    probs,
    score: probs[2]! + probs[1]! / 2,
    tokens,
    truncated: false,
  };
}
