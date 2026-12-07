// lib/render/dist.ts — the verdict readout shared by the hover card and the selection
// card: where the score sits on the human → AI-generated scale, drawn as the four words'
// slices, and the four probabilities, each by its word's colour. How sure the word is is a
// line of its own (unsureNote), not a shading on the scale.
import type { ScoreResult } from "../contract";
import type { UnitVerdict } from "../capture/windows";
import { t, tn } from "../i18n";
import { DETECTOR_BANDS, resultBands, resultLevel, band, bandLabel, BUCKET_BANDS, isNoVerdict, type Band } from "./band";
import { windowScores, type WindowReadout } from "./coverage";
import { formatScore } from "./score";
import { verdictConfidence } from "./confidence";
import { bandColorRules, levelOf, nearestOtherLevel, scaleGradient } from "./scale";

const at = (x: number): string => `${(Math.min(Math.max(x, 0), 1) * 100).toFixed(1)}%`;
const percent = (p: number): number => Math.round(Math.max(p, 0) * 100);

/** Below this chance that its word is right (lib/render/confidence.ts) a card says what else
 *  the verdict could have been. */
const UNSURE_BELOW = 0.5;

/** The card's line for a verdict whose word is likely wrong — the word it could as well have
 *  been — or "" when the word is likely right. */
export function unsureNote(verdict: UnitVerdict): string {
  if (verdict.result.probs.length === 3) return "";
  return verdictConfidence(verdict) < UNSURE_BELOW ? t("cardUnsure", bandLabel(BUCKET_BANDS[nearestOtherLevel(verdict.result.score)]!)) : "";
}

/** Contiguous sentences with the same decoder label share one numbered range in plain-text readouts. */
export function sentenceReadout(labels:readonly number[]): string {
  const runs:string[]=[];
  for(let start=0; start<labels.length;) {
    let end=start+1;
    while(end<labels.length && labels[end]===labels[start]) end++;
    const range=end===start+1 ? String(end) : `${start+1}–${end}`;
    runs.push(range+" "+bandLabel(DETECTOR_BANDS[labels[start]!]!));
    start=end;
  }
  return runs.join(", ");
}

/** Show the exact words only when the decoder assigned different labels within the passage. */
export function appendMarkedText(card: HTMLElement, text: string, verdict: UnitVerdict, onPopulate?: () => void): void {
  const spans = verdict.stretches;
  if (verdict.result.probs.length !== 3 || !spans.some(s => s.result.bucket !== spans[0]!.result.bucket)) return;
  const detail = document.createElement("details");
  detail.className = "excerpt";
  const summary = document.createElement("summary");
  summary.textContent = t("selectionMarkedText");
  detail.append(summary);
  detail.addEventListener("toggle", () => {
    if (!detail.open || detail.childElementCount > 1) return;
    const excerpt = document.createElement("p");
    let end = 0;
    for (const span of spans) {
      excerpt.append(text.slice(end, span.start));
      const mark = document.createElement("span");
      mark.className = `b${resultLevel(span.result)}`;
      mark.title = bandLabel(band(span.result));
      mark.textContent = text.slice(span.start, span.end);
      excerpt.append(mark);
      end = span.end;
    }
    excerpt.append(text.slice(end));
    detail.append(excerpt);
    onPopulate?.();
  });
  card.append(detail);
}

/** One header for passage and selection cards. A status without a verdict has no score slot. */
export function cardHeading(b: Band, words: number, action: string, result?: ScoreResult, label = bandLabel(b)): string {
  const scored = result && !isNoVerdict(b);
  const dot = scored ? `<span class="sw b${resultLevel(result)}" aria-hidden="true"></span>` : "";
  const number = scored ? `<span class="big" title="${t(result.probs.length === 3 ? "passageScoreFormula" : "cardScaleTitle")}">${formatScore(result.score)}</span>` : "";
  return `<div class="head"><div class="rating"><span class="verdict band-${b}">${dot}${label}</span>${number}</div>` +
    `<div class="card-tools"><span class="word-count">${tn("pasteWords", words)}</span>${action}</div></div>`;
}

export function cardRow(label: string, value: string, cls = ""): string {
  return `<div class="row${cls}"><span class="k">${label}</span><span class="v">${value}</span></div>`;
}

/** The readout's markup; placeMarkers puts the score's marker on its scale once it is in. */
export function distributionHtml(r: ScoreResult, read: WindowReadout | null, paragraphs = 1): string {
  // The scale repeats what the number and the rows below it say, so it is not read out.
  const scale =
    `<div class="scale" aria-hidden="true"><span class="track"></span>` +
    `<span class="marker" data-at="${at(r.score)}"></span></div>` +
    `<div class="ends" aria-hidden="true"><span>${bandLabel("human")}</span><span>${bandLabel("ai")}</span></div>`;
  const rows = r.probs
    .map((p, i) => {
      return (
        `<div class="drow"><span class="ddot b${r.probs.length===3 && i===2 ? 3 : i}"></span>` +
        `<span class="dk">${bandLabel(resultBands(r)[i]!)}</span><span class="dv">${percent(p)}%</span></div>`
      );
    })
    .join("");
  const passes = read
    ? cardRow(t("cardWindows", read.count), windowScores(read), " wins") +
      (read.cutShort ? cardRow(t("cardWindowsCut"), t("cardOfCount", read.cutShort, read.count)) : "") +
      (read.skipped ? cardRow(t("cardWindowsSkipped"), t("cardOfCount", read.skipped, read.count)) : "") +
      `<div class="foot">${t("coverageAveraged", read.count).trim()}</div>`
    : "";
  return `<div class="dist">${r.probs.length === 3 ? "" : scale}<div class="drows">${rows}</div></div>` +
    (r.probs.length === 3 ? `<div class="foot">${t("passageScoreFormula")}</div>` : "") +
    (paragraphs > 1 ? cardRow(t("cardPartsTogether"), String(paragraphs)) : "") +
    (passes ? `<details class="pass-details"><summary>${t("cardPassDetails")}</summary>${passes}</details>` : "");
}

/**
 * Each scale's marker at its score, set through the element's style rather than written as a
 * style attribute in the markup: Firefox holds an attribute that a content script writes into
 * a page to the page's Content-Security-Policy, and a policy without 'unsafe-inline' refused
 * it and told the page so at every card.
 */
export function placeMarkers(root: ParentNode): void {
  for (const marker of root.querySelectorAll<HTMLElement>(".dist .marker[data-at]")) marker.style.left = marker.dataset.at!;
}

/** Shared styles (light + dark) for the readout. Hosts using it set .pg-dark on themselves. */
export const DIST_CSS = `
${bandColorRules(".excerpt span", ":host(.pg-dark)")}
.excerpt { margin: .35em 0 0; }
.excerpt summary { cursor: pointer; }
.excerpt p { max-height: min(12em, 32vh); overflow: auto; margin: .4em 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.excerpt span { text-decoration: underline var(--c) 2px; text-underline-offset: 2px; }
${bandColorRules(".sw", ":host(.pg-dark)")}
${bandColorRules(".dist .ddot", ":host(.pg-dark)")}
.sw {
  display: inline-block;
  width: 0.62em;
  height: 0.62em;
  margin-inline-end: 0.42em;
  border-radius: 50%;
  vertical-align: middle;
  background: var(--c);
}
.card .head, .rating, .card-tools { display: flex; align-items: center; }
.card .head { flex-wrap: wrap; gap: 0 8px; }
.rating { align-items: baseline; flex-wrap: wrap; gap: 0 5px; min-width: 0; }
.card-tools { margin-inline-start: auto; gap: 3px; max-width: 100%; }
.word-count { color: #63636c; font-size: 11px; font-variant-numeric: tabular-nums; }
:host(.pg-dark) .word-count { color: #a1a4ad; }
.pass-details { margin: 3px 0; }
.pass-details > summary { cursor: pointer; padding-block: 3px; color: inherit; font-size: 11px; }
.dist { margin-block: 2px; }
.dist .scale { position: relative; height: 10px; margin: 6px 0 2px; }
.dist .track {
  position: absolute;
  inset: 2px 0;
  border-radius: 3px;
  background: ${scaleGradient(false)};
}
.dist .marker {
  position: absolute;
  top: -2px;
  bottom: -2px;
  width: 3px;
  margin-left: -1.5px;
  border-radius: 2px;
  background: #1f2328;
  box-shadow: 0 0 0 1.5px #ffffff;
}
.dist .ends {
  display: flex;
  justify-content: space-between;
  font-size: 9.5px;
  line-height: 1.3;
  color: #737373;
}
.dist .drows {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  font-size: 11px;
  line-height: 1.45;
  color: #52525b;
}
.dist .ends + .drows { margin-top: 4px; }
.dist .drow { display: inline-flex; align-items: baseline; gap: 3px; max-width: 100%; }
.dist .dk { overflow-wrap: anywhere; }
.dist .ddot { width: 6.5px; height: 6.5px; border-radius: 50%; align-self: center; background: var(--c); }
.dist .dv { font-variant-numeric: tabular-nums; text-align: right; color: #18181b; font-weight: 500; }
:host(.pg-dark) .dist .track { background: ${scaleGradient(true)}; }
:host(.pg-dark) .dist .marker { background: #f1f2f4; box-shadow: 0 0 0 1.5px #191a1d; }
:host(.pg-dark) .dist .ends { color: #9a9da6; }
:host(.pg-dark) .dist .drows { color: #a1a4ad; }
:host(.pg-dark) .dist .dv { color: #f1f2f4; }
@media (forced-colors: active) {
  .sw, .dist .ddot, .dist .track, .dist .marker { forced-color-adjust: none; }
}
`;
