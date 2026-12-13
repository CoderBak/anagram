import { resultLevel } from "./band";
// lib/render/highlight.ts — in-place marking via the CSS Custom Highlight API.
//
// ZERO DOM mutation: we build `Range`s over the unit's text and add them to a
// named `Highlight` registered with `CSS.highlights.set`, painted by the
// `::highlight()` rules injected once by `registerHighlightStyles()`.
//
// v2: a unit may span SEVERAL visual paragraphs (merged short runs), so we paint
// ONE RANGE PER PART — never a single range across parts, which would sweep up
// interstitial content (code blocks, images) that is not part of the unit.
//
// v3 additions:
// - shadow-root adoption: ::highlight() rules only paint text whose tree scope
//   has the rule, so surfaces we render INTO a shadow root (the Docs overlay)
//   adopt a shared constructable sheet carrying the same rules;
// - print suppression: verdict marks are reading aids, not document content —
//   all rules live under `@media screen`.
// - forced colours (a high-contrast theme): the browser paints every registered highlight
//   in the system's selection colours, whatever the rules say, so every read paragraph
//   looked selected. There the highlights are kept but not registered (inForcedColors);
//   the chips still say everything.
//
// v4: marks are per STRETCH. A paragraph longer than the model reads in one pass is read
// in overlapping passes, and each stretch between two pass edges is marked in the colour
// of the passes that read it combined (lib/capture/windows.ts) — so a paragraph that turns
// from human to AI halfway shows where. Ranges then start and end inside text nodes
// (lib/dom/locate.ts); still nothing in the page is touched. Text no pass covers (past the
// pass cap) and text only passes the language gate refused read get no mark: a mark claims
// that the model read what it covers.
//
// v6 — FOUR COLOURS. Every read stretch is underlined in its word's colour
// (lib/render/scale.ts): green, gold, orange, crimson, so a page read together sorts itself at
// a glance. Human's green is laid on half-strength, so a mostly human page stays calm and the
// other three stand out of it. The line is solid, never wavy (the spell-checker's "this is
// wrong"), and the same weight everywhere. How sure the model is shows in the card, not on the line. Underlines are
// all on or all off (setHighlightsVisible); there is no flagged-only mode.
//
// Detail on demand: while a unit is ACTIVE — its chip hovered, its card pinned, or a
// jump from the panel or the next/previous-flagged command just landed on it — its
// stretches also carry a tint of their colour, so the reader sees exactly which text was
// read and how each window scored. Its ranges move into a second set of highlight names
// for as long as it lasts (::highlight() rules are global per tree scope, so one unit
// cannot be styled apart from the others in any other way), and move back when the
// pointer leaves. Nothing animates: the highlight pseudo-element takes no transition, so
// there is no motion to hold back under prefers-reduced-motion.
//
// ::highlight() rules cannot take a colour per range: one name per word (SCALE_STEPS + 1),
// each at rest or active.
//
// Only the marks NEAR THE SCREEN are registered (on the page's own DOM; a surface that locates
// its text itself registers what it has drawn). Chromium validates every registered range
// again whenever the document changes — a feed's ticking counter, a chat's next message — on
// screen or not: fifty marked paragraphs off screen added 0.8 s per 10 s to a page changing
// twenty times a second, as many as on screen. A unit's ranges are kept while its text is
// more than a screen away, and go back into the registry as it comes within one (park).
import type { Unit } from "../types";
import type { UnitVerdict, WindowVerdict } from "../capture/windows";
import { locateSpans } from "../dom/locate";
import { band, isNoVerdict } from "./band";
import { scaleColor, scaleStep, SCALE_STEPS } from "./scale";
import { isDarkPage } from "./theme";

/** The highlight a step of the ramp is painted under, at rest or active. */
function markName(step: number, active: boolean): string {
  return `anagram-${active ? "a" : "s"}${String(step).padStart(2, "0")}`;
}

/** A solid rule under the words in the step's colour — never wavy, never anything that
 *  moves the text. */
function underline(color: string): string[] {
  return [
    "text-decoration-line: underline",
    "text-decoration-style: solid",
    `text-decoration-color: ${color}`,
    "text-decoration-thickness: 2px",
    "text-underline-offset: 3px",
    // Descenders cut a page's own underlines; ours would look like the page's own if it
    // did not, and a skipped mark is a mark a reader has to hunt for.
    "text-decoration-skip-ink: none",
  ];
}

/** How strongly human text's line is drawn: present, but quieter than the three that matter. */
const HUMAN_LINE = 0.5;

function buildCss(dark: boolean): string {
  const rules: string[] = [];
  const rule = (name: string, decl: string[]) => rules.push(`::highlight(${name}) { ${decl.join("; ")}; }`);
  for (let step = 0; step <= SCALE_STEPS; step++) {
    const score = step / SCALE_STEPS;
    const line = scaleColor(score, dark, step === 0 ? HUMAN_LINE : 1);
    const tint = scaleColor(score, dark, dark ? 0.24 : 0.18);
    rule(markName(step, false), underline(line));
    rule(markName(step, true), [`background-color: ${tint}`, ...underline(line)]);
  }
  return `@media screen {\n${rules.join("\n")}\n}`;
}

function highlightsSupported(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

const _highlights = new Map<string, Highlight>();
const forcedColors = typeof matchMedia === "function" ? matchMedia("(forced-colors: active)") : null;
/** A high-contrast theme is on, in which a registered highlight would read as a selection. */
function inForcedColors(): boolean {
  return forcedColors?.matches === true;
}
// The theme can change while the page is open: register or withdraw what is there.
forcedColors?.addEventListener?.("change", () => {
  if (!highlightsSupported()) return;
  for (const [name, h] of _highlights) {
    if (inForcedColors()) CSS.highlights.delete(name);
    else CSS.highlights.set(name, h);
  }
});

/** The Highlight a step's ranges live in — one set at rest, one for the active unit. */
function markHighlight(step: number, active: boolean): Highlight | null {
  if (!highlightsSupported()) return null;
  const name = markName(step, active);
  let h = _highlights.get(name);
  if (!h) {
    h = new Highlight();
    _highlights.set(name, h);
  }
  // Chrome empties the HighlightRegistry when a page reopens its document
  // (document.open()/write()); a cached Highlight must be re-registered to paint.
  if (inForcedColors()) CSS.highlights.delete(name);
  else if (CSS.highlights.get(name) !== h) CSS.highlights.set(name, h);
  return h;
}

/** A range of a unit's text on a step of the scale, kept per unit id so it can be cleared;
 *  `rest`: drawn while the unit is not active, as the underline setting says. */
interface Entry { step: number; range: Range; rest: boolean }
const _byUnit = new Map<string, Entry[]>();
/** The one unit the reader is on — hovered chip, pinned card, or a jump's target. */
let _activeUnit: string | null = null;

// ---- marks far from the screen: kept, not registered ----------------------------------

/** How far from the viewport a unit's marks are registered: a screen above and below. */
const NEAR_MARGIN = "100% 0px";
/** Units whose ranges are kept out of the registry, being far from the screen. */
const _parked = new Set<string>();
/** The containers each marked unit's text is in, and the units each container holds. */
const _containersOf = new Map<string, Element[]>();
const _unitsOf = new Map<Element, Set<string>>();
/** Containers the observer has answered for, and of those the ones near the screen. */
const _known = new WeakSet<Element>();
const _near = new WeakSet<Element>();
let _nearIo: IntersectionObserver | null = null;

function nearObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  return (_nearIo ??= new IntersectionObserver((entries) => {
    const touched = new Set<string>();
    for (const e of entries) {
      _known.add(e.target);
      if (e.isIntersecting) _near.add(e.target);
      else _near.delete(e.target);
      for (const id of _unitsOf.get(e.target) ?? []) touched.add(id);
    }
    for (const id of touched) {
      if (isNear(id) === false) park(id);
      else unpark(id);
    }
    // Inside a page's own scroller (the PDF viewer, a mail client's message pane) the margin
    // does not reach: there a unit's marks are registered as its text comes into view.
    // (scrollMargin would reach it, but Chromium took "100%" of it to cover the whole page.)
  }, { rootMargin: NEAR_MARGIN }));
}

/** Whether a unit's text is near the screen: undefined until the observer has said. */
function isNear(id: string): boolean | undefined {
  const els = _containersOf.get(id) ?? [];
  if (els.some((el) => _near.has(el))) return true;
  return els.length > 0 && els.every((el) => _known.has(el)) ? false : undefined;
}

function park(id: string): void {
  if (_parked.has(id) || !_byUnit.has(id)) return;
  _parked.add(id);
  for (const e of _byUnit.get(id)!) {
    _highlights.get(markName(e.step, false))?.delete(e.range);
    _highlights.get(markName(e.step, true))?.delete(e.range);
  }
}

function unpark(id: string): void {
  if (!_parked.delete(id)) return;
  const active = _activeUnit === id;
  for (const e of _byUnit.get(id) ?? []) if (active || e.rest) markHighlight(e.step, active)?.add(e.range);
}

function watch(unit: Unit): void {
  const io = nearObserver();
  if (!io) return;
  const els = [...new Set(unit.parts.map((p) => p.container))];
  _containersOf.set(unit.id, els);
  for (const el of els) {
    let units = _unitsOf.get(el);
    if (!units) {
      _unitsOf.set(el, (units = new Set()));
      io.observe(el);
    }
    units.add(unit.id);
  }
}

function unwatch(id: string): void {
  _parked.delete(id);
  for (const el of _containersOf.get(id) ?? []) {
    const units = _unitsOf.get(el);
    units?.delete(id);
    if (units && units.size === 0) {
      _unitsOf.delete(el);
      _nearIo?.unobserve(el);
    }
  }
  _containersOf.delete(id);
}

/**
 * The `::highlight()` rules of the page's own document: a constructed sheet it adopts, not a
 * <style> written into its head. Firefox holds a <style> that a content script adds to the
 * page's Content-Security-Policy, so on a page whose policy refuses inline styles the marks
 * were registered and never painted, and the refusal went to the page as an event and to the
 * site's report-uri, naming moz-extension. A constructed sheet is outside the policy, in
 * every browser.
 */
let _docSheet: CSSStyleSheet | null = null;
/** Shared constructable sheet adopted by shadow-root surfaces (Docs overlay). */
let _shadowSheet: CSSStyleSheet | null = null;
let _visible = true;

/** Set by a surface that draws its own pages over its document (the PDF reader's white pages
 *  on a dark viewer): whether those pages are dark. Unset, the document's own background says. */
let _surfaceDark: boolean | null = null;

function surfaceIsDark(): boolean {
  return _surfaceDark ?? isDarkPage();
}

/** The palette follows `dark` pages from now on, whatever the document's background. */
export function setHighlightSurface(dark: boolean | null): void {
  _surfaceDark = dark;
  if (_docSheet || _shadowSheet) applyCss();
}

let appliedDark: boolean | undefined;
function applyCss(dark = surfaceIsDark()): void {
  appliedDark = dark;
  const css = buildCss(dark);
  if (_docSheet) _docSheet.replaceSync(css);
  if (_shadowSheet) _shadowSheet.replaceSync(css);
}

/** Adopt the `::highlight()` rules into the document once (again if the page let go of them:
 *  a page may set its own adoptedStyleSheets, or replace its document). */
export function registerHighlightStyles(): void {
  if (!highlightsSupported()) return;
  if (_docSheet && [...document.adoptedStyleSheets].includes(_docSheet)) return;
  // A constructed sheet belongs to the document it was made in, and a replaced document
  // refuses it: that one is given a sheet of its own.
  for (const fresh of [false, true]) {
    if (fresh || !_docSheet) {
      _docSheet = new CSSStyleSheet();
      _docSheet.disabled = !_visible;
      applyCss();
    }
    try {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, _docSheet];
      return;
    } catch {
      /* made for a document that is gone */
    }
  }
}

/**
 * The sheet that makes highlights paint inside a shadow root we render into (the Docs
 * overlay), or none where there are no highlights. ::highlight() rules do not cross tree
 * scopes, so each such root adopts this shared sheet carrying the same rules.
 */
export function highlightSheets(): CSSStyleSheet[] {
  if (!highlightsSupported()) return [];
  if (!_shadowSheet) {
    _shadowSheet = new CSSStyleSheet();
    applyCss();
    _shadowSheet.disabled = !_visible;
  }
  return [_shadowSheet];
}

/** Instantly show/hide ALL highlights by toggling the stylesheets (keeps ranges). */
export function setHighlightsVisible(visible: boolean): void {
  _visible = visible;
  if (_docSheet) _docSheet.disabled = !visible;
  if (_shadowSheet) _shadowSheet.disabled = !visible;
  _painter?.show(visible);
}

/**
 * The unit the reader is on, or null. Its stretches carry their tint for as long as it
 * lasts — the "detail on demand" half of the marks. Only one unit is
 * ever active: showing a second one's extent while the pointer sits on the first would
 * say the two were read together.
 */
export function setActiveUnit(id: string | null): void {
  if (id === _activeUnit) return;
  const previous = _activeUnit;
  _activeUnit = id;
  if (previous) restate(previous, false);
  if (id) restate(id, true);
}

/** Let go of `id` — but only if it is still the active one, so a unit whose flash has
 *  run out cannot take the marks off the chip the pointer has moved on to. */
export function clearActiveUnit(id: string): void {
  if (_activeUnit === id) setActiveUnit(null);
}

/** Move one unit's ranges between the resting highlights and the active ones. Active, every
 *  range the unit was read from shows; at rest, only the ones drawn at rest (`rest`). */
function restate(id: string, active: boolean): void {
  if (_painted.has(id)) _painter?.activate(id, active);
  const entries = _byUnit.get(id);
  // A parked unit's ranges go back into the set it is in when it comes near (unpark).
  if (!entries || _parked.has(id)) return;
  for (const e of entries) {
    markHighlight(e.step, !active)?.delete(e.range);
    if (active || e.rest) markHighlight(e.step, active)?.add(e.range);
  }
}

/** Re-evaluate the page background and swap the palette (site theme toggles). */
export function refreshHighlightTheme(): void {
  if (!_docSheet && !_shadowSheet) return;
  const dark = surfaceIsDark();
  if (dark !== appliedDark) applyCss(dark);
}

/**
 * How a surface that is NOT the page's own DOM finds a stretch of a unit's text on
 * screen. The PDF reader installs one: there a paragraph was reconstructed from glyphs at
 * coordinates, so locateSpans — which re-derives the text from the nodes and insists it
 * matches — can never answer, and "everything between the first node and the last" would
 * sweep up whatever the reconstruction left out (a running head, the other column). The
 * reader knows which run of which page every character came from and hands back ranges
 * over exactly those glyphs. Null from it falls back to the whole unit, as always.
 * Undefined says the unit is not the locator's own — a page that shows one document among
 * ordinary text (lib/surfaces/) — and that unit is located the way any page's is.
 */
export type RangeLocator = (
  unit: Unit,
  spans: ReadonlyArray<{ start: number; end: number }>,
) => Range[][] | null | undefined;

let _locator: RangeLocator | null = null;

/** Install (or, with null, remove) the locator above. One per document. */
export function setRangeLocator(locator: RangeLocator | null): void {
  _locator = locator;
}

/**
 * Marks for text the page cannot show a highlight on. Google Drive previews a file as page
 * images under a layer of lines set at 1% opacity (lib/surfaces/): a highlight on that text
 * is painted at 1% too, and in a font that does not match the picture. Such a surface draws
 * the marks itself, over the picture, from the same ranges and the same steps of the scale.
 */
export interface MarkPainter {
  /** Draw these marks for `unit`, or return false to leave it to the page's highlights. A
   *  mark not `rest` shows only while the unit is active. */
  paint(unit: Unit, marks: ReadonlyArray<{ step: number; ranges: readonly Range[]; rest: boolean }>, active: boolean): boolean;
  /** Take a unit's marks off again. */
  clear(id: string): void;
  /** The unit became (or stopped being) the one the reader is on. */
  activate(id: string, active: boolean): void;
  /** Show or hide every mark it drew. */
  show(visible: boolean): void;
}

let _painter: MarkPainter | null = null;
/** Units whose marks the painter holds rather than the highlight registry. */
const _painted = new Set<string>();

/** Install (or, with null, remove) the painter above. One per document. */
export function setMarkPainter(painter: MarkPainter | null): void {
  _painter = painter;
  painter?.show(_visible);
}

/** One range per part, first text node to last — the whole unit, as it was scanned. */
function wholeParts(unit: Unit): Range[] {
  const ranges: Range[] = [];
  for (const part of unit.parts) {
    const first = part.nodes[0];
    const last = part.nodes[part.nodes.length - 1];
    if (!first || !last) continue;
    try {
      const range = new Range();
      range.setStart(first, 0);
      range.setEnd(last, last.textContent?.length ?? 0);
      ranges.push(range);
    } catch {
      /* node detached mid-flight — skip this part */
    }
  }
  return ranges;
}

/** Stretches as runs of one step: neighbours that touch and land on the same step of the
 *  scale are one span, so a long paragraph is as few ranges as its colours need. */
function stepRuns(stretches: readonly WindowVerdict[]): Array<{ start: number; end: number; step: number }> {
  const runs: Array<{ start: number; end: number; step: number }> = [];
  for (const st of stretches) {
    const step = resultLevel(st.result);
    const last = runs[runs.length - 1];
    if (last && last.end === st.start && last.step === step) last.end = st.end;
    else runs.push({ start: st.start, end: st.end, step });
  }
  return runs;
}

/**
 * Register what was read, stretch by stretch, each in the colour of its own score;
 * "unavailable" and "unsupported" get no mark, and neither does text no scored pass read.
 * At rest only what the underline setting draws shows: the stretches from `minLevel` up, the
 * level paragraphs are flagged from (Settings), and none when `atRest` is false (a paragraph
 * that is not flagged, or underlines off). While the unit is active — its chip hovered —
 * every stretch it was read from shows, so the reader sees the scope of any verdict.
 * Detection cannot attribute below what the model read in one pass, so that is the grain
 * of the marks: the whole unit for nearly every paragraph (one pass, marked uniformly in
 * the chip's colour, no offsets resolved), and stretch by stretch between pass edges for a
 * long one.
 *
 * When a stretch cannot be found in the page any more (the DOM changed between the scan
 * and the verdict), the unit falls back to whole parts in the AGGREGATE colour rather
 * than showing nothing; the mutation observer is about to retire it anyway.
 */
export function setHighlight(unit: Unit, verdict: UnitVerdict, minLevel = 0, atRest = true): void {
  if (!highlightsSupported()) return;

  clearHighlight(unit.id);

  if (isNoVerdict(band(verdict.result))) return; // no verdict → no mark

  const marks: Array<{ step: number; ranges: Range[]; rest: boolean }> = [];
  const rest = (step: number): boolean => atRest && step >= minLevel;
  if (!verdict.stretches.length) return;
  const only = verdict.stretches.length === 1 ? verdict.stretches[0] : undefined;
  const onePass = verdict.windows.length === 1 && only?.start === 0 && only.end === unit.text.length;
  // The stretches the verdict judged, neighbours on one step of the scale drawn as one.
  const runs = stepRuns(verdict.stretches);
  // With a locator even a ONE-PASS unit is placed span by span: on a surface whose text is
  // not what its nodes say, the whole-parts shortcut would cover more than was read.
  const own = _locator?.(unit, onePass ? [{ start: 0, end: unit.text.length }] : runs);
  const located = own !== undefined ? own : onePass ? null : locateSpans(unit.parts, unit.text, runs);
  if (!located && !onePass && verdict.windows.some(w => w.result.sentenceLabels?.length)) return;
  const whole = resultLevel(only?.result ?? verdict.result);
  if (located && own !== undefined && onePass) {
    marks.push({ step: whole, ranges: located[0] ?? [], rest: rest(whole) });
  } else if (located) {
    // One list of ranges per span asked about (RangeLocator, locateSpans).
    runs.forEach((run, i) => marks.push({ step: run.step, ranges: located[i] ?? [], rest: rest(run.step) }));
  } else {
    marks.push({ step: whole, ranges: wholeParts(unit), rest: rest(whole) });
  }

  // A unit re-rendered while the pointer is still on its chip (a verdict landing on a
  // hovered paragraph) keeps its marks where the reader can see them.
  const active = _activeUnit === unit.id;
  if (_painter?.paint(unit, marks, active)) {
    _painted.add(unit.id);
    return;
  }
  const entries: Entry[] = [];
  for (const { step, ranges, rest } of marks) for (const range of ranges) if (!inClosedTree(range)) entries.push({ step, range, rest });
  if (entries.length === 0) return;
  _byUnit.set(unit.id, entries);
  // On a surface with a locator of its own (the PDF reader, a preview's pdf.js) the text is
  // what the surface has drawn, a few pages of it, its layers replaced as it draws others:
  // what is registered is bounded already, and no observer could follow those layers.
  if (_locator === null) {
    watch(unit);
    // Known to be far (a paragraph read ahead in the background): kept until it comes near.
    if (isNear(unit.id) === false) {
      _parked.add(unit.id);
      return;
    }
  }
  for (const e of entries) if (active || e.rest) markHighlight(e.step, active)?.add(e.range);
}

/**
 * A range in a CLOSED shadow tree — another extension's panel, a component the page keeps
 * closed, which the walk reads through the extension API (lib/dom/shadow.ts) — is never
 * registered: the registry is the page's to read, and a Range is not retargeted, so its
 * startContainer would hand the page a root it was closed to. Such text keeps its chip.
 */
function inClosedTree(range: Range): boolean {
  for (const node of [range.startContainer, range.endContainer]) {
    const root = node.getRootNode();
    if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot && root.mode === "closed") return true;
  }
  return false;
}

/** Remove all highlight ranges associated with a unit id. */
export function clearHighlight(id: string): void {
  if (_activeUnit === id) _activeUnit = null;
  if (_painted.delete(id)) _painter?.clear(id);
  const entries = _byUnit.get(id);
  if (!entries) return;
  for (const e of entries) {
    // Which of the two sets a range sits in depends on whether the unit was being looked
    // at when it went; asking both is cheaper than remembering.
    _highlights.get(markName(e.step, false))?.delete(e.range);
    _highlights.get(markName(e.step, true))?.delete(e.range);
  }
  _byUnit.delete(id);
  unwatch(id);
}
