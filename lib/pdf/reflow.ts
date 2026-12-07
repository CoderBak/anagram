// lib/pdf/reflow.ts — turning a PDF's text runs back into paragraphs.
//
// A PDF has no paragraphs. It has glyph runs placed at coordinates, and every
// paragraph the reader sees is an inference from geometry: which runs share a
// baseline, which baselines belong to the same column, where one block of text
// ends and the next begins. This is where the quality of the whole PDF feature is
// decided, so it lives here — pure, free of the DOM and of pdf.js types, and
// covered by test/node/pdf-reflow.test.ts with synthetic pages.
//
// COORDINATES. Everything is in page units with the origin at the page's TOP-LEFT
// and y growing DOWNWARD (lib/pdf/extract.ts flips pdf.js's bottom-up space), so
// "the top margin" is simply a small y and lines sort by y ascending.
//
// Rows with drawn cell boundaries or aligned data fields stay together and are excluded from scoring.
// Ambiguous layouts, reference lists and formula fragments are left as the paragraphs
// and lines they look like, and so are footnotes and captions, though
// a paragraph is joined across them (markAsides). Being clever there means guessing,
// and the walker's own filters (name lists, symbol noise, link density, the 50-word
// floor) already skip much of it. Ligatures are kept exactly as the PDF gives them; the model form
// (modelText) spells ﬁ/ﬂ out itself.
import type { TaggedRow } from "./taggedTables";
import type { TableRowBox } from "./tableGrid";
import { skipGap } from "../dom/text";
import { BARE_NUMBER, lineNumberMarks, type NumberMark, type PageContent } from "./lineNumbers";
import { finish } from "../slices";
import { append, least, most } from "./arrays";

/** One run of glyphs as the extractor hands it over. */
export interface PdfTextItem {
  /** The run's text, exactly as the PDF encodes it. */
  str: string;
  /** Left edge of the run. */
  x: number;
  /** The run's baseline, measured DOWN from the top of the page. */
  y: number;
  /** Advance width of the run. */
  width: number;
  /** Rendered glyph height (the effective font size). */
  height: number;
  /** The extractor's opaque id for the font this run is set in ("g_d0_f3"). */
  fontName?: string;
  /** The PDF marked a line break after this run. Advisory: many producers lie. */
  hasEOL?: boolean;
  /**
   * The run is not horizontal left-to-right. arXiv stamps every page 1 with a
   * 90°-rotated identifier down the left margin, which lands on top of the body
   * text once you look at x/width alone — rotated runs are dropped outright.
   */
  rotated?: boolean;
}

/** How far a run's baseline may turn from the page's horizontal before it counts as rotated.
 *  A scan's OCR layer is commonly skewed by a degree or two and is still the page's text;
 *  arXiv's identifier down the margin is at 90°, a diagonal watermark at 45°, and a line
 *  upside down at 180°. */
export const MOST_TILT_DEGREES = 5;

/** Whether a run set by this matrix (in the page's top-down space, `[a, b, c, d, e, f]`) is
 *  rotated: the angle of its baseline, (a, b), and nothing else. The entries themselves
 *  scale with the font size, and a slanted font (a synthetic italic) shears c, which turns
 *  no baseline. */
export function isRotated(matrix: readonly number[]): boolean {
  const [a = 1, b = 0] = matrix;
  return Math.abs(Math.atan2(b, a)) * (180 / Math.PI) > MOST_TILT_DEGREES;
}

/** One page's runs plus the page box they were placed in. */
export interface PdfPageText {
  /** 1-based page number, the way the reader prints it. */
  page: number;
  width: number;
  height: number;
  items: PdfTextItem[];
  tables?: TableRowBox[];
  taggedRows?: TaggedRow[];
  /**
   * pdf.js's viewport transform at scale 1 — PDF user space to this page's top-left
   * space — for a reading that arrives in PDF coordinates (lib/pdf/structured.ts).
   * Absent means an unrotated page with its origin at the corner.
   */
  transform?: number[];
  /** The PDF name of each font the items are set in, by the extractor's id, where the
   *  viewer has loaded it ("g_d0_f2" → "BXJUHM+CMMI10"). */
  fonts?: Record<string, string>;
}

/**
 * Where one stretch of a block's text was set on the page.
 *
 * `item` is an index into THAT page's `items`, which is also the index of the text
 * layer's span for the run: pdf.js pushes exactly one span per item that carries a
 * `str`, in order, and lib/pdf/extract.ts keeps exactly those items (lib/pdf/units.ts
 * relies on the correspondence). Characters no run covers are the reflow's own — the
 * space it puts between two lines, the space between two runs of a line — and characters
 * of an item no run mentions were dropped: a running head, a page number, the hyphen a
 * line break left behind.
 */
export interface SourceRun {
  /** 1-based page number, the way the reader prints it. */
  page: number;
  /** Index into that page's `items`. */
  item: number;
  /** Offset in the BLOCK's text where the stretch begins. */
  at: number;
  /** How many characters of the block's text it covers. */
  length: number;
  /** Offset inside the item's own `str` of the first of those characters. */
  from: number;
}

/** A block of reading-order text: one paragraph as the model reads it. */
export interface ReflowBlock {
  kind: "heading" | "paragraph" | "table";
  text: string;
  /** The page the block starts on. */
  page: number;
  /** Where every stretch of `text` came from, in reading order. */
  runs: SourceRun[];
  /**
   * The block is set INTO the text and read outside it: a figure caption, a footnote, or
   * the front matter of a paper. It is a paragraph like any other and is scored like one;
   * what it is not is a neighbour, so short paragraphs are never read together with it or
   * across it (lib/pdf/units.ts).
   */
  apart: boolean;
  /**
   * Nothing of the text before it runs into this block: another column, another page,
   * the front matter. A paragraph the reflow already sewed across such a break is ONE
   * block and says false, because the break is inside it rather than in front of it.
   */
  columnBreak: boolean;
  /**
   * The block opens another page of the same writing, where the paragraph before it ended its
   * sentence (lib/pdf/structured.ts): short paragraphs are not read together across it, but a
   * short text right after it that cannot stand alone is still read with the paragraph before
   * it — the tail of a paragraph the page cut at a full stop, the page's only text before a
   * heading.
   */
  pageTurn?: boolean;
  /**
   * The block stops where a display equation the reader passes over takes its sentence on:
   * "…can be written equivalently as". An open end then says the sentence goes on, not
   * that the block is a label (lib/pdf/units.ts). Only lib/pdf/structured.ts knows it.
   */
  runsOn?: boolean;
}

// ---- tuning ---------------------------------------------------------------------------
// Every constant below is a RATIO of something the page itself supplies (its own font
// size, its own line pitch, its own width), never an absolute point value: the same
// rules have to hold for a 6-point footnote and a 40-point slide.

/** Two runs share a line while their baselines are within this much of the larger size.
 *  Swept on the PDF benchmark's dev split (2026-10-10): 0.55 split a paragraph's lines where a
 *  formula or a reference mark set them a little apart, and at 0.7 the boundaries of the dev
 *  papers read at 92.2% F1 rather than 90.8%, of the held-out ones at 92.0% rather than 91.1%,
 *  coverage and leakage unchanged; olmOCR-Bench's pages pass as many tests. Past it, lines
 *  set close merge (0.8: more paragraphs run together, more leakage). */
const BASELINE_TOL = 0.7;
/** A single letter set this much larger than the body is a drop cap, not a word. */
const DROP_CAP_SIZE = 1.8;
/** The text beside a drop cap begins within this many ems of its right-hand edge. */
const DROP_CAP_GAP = 1.5;
/** A drop cap is cut to the top of its first line, to within this share of the body size. */
const DROP_CAP_ALIGN = 0.7;
/** …and is sunk at least this many lines deep, which is what makes it a drop cap. */
const DROP_CAP_LINES = 2;
/** A gap wider than this share of the font size is a word space, not kerning. */
export const SPACE_GAP = 0.2;
/** Below this many lines a page is a title page — not enough of a layout to read. */
const MIN_LINES_FOR_COLUMNS = 6;
/**
 * A column holds at least this share of an even split of the page's text, in characters
 * — half of a 1/N share. At two columns that is the 0.25 the two-column rule always used; at three
 * it is 0.167, which a table's stray gap or a ragged indent never reaches.
 */
const COLUMN_EVEN_SHARE = 0.5;
/** A gutter narrower than this share of the page width, or than the type is high, is just
 *  word spacing. */
const GUTTER_MIN_WIDTH = 0.015;
const GUTTER_MIN_EMS = 1;
/**
 * A gutter runs the height of the page. Cut the page's text into horizontal bands and a
 * real gutter is clear, with text on BOTH sides of it, in at least this share of the
 * bands that hold any text at all — which a table's column gaps (a few bands deep) and
 * the ragged indent of a list (text on one side only) never manage. Below half rather
 * than above, because a full-width title, abstract, spanning table or figure legitimately
 * covers the gutter for a third of the page and the columns below it are still columns.
 */
const GUTTER_BAND_SHARE = 0.45;
/** How many horizontal bands that test cuts a page into. */
const GUTTER_BANDS = 12;
/** How finely the page is scanned across for run-free columns of white. */
const GUTTER_CELLS = 400;
/** More columns than a newspaper prints: past this the page is a grid, not a text page. */
const MAX_COLUMNS = 5;
/**
 * A run has to cross a gutter by half its own type size on BOTH sides before it counts
 * as spanning it. A justified column's last word can end a point or two into the white
 * the gutter finder measured, and treating that as a spanning line would put the whole
 * line — both columns of it — back into one piece of reading order.
 */
const STRADDLE_TOL = 0.5;
/**
 * The margin bands, as a share of the page height. They are not symmetric because the
 * furniture is not: a running head sits just under the top edge, while a page number
 * sits ON the one-inch bottom margin, at 0.90 of the height, which the last line of a
 * densely set page can come within a few points of.
 */
const MARGIN_TOP = 0.09;
const MARGIN_BOTTOM = 0.88;
/** A repeating margin line must appear on at least this share of the pages. */
const RUNNING_MIN_SHARE = 0.5;
/** …and on at least this many, so a two-page document still loses its header. */
const RUNNING_MIN_PAGES = 2;
/**
 * A bound book runs two different heads: the author's name on the left-hand pages and
 * the title on the right-hand ones, so each of them appears on only half the document.
 * A head that keeps to one parity is judged against the pages of THAT parity, but it has
 * to have repeated this many times first — twice is what a section heading landing high
 * on two odd pages also does.
 */
const RUNNING_MIN_PARITY_PAGES = 3;
/** A vertical gap wider than this many line pitches starts a new paragraph. */
export const PARA_GAP = 1.45;
/** A first-line indent of at least this much of the font size starts a paragraph. */
export const INDENT = 0.5;
/** A line ending this far short of the column's right edge is a last line. */
export const SHORT_LINE = 2;
/** A column's edges are where this share of its lines start left of, and the same share end
 *  right of, so an indent or a short last line does not move them. */
export const EDGE_PERCENTILE = 0.15;
/** The line pitch where no step between lines gives it: this many times the type size. */
export const PITCH_OF_SIZE = 1.2;
/**
 * Type differing by this much is a different kind of text: a new block within a column,
 * and, across a column or a page break, a block that is not the continuation of the one
 * the break interrupted — a caption's second half is set in caption type, not body type.
 */
const SIZE_CHANGE = 0.15;
/** Type this much larger than the document's body size reads as a heading. */
const HEADING_SIZE = 1.12;
/** A heading is short; anything longer is a paragraph set in display type. */
const HEADING_MAX_WORDS = 20;
/** A face carrying less than this share of the document's text is a display face. */
const DISPLAY_FONT_SHARE = 0.06;
/** Type this much smaller than the body, at the foot of a column, is a footnote. */
const FOOTNOTE_SIZE = 0.92;
/**
 * The labels a caption opens with. A short list of the English ones and nothing more: it
 * is not a dictionary but a typographic convention, and where it does not fire — a German
 * "Abbildung 3", a Chinese caption — the text simply keeps the reading it has today.
 */
const CAPTION_START = /^(?:fig(?:ure|s?\.)?|table|tab\.|chart|listing|algorithm|scheme)\s*\d/i;
/** A caption is a legend, not an argument; past this length it is prose about a figure. */
const CAPTION_MAX_WORDS = 60;
/** At most this many footnotes and captions may stand between a paragraph and its rest. */
const ASIDE_MAX = 2;
/** "2", "3.1", "IV." — how a printed section announces itself. */
const SECTION_NUMBER = /^(?:\d+(?:\.\d+)*\.?|[IVXLC]+\.)\s+\p{Lu}/u;
/**
 * How an item of a list announces itself: a bullet, a number, a letter in brackets, a
 * reference's [7]. Each item is a block of its own — welding a list into one paragraph
 * gives the scorer a run of unrelated half-sentences, and every item after the first has
 * its own verdict to earn. The marker must be followed by a space, which is what keeps
 * "3.1" (a section) and "(2020)" (a citation opening a line) out of it.
 */
const LIST_MARKER = /^(?:[•▪◦‣·∙*]|\(?\d{1,3}[.)]|\[\d{1,3}\]|\(\p{L}\))\s/u;
/**
 * A dash opening a line is a list item only where the line above it FINISHED something —
 * the lead-in's colon, the previous item's semicolon or full stop. Anywhere else it is a
 * parenthesis, and the line break happened to fall in front of it: "many sources / – via
 * responses to a request for information – were consulted", which is one sentence and
 * must not be cut into three.
 */
const DASH_ITEM = /^[–—-]\s/;
/** What the line above a dashed item ends with: the lead-in, or the item before it. */
const ITEM_BEFORE = /[:;](["'”’)\]]|\s)*$/u;

// ---- small helpers --------------------------------------------------------------------

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = values.toSorted((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The median of repeated measurements without allocating a slot for every character. */
function weightedMedian<T>(rows: readonly T[], sizeOf: (row: T) => number, weightOf: (row: T) => number): number {
  const weights = new Map<number, number>();
  for (const row of rows) {
    const size = sizeOf(row), weight = weightOf(row);
    weights.set(size, (weights.get(size) ?? 0) + weight);
  }
  return medianOfWeights(weights);
}

function medianOfWeights(weights: Map<number, number>): number {
  let total = 0;
  for (const weight of weights.values()) total += weight;
  if (total === 0) return 0;
  const left = Math.floor((total - 1) / 2), right = Math.floor(total / 2);
  let sum = 0, lower = 0;
  for (const [size, weight] of [...weights].sort(([a], [b]) => a - b)) {
    sum += weight;
    if (sum - weight <= left) lower = size;
    if (sum > right) return (lower + size) / 2;
  }
  return lower;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const s = values.toSorted((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * p)))]!;
}

/** CJK and friends set text without word spaces — joining their lines must not add one. */
const CJK = /[⺀-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯]/;

/**
 * …and the same holds WITHIN a line. CJK is set solid and pdf.js cuts its runs wherever
 * the font or the positioning changes, so a small gap between two ideographs is kerning,
 * never a word space — a space in CJK is a whole ideograph wide. Only a gap that wide is
 * a deliberate separation (a table cell, a column of a form) and keeps its space.
 */
const CJK_SPACE_GAP = 1;

/** Sentence-final punctuation, including the CJK and quoted-close forms. */
export const SENTENCE_END = /[.!?。！？…](["'”’)\]]|\s)*$/u;

// ---- provenance -------------------------------------------------------------------------
// The reader shows the REAL pages and lays its marks over the document's own glyphs, so
// every piece of reconstructed text has to remember where it was set. The reconstruction
// itself is unchanged: the same lines, the same paragraphs, the same mended hyphens — the
// text is simply built alongside an ordered list of the stretches it came from, and every
// step that ADDS a character (a word space, a joining space) or DROPS one (a hyphen, a
// running head) leaves that visible as a gap in the coverage rather than as a guess.

/** Text under construction together with where every stretch of it was set. */
interface Traced {
  text: string;
  runs: SourceRun[];
}

/** Which item of its page a run came from — built once per document by reflowPdf. */
type ItemIndex = ReadonlyMap<PdfTextItem, number>;

function traced(): Traced {
  return { text: "", runs: [] };
}

/**
 * Add one run, merged into the one before it where the two are neighbours on the page as
 * well as in the text. pdf.js cuts a line into a run per font change and per positioning
 * operator, so without this a paragraph would carry one entry per glyph group; with it, a
 * line set in one face is one entry.
 */
function pushRun(runs: SourceRun[], r: SourceRun): void {
  if (r.length <= 0 || r.item < 0) return;
  const last = runs[runs.length - 1];
  if (
    last &&
    last.page === r.page &&
    last.item === r.item &&
    last.at + last.length === r.at &&
    last.from + last.length === r.from
  ) {
    last.length += r.length;
    return;
  }
  runs.push(r);
}

/** Append a stretch of one item's own string — `from`/`length` index into `str`. */
function addFrom(
  t: Traced,
  page: number,
  item: number,
  str: string,
  from: number,
  length: number,
): void {
  if (length <= 0) return;
  pushRun(t.runs, { page, item, at: t.text.length, length, from });
  t.text += str.slice(from, from + length);
}

/** Append the whole of one item's string. */
function addItem(t: Traced, page: number, item: number, str: string): void {
  addFrom(t, page, item, str, 0, str.length);
}

/** Append text the reflow itself put there: the space between two runs or two lines. */
function addPlain(t: Traced, str: string): void {
  t.text += str;
}

/** Append `b` to `a`, moving b's runs to their new place in a's text. `b` is left alone. */
function addTraced(a: Traced, b: Traced): void {
  const base = a.text.length;
  for (const r of b.runs) pushRun(a.runs, { ...r, at: r.at + base });
  a.text += b.text;
}

/** Drop the final character — the hyphen a line break left behind. */
function dropLastChar(t: Traced): void {
  t.text = t.text.slice(0, -1);
  const last = t.runs[t.runs.length - 1];
  if (!last || last.at + last.length <= t.text.length) return;
  last.length -= 1;
  if (last.length === 0) t.runs.pop();
}

/**
 * The `.replace(/\s+/g, " ").trim()` the reflow applies to a line and to a block, with the
 * provenance kept in step: a collapsed whitespace run keeps the home of the FIRST of its
 * characters, exactly as lib/dom/locate.ts maps a collapsed run in the DOM, so the two
 * ways of reaching a character agree. Returns `t` itself where there was nothing to do,
 * which is nearly every block — its lines were collapsed already.
 */
function collapse(t: Traced): Traced {
  const text = t.text.replace(/\s+/g, " ").trim();
  if (text === t.text) return t;
  // Which character of the original each character of the collapsed text comes from.
  const home: number[] = [];
  let gap = -1;
  for (let i = 0; i < t.text.length; i++) {
    if (/\s/.test(t.text[i]!)) {
      if (home.length > 0 && gap < 0) gap = i;
      continue;
    }
    if (gap >= 0) {
      home.push(gap);
      gap = -1;
    }
    home.push(i);
  }
  const page = new Int32Array(t.text.length).fill(-1);
  const item = new Int32Array(t.text.length);
  const off = new Int32Array(t.text.length);
  for (const r of t.runs) {
    for (let k = 0; k < r.length; k++) {
      page[r.at + k] = r.page;
      item[r.at + k] = r.item;
      off[r.at + k] = r.from + k;
    }
  }
  const out = traced();
  out.text = text;
  for (let i = 0; i < home.length; i++) {
    const h = home[i]!;
    if (page[h]! < 0) continue;
    pushRun(out.runs, { page: page[h]!, item: item[h]!, at: i, length: 1, from: off[h]! });
  }
  return out;
}

// ---- citation marks -----------------------------------------------------------------------

const BRACKETS = /\[[^[\]]*\]/gu;
const NUMBERS = /^\d{1,4}[a-z]?(?:\s?[–-]\s?\d{1,4}[a-z]?)?$/u;
/** A reference of a mark: a number, a range, or an alphabetic key ("Kir08", "ABC+20", "KS17b"). */
const REFERENCE = /^(?:\d{1,4}[a-z]?(?:\s?[–-]\s?\d{1,4}[a-z]?)?|\p{Lu}[\p{L}+]{0,6}\d{2}[a-z]?)$/u;
const MARK_YEAR = /(?<![\p{L}\p{N}])(?:1[5-9]|20)\d\d[a-z]?(?![\p{L}\p{N}])/u;
/** Words a part of a mark has at most: a locator ("Theorem 3.9") or a note ("e.g."), not a phrase. */
const MARK_PART_WORDS = 3;
/** What stands between two marks of one run. */
const RUN = /^\s?[,;–-]\s?$/u;

function isBracketMark(inner: string): boolean {
  const parts = inner.split(/[,;]/u).map((part) => part.trim());
  if (parts.every((part) => NUMBERS.test(part))) return true;
  if (MARK_YEAR.test(inner)) return false;
  return parts.some((part) => REFERENCE.test(part)) && parts.every((part) => part.split(/\s+/u).length <= MARK_PART_WORDS);
}

/**
 * Where a text's citation marks in brackets are, as stretches [from, to) to leave out:
 * numbers, "[12]", "[3, 5–7]", "[10,11]"; a reference with a locator or a note,
 * "[16, Section 4]", "[e.g., 17, 18]"; an alphabetic key, "[And58]", "[Kir08, Theorem 3.9;
 * GK12]"; and a run of them as IEEE's style sets it, "[19], [20]" or "[5]–[7]". The web
 * walker skips one as a mark rather than prose (isCitationMarker, lib/dom/walker.ts), and
 * arXiv's HTML marks every one, a run as one, so the PDF reader leaves it out too, with the
 * space in front of it, and with the space after it where punctuation follows (skipGap):
 * "the bases [4]." and "the bases [4] ." read "the bases.", and "programs [19], [20],
 * rewards" "programs, rewards", as the same paper's HTML reads. A bracket that names a year
 * is an author-year citation, words of the sentence, and one with no reference in it
 * ("[sic]") is the writer's own.
 */
export function bracketCitations(text: string): [number, number][] {
  const cuts: [number, number][] = [];
  for (const m of text.matchAll(BRACKETS)) {
    if (!isBracketMark(m[0].slice(1, -1))) continue;
    const start = m.index, end = start + m[0].length;
    const last = cuts.at(-1);
    if (last && RUN.test(text.slice(last[1], start))) last[1] = end;
    else cuts.push([text[start - 1] === " " ? start - 1 : start, end]);
  }
  for (const cut of cuts) cut[1] = skipGap(text, cut[1])?.[1] ?? cut[1];
  return cuts;
}

/** `t` without its bracketed citation marks, its runs kept in step. A mark that opens the
 *  block is the label of an entry of a reference list, which the reflow reads as it is. */
function withoutCitations(t: Traced): Traced {
  const cuts = bracketCitations(t.text).filter(([from]) => from > 0);
  if (cuts.length === 0) return t;
  const out = traced();
  const keep = (from: number, to: number): void => {
    const base = out.text.length - from;
    for (const r of t.runs) {
      const a = Math.max(r.at, from), b = Math.min(r.at + r.length, to);
      if (a < b) pushRun(out.runs, { page: r.page, item: r.item, at: base + a, length: b - a, from: r.from + a - r.at });
    }
    out.text += t.text.slice(from, to);
  };
  let at = 0;
  for (const [from, to] of cuts) {
    keep(at, from);
    at = to;
  }
  keep(at, t.text.length);
  return out;
}

// ---- lines ----------------------------------------------------------------------------

/** One reconstructed line of text. `items` survive because columns are split per run. */
interface Line {
  page: number;
  /** Baseline of the line's dominant run, from the top of the page. */
  y: number;
  x0: number;
  x1: number;
  /** The dominant run's glyph height — a superscript never decides a line's size. */
  size: number;
  font: string;
  text: string;
  /** Where every stretch of `text` was set — offsets into `text`. */
  runs: SourceRun[];
  /** 0 = the only or the left column, 1 = the right column, -1 = spans the gutter. */
  col: number;
  items: PdfTextItem[];
  /** The line is set beside a drop cap, so its left edge says nothing about paragraphs. */
  wrapped?: boolean;
  tableRow?: boolean;
}

/** Runs worth reading: something other than whitespace, and set the normal way round. */
function readableItems(page: PdfPageText): PdfTextItem[] {
  return page.items.filter((it) => !it.rotated && it.str.trim() !== "");
}

/**
 * The runs of these pages that number their lines (lib/pdf/lineNumbers.ts): a bare number
 * with nothing else of its line on one side of it, in a column of such numbers counting on.
 */
function lineNumberRuns(pages: PdfPageText[]): Set<PdfTextItem> {
  const marks: (NumberMark & { it: PdfTextItem })[] = [];
  const content: PageContent[] = [];
  for (const page of pages) {
    const items = readableItems(page).filter((it) => it.height > 0).sort((a, b) => a.y - b.y);
    items.forEach((it, i) => {
      const s = it.str.trim();
      const entry: PageContent = { page: page.page, x1: it.x, x2: it.x + it.width, y: it.y, weight: s.replace(/\s/g, "").length };
      content.push(entry);
      if (!BARE_NUMBER.test(s)) return;
      const mid = it.x + it.width / 2;
      let first = true, last = true;
      const look = (o: PdfTextItem): void => {
        if (Math.abs(o.y - it.y) > Math.max(o.height, it.height) * BASELINE_TOL) return;
        if (o.x + o.width / 2 < mid) first = false;
        else last = false;
      };
      for (let j = i - 1; j >= 0 && it.y - items[j]!.y <= it.height * 3; j--) look(items[j]!);
      for (let j = i + 1; j < items.length && items[j]!.y - it.y <= it.height * 3; j++) look(items[j]!);
      const mark = { page: page.page, x1: it.x, x2: it.x + it.width, y: it.y, h: it.height, value: Number(s), first, last, it };
      entry.mark = mark;
      marks.push(mark);
    });
  }
  return new Set([...lineNumberMarks(marks, content)].map((m) => m.it));
}

/**
 * Build one line from the runs that share its baseline. The DOMINANT run — the widest
 * one — supplies the baseline, the size and the font, so a superscript marker or a
 * footnote number cannot make a body line look small or start it half a line high.
 */
function makeLine(page: number, items: PdfTextItem[], index: ItemIndex): Line {
  const sorted = items.toSorted((a, b) => a.x - b.x);
  let dominant = sorted[0]!;
  for (const it of sorted) if (it.width > dominant.width) dominant = it;

  const t = traced();
  let prevRight = Number.NEGATIVE_INFINITY;
  // Read the boundary from the preceding run. Looking at the growing line after
  // every append can make the engine flatten and copy the whole string each time.
  let previousEnd = "";
  for (const it of sorted) {
    const gap = it.x - prevRight;
    const size = Math.max(it.height, dominant.height);
    const solid = CJK.test(previousEnd) && CJK.test(it.str.slice(0, 1));
    const needsSpace =
      previousEnd !== "" &&
      gap > size * (solid ? CJK_SPACE_GAP : SPACE_GAP) &&
      !/\s/.test(previousEnd) &&
      !/^\s/.test(it.str);
    if (needsSpace) addPlain(t, " ");
    addItem(t, page, index.get(it) ?? -1, it.str);
    previousEnd = it.str.slice(-1);
    prevRight = it.x + it.width;
  }
  const line = collapse(t);

  return {
    page,
    y: dominant.y,
    x0: least(sorted, (i) => i.x),
    x1: most(sorted, (i) => i.x + i.width),
    size: dominant.height,
    font: dominant.fontName ?? "",
    text: line.text,
    runs: line.runs,
    col: 0,
    items: sorted,
  };
}

/**
 * Group a page's runs into lines by baseline. The tolerance is relative to the taller
 * of the two runs, which is what makes sub- and superscripts join the line they belong
 * to instead of opening one of their own. It is measured from the baseline of the line's
 * TALLEST run — its body text — not from its first: runs arrive top down, so on a line
 * with a superscript and a subscript ("w" with (i) above and 1 below) the superscript
 * comes first, and the subscript lies further below it than any line holds.
 */
function groupIntoLines(page: PdfPageText, index: ItemIndex): Line[] {
  const readable = readableItems(page).sort((a, b) => a.y - b.y || a.x - b.x);
  const bodySize = characterSize(readable);
  const caps = readable.filter((it) => isDropCap(it, bodySize));
  const items = caps.length === 0 ? readable : readable.filter((it) => !caps.includes(it));
  const rows: PdfTextItem[][] = [];
  let current: PdfTextItem[] = [];
  let base = 0;
  let size = 0;
  for (const it of items) {
    if (current.length === 0) {
      current = [it];
      base = it.y;
      size = it.height;
      continue;
    }
    if (it.y - base <= Math.max(size, it.height) * BASELINE_TOL) {
      current.push(it);
      if (it.height > size) {
        size = it.height;
        base = it.y;
      }
    } else {
      rows.push(current);
      current = [it];
      base = it.y;
      size = it.height;
    }
  }
  if (current.length > 0) rows.push(current);
  const lines = rows.map((r) => makeLine(page.page, r, index)).filter((l) => l.text !== "");
  for (const cap of caps) {
    if (attachDropCap(cap, lines, bodySize, index)) continue;
    // A letter that is merely large — a one-letter label, a display initial with a single
    // line beside it — goes back on the line it shares a baseline with, judged by THAT
    // line's size rather than its own, which is the whole of what went wrong before.
    const home = lines.findIndex((l) => Math.abs(l.y - cap.y) <= l.size * BASELINE_TOL);
    if (home < 0) {
      lines.push(makeLine(page.page, [cap], index));
      continue;
    }
    const line = lines[home]!;
    lines[home] = { ...makeLine(page.page, [...line.items, cap], index), wrapped: line.wrapped };
  }
  return caps.length === 0 ? lines : lines.sort((a, b) => a.y - b.y || a.x0 - b.x0);
}

/** The size most of a page's CHARACTERS are set in — its body size, before any lines. */
function characterSize(items: PdfTextItem[]): number {
  return weightedMedian(items, (it) => it.height, (it) => Math.max(1, Math.round(it.str.trim().length / 4)));
}

/**
 * A drop cap: the oversized initial a chapter opens with, sunk two or three lines into
 * the paragraph. Its baseline is a line or two BELOW the line it belongs to, so left
 * where it is it drags every line it was printed beside into one row — its own size sets
 * the tolerance — and the paragraph comes back with its first letter somewhere in the
 * middle of it, the lines beside it out of order and a word space missing.
 */
function isDropCap(it: PdfTextItem, bodySize: number): boolean {
  return bodySize > 0 && it.height >= bodySize * DROP_CAP_SIZE && /^\p{L}$/u.test(it.str.trim());
}

/**
 * Put a drop cap back on the line it opens: the one cut to the same TOP as the cap and
 * beginning just to its right. The lines under that one, beside the cap, are marked as
 * wrapped — their left edge is the cap's doing and says nothing about paragraphs.
 */
function attachDropCap(
  cap: PdfTextItem,
  lines: Line[],
  bodySize: number,
  index: ItemIndex,
): boolean {
  const top = cap.y - cap.height;
  const right = cap.x + cap.width;
  const beside = lines.filter(
    (l) => l.x0 >= right && l.x0 <= right + bodySize * DROP_CAP_GAP && l.y > top && l.y <= cap.y,
  );
  if (beside.length < DROP_CAP_LINES) return false;
  const first = beside.reduce((a, b) => (a.y <= b.y ? a : b));
  if (Math.abs(first.y - first.size - top) > bodySize * DROP_CAP_ALIGN) return false;
  const letter = cap.str.trim();
  const opened = traced();
  addFrom(opened, first.page, index.get(cap) ?? -1, cap.str, cap.str.indexOf(letter), letter.length);
  addTraced(opened, { text: first.text, runs: first.runs });
  first.text = opened.text;
  first.runs = opened.runs;
  first.x0 = Math.min(first.x0, cap.x);
  first.items = [cap, ...first.items];
  for (const line of beside) if (line !== first) line.wrapped = true;
  return true;
}

// ---- columns --------------------------------------------------------------------------

/** A candidate gutter: where it runs, and the share of the page's height it divides. */
interface Band {
  /** The middle of the best-divided part of the band — where the columns are cut. */
  at: number;
  width: number;
  divides: number;
}

/**
 * Where do this page's gutters run, if it has any?
 *
 * The test is made on RUNS, not on lines: two columns printed level with each other
 * share a baseline, so at this point nearly every line of a two-column page already
 * spans the full width and asking which lines cross a candidate split would answer
 * "all of them" on exactly the pages that have a gutter. A run is different — it is a
 * piece of one column — so a gutter is a vertical band no run covers.
 *
 * The page is cut into horizontal bands and scanned across into narrow cells. A cell
 * DIVIDES a band when no run covers it there and runs stand on both sides of it within
 * that band; a gutter is a run of neighbouring cells, wider than the type, that divide
 * most of the bands holding text. Asking it band by band rather than page-wide is what
 * tells a gutter from everything that looks like one: a table's column gaps divide only
 * the bands the table occupies, a ragged list's indent has text on one side only, and a
 * wide word space in justified text would have to fall in the same place in every line
 * of half the page. A spanning title costs the gutter only the bands it covers.
 *
 * Three columns are as ordinary as two — newspapers, posters, reference sections — so
 * the bands that divide best are taken in turn until the columns they would leave stop
 * carrying a real share of the page's runs, rather than one gutter being sought in the
 * middle of the page.
 */
function findGutters(lines: Line[], pageWidth: number, pageHeight: number): Gutters {
  if (lines.length < MIN_LINES_FOR_COLUMNS) return NO_GUTTERS;
  const items = lines.flatMap((l) => l.items);
  const left = least(lines, (l) => l.x0);
  const right = most(lines, (l) => l.x1);
  const span = right - left;
  if (span < pageWidth * 0.4) return NO_GUTTERS;
  const size = median(lines.map((l) => l.size));
  const minWidth = Math.max(pageWidth * GUTTER_MIN_WIDTH, size * GUTTER_MIN_EMS);

  const cell = span / GUTTER_CELLS;
  const { divides, withText } = bandsOf(items, left, cell);
  if (withText === 0) return NO_GUTTERS;

  const bands: Band[] = [];
  let open = -1;
  for (let c = 0; c <= GUTTER_CELLS; c++) {
    const share = c < GUTTER_CELLS ? divides[c]! / withText : 0;
    if (share >= GUTTER_BAND_SHARE) {
      if (open < 0) open = c;
      continue;
    }
    if (open >= 0) {
      if (whiteOf(open, c, cell) >= minWidth) bands.push(bandOf(divides, open, c, left, cell, withText));
      open = -1;
    }
  }

  // The bands that divide best first, each kept only while every column it would leave
  // behind still carries its share of the runs.
  bands.sort((a, b) => b.divides - a.divides || b.width - a.width);
  const chosen: number[] = [];
  for (const band of bands) {
    if (chosen.length >= MAX_COLUMNS - 1) break;
    const next = [...chosen, band.at].sort((a, b) => a - b);
    if (columnsHold(items, next)) chosen.splice(0, chosen.length, ...next);
  }
  if (chosen.length > 0) return { at: chosen, from: -Infinity, to: Infinity };
  // A running head, a page number and a journal's footer sit in the margins, set across the
  // gutter: a stretch of columns is sought in the text between them (findMarginLines drops
  // them later), where one band of them would cut it short.
  const inBody = items.filter((it) => it.y > pageHeight * MARGIN_TOP && it.y < pageHeight * MARGIN_BOTTOM);
  return stretchGutters(lines, items, bandsOf(inBody.length >= MIN_LINES_FOR_COLUMNS ? inBody : items, left, cell), { left, cell, minWidth });
}

/** The page cut into GUTTER_BANDS bands down the height these runs cover. */
interface Banding {
  top: number;
  depth: number;
  /** Per cell, how many bands it divides: no run covers it there, and runs stand on both
   *  sides of it within the band. */
  divides: Int32Array;
  /** Per band, the cells that divide it; null for a band with no text in it at all. */
  dividing: (Uint8Array | null)[];
  withText: number;
}

function bandsOf(items: PdfTextItem[], left: number, cell: number): Banding {
  const top = least(items, (it) => it.y);
  const depth = (most(items, (it) => it.y) - top) / GUTTER_BANDS || 1;
  // Which cells each band's runs cover, accumulated as differences so one pass over the
  // runs is enough however finely the page is scanned.
  const covers = Array.from({ length: GUTTER_BANDS }, () => new Float64Array(GUTTER_CELLS + 1));
  for (const it of items) {
    const band = Math.min(GUTTER_BANDS - 1, Math.max(0, Math.floor((it.y - top) / depth)));
    const from = Math.min(GUTTER_CELLS - 1, Math.max(0, Math.floor((it.x - left) / cell)));
    const to = Math.min(GUTTER_CELLS - 1, Math.ceil((it.x + it.width - left) / cell) - 1);
    if (to < from) continue;
    covers[band]![from]! += 1;
    covers[band]![to + 1]! -= 1;
  }
  const divides = new Int32Array(GUTTER_CELLS);
  const dividing: (Uint8Array | null)[] = [];
  let withText = 0;
  for (const band of covers) {
    const covered = new Uint8Array(GUTTER_CELLS);
    let first = -1;
    let last = -1;
    let covering = 0;
    for (let c = 0; c < GUTTER_CELLS; c++) {
      covering += band[c]!;
      if (covering > 0) {
        covered[c] = 1;
        if (first < 0) first = c;
        last = c;
      }
    }
    if (first < 0) {
      dividing.push(null);
      continue;
    }
    withText++;
    const here = new Uint8Array(GUTTER_CELLS);
    for (let c = first + 1; c < last; c++) {
      if (covered[c]) continue;
      divides[c]! += 1;
      here[c] = 1;
    }
    dividing.push(here);
  }
  return { top, depth, divides, dividing, withText };
}

/** How wide the white of cells [from, to) can be: a cell a run reaches into only part way
 *  counts as covered, so the white may run up to a cell further on either side. */
function whiteOf(from: number, to: number, cell: number): number {
  return (to - from + 2) * cell;
}

/** Where a page's gutters run, and the stretch of the page between two baselines that they
 *  divide: all of it, or where they were found in one stretch only (stretchGutters). */
interface Gutters {
  at: number[];
  from: number;
  to: number;
}

const NO_GUTTERS: Gutters = { at: [], from: -Infinity, to: Infinity };

/** The consecutive bands with text a stretch's gutter must divide, a quarter of the page,
 *  and the lines each of the stretch's columns must hold: a table's few rows do not. */
const STRETCH_BANDS = 3;
const STRETCH_LINES = 8;

/**
 * Gutters that divide one stretch of the page and not the rest: the columns under a first
 * page's title and abstract, which fill most of it, or above a figure and its caption set
 * across the page. Such a gutter is clear, with text on both sides, in STRETCH_BANDS bands
 * with text in a row. The stretch runs from the last line above those bands to the first
 * line below them that are set across the cut, and only there are lines put in columns: the
 * rest of the page is read as the full-width text it is, so that the cut does not part a
 * table's cells or a short line from its paragraph where there are no columns. Each column
 * must carry its share of the stretch's text, as columnsHold asks of a page's.
 */
function stretchGutters(
  lines: Line[],
  items: PdfTextItem[],
  { top, depth, dividing }: Banding,
  g: { left: number; cell: number; minWidth: number },
): Gutters {
  // Per cell, the longest run of bands with text it divides, and the bands it runs over.
  const length = new Int32Array(GUTTER_CELLS), first = new Int32Array(GUTTER_CELLS), last = new Int32Array(GUTTER_CELLS);
  for (let c = 0; c < GUTTER_CELLS; c++) {
    let len = 0, from = -1;
    dividing.forEach((d, b) => {
      if (!d) return;
      if (!d[c]) { len = 0; return; }
      if (len === 0) from = b;
      len++;
      if (len > length[c]!) { length[c] = len; first[c] = from; last[c] = b; }
    });
  }
  const candidates: { at: number; length: number; first: number; last: number; width: number }[] = [];
  let open = -1;
  for (let c = 0; c <= GUTTER_CELLS; c++) {
    if (c < GUTTER_CELLS && length[c]! >= STRETCH_BANDS) {
      if (open < 0) open = c;
      continue;
    }
    if (open >= 0 && whiteOf(open, c, g.cell) >= g.minWidth) {
      const band = bandOf(length, open, c, g.left, g.cell, 1);
      const k = Math.min(c - 1, Math.max(open, Math.floor((band.at - g.left) / g.cell)));
      candidates.push({ at: band.at, length: length[k]!, first: first[k]!, last: last[k]!, width: band.width });
    }
    open = -1;
  }
  if (candidates.length === 0) return NO_GUTTERS;
  candidates.sort((a, b) => b.length - a.length || b.width - a.width);
  const best = candidates[0]!;
  const runTop = top + best.first * depth;
  const runBottom = top + (best.last + 1) * depth;
  let from = -Infinity, to = Infinity;
  for (const l of lines) {
    if (!l.items.some((it) => columnOf(it, [best.at]) < 0)) continue;
    if (l.y < runTop) from = Math.max(from, l.y);
    else if (l.y >= runBottom) to = Math.min(to, l.y);
  }
  const within = items.filter((it) => it.y > from && it.y < to);
  const chosen: number[] = [];
  for (const c of candidates) {
    if (chosen.length >= MAX_COLUMNS - 1) break;
    if (c.first > best.last || c.last < best.first) continue;
    const next = [...chosen, c.at].sort((a, b) => a - b);
    if (columnsHold(within, next) && linesHold(within, next)) chosen.splice(0, chosen.length, ...next);
  }
  return chosen.length > 0 ? { at: chosen, from, to } : NO_GUTTERS;
}

/** Every column the gutters would leave holds STRETCH_LINES lines at least. */
function linesHold(items: PdfTextItem[], gutters: number[]): boolean {
  const lines = Array.from({ length: gutters.length + 1 }, () => new Set<number>());
  for (const it of items) {
    const col = columnOf(it, gutters);
    if (col >= 0) lines[col]!.add(Math.round(it.y / Math.max(1, it.height * BASELINE_TOL)));
  }
  return lines.every((l) => l.size >= STRETCH_LINES);
}

/**
 * Where inside a band of white the columns are actually cut. Not its middle: a justified
 * column's lines end at slightly different places, so the left half of the band is white
 * only in the bands whose lines ran short, and a cut there falls inside the longest
 * lines' last word. The cut goes through the part of the band that divides the MOST of
 * the page — the white every line leaves — which is the gutter proper.
 */
function bandOf(
  divides: Int32Array,
  from: number,
  to: number,
  left: number,
  cell: number,
  withText: number,
): Band {
  let best = 0;
  for (let c = from; c < to; c++) best = Math.max(best, divides[c]!);
  let start = from;
  let run = 0;
  let longest = 0;
  for (let c = from; c <= to; c++) {
    if (c < to && divides[c] === best) {
      run += 1;
      continue;
    }
    if (run > longest) {
      longest = run;
      start = c - run;
    }
    run = 0;
  }
  return {
    at: left + (start + longest / 2) * cell,
    width: (to - from) * cell,
    divides: best / withText,
  };
}

/**
 * Would these gutters leave every column with a real share of the page's text? Measured
 * in characters, not runs: how a PDF cuts text into runs depends on what is in it — a
 * column of formulas comes out as a run per symbol, a column of plain prose as a run per
 * line — so on a page of each, counting runs made the prose look too little to be a
 * column, and both were read line by line across the page (arXiv 2004.04906, page 2).
 */
function columnsHold(items: PdfTextItem[], gutters: number[]): boolean {
  const chars = new Array<number>(gutters.length + 1).fill(0);
  let total = 0;
  for (const it of items) {
    const n = it.str.replace(/\s/g, "").length;
    total += n;
    const col = columnOf(it, gutters);
    if (col >= 0) chars[col]! += n;
  }
  const floor = (total * COLUMN_EVEN_SHARE) / chars.length;
  return chars.every((n) => n >= floor);
}

/** Which column a run sits in, or -1 when it spans a gutter and belongs to none. */
function columnOf(it: Pick<PdfTextItem, "x" | "width" | "height">, gutters: number[]): number {
  const tol = it.height * STRADDLE_TOL;
  const x1 = it.x + it.width;
  let col = 0;
  for (const g of gutters) {
    if (it.x < g - tol && x1 > g + tol) return -1;
    if ((it.x + x1) / 2 >= g) col++;
  }
  return col;
}

/** Read through each cell, including its wrapped lines, before advancing to the
 *  next cell. Source offsets continue to refer to the original page. */
function tableLine(page: PdfPageText, cells: PdfTextItem[][], index: ItemIndex): Line | undefined {
  const content = traced(), members: PdfTextItem[] = [];
  let first: Line | undefined;
  for (const items of cells) {
    if (!items.length) continue;
    const only = items[0]!;
    if (items.length === 1 && (only.rotated || !only.str.trim())) continue;
    const lines = items.length === 1 ? [makeLine(page.page, items, index)] : groupIntoLines({ ...page, items }, index);
    for (const line of lines) {
      if (!first || line.y < first.y) first = line;
      if (content.text) addPlain(content, " ");
      addTraced(content, line);
      append(members, line.items);
    }
  }
  if (first) return { ...first, ...content, items: members, tableRow: true, col: -1,
    x0: least(members, (it) => it.x), x1: most(members, (it) => it.x + it.width) };
}

function taggedLines(page: PdfPageText, index: ItemIndex): { rows: Line[]; taken: Set<PdfTextItem> } {
  const rows: Line[] = [], taken = new Set<PdfTextItem>();
  for (const row of page.taggedRows ?? []) {
    const cells = row.map((cell) => cell.map((i) => page.items[i]).filter((it): it is PdfTextItem => !!it && !taken.has(it)));
    const line = tableLine(page, cells, index);
    if (!line) continue;
    rows.push(line);
    for (const item of line.items) taken.add(item);
  }
  return { rows, taken };
}

/** Collect only runs inside each row box. A physical baseline can also carry
 *  prose from the neighbouring column, or cells from a second table. */
function assembleTableRows(page: PdfPageText, lines: Line[], boxes: TableRowBox[], index: ItemIndex): Line[] {
  const taken = new Set<PdfTextItem>(), rows: Line[] = [];
  let first = 0;
  for (const box of boxes) {
    while (first < lines.length && lines[first]!.y <= box.top) first++;
    const left = box.edges[0]!, right = box.edges.at(-1)!;
    const cells: PdfTextItem[][] = box.edges.slice(1).map(() => []);
    let crossesBorder = false;
    for (let i = first; i < lines.length && lines[i]!.y <= box.bottom; i++) {
      for (const it of lines[i]!.items) {
        if (taken.has(it) || it.x + it.width <= left || it.x >= right) continue;
        if (it.x < left - 1 || it.x + it.width > right + 1) { crossesBorder = true; break; }
        const mid = it.x + it.width / 2;
        let cell = 0;
        while (cell + 1 < cells.length && mid >= box.edges[cell + 1]!) cell++;
        cells[cell]!.push(it);
      }
      if (crossesBorder) break;
    }
    if (crossesBorder) continue;
    const row = tableLine(page, cells, index);
    if (!row) continue;
    rows.push({ ...row, x0: left, x1: right });
    for (const it of row.items) taken.add(it);
  }
  if (!rows.length) return lines;
  for (const line of lines) {
    if (!line.items.some((it) => taken.has(it))) { rows.push(line); continue; }
    const rest = line.items.filter((it) => !taken.has(it));
    if (rest.length) rows.push(makeLine(line.page, rest, index));
  }
  return rows.sort((a, b) => a.y - b.y || a.x0 - b.x0);
}

interface Cell { left: number; right: number; text: string }

/** A run of right-hand measurements is often centred under its headings.
 *  Dashes stand in for missing values and row labels may span several rows. */
function markMeasurementRows(lines: Line[]): void {
  const numeric = /^[+(−–-]?(?:\d+(?:[.,]\d+)*|\.\d+)(?:[%)]|±\d+(?:\.\d+)?)?$/u;
  let columns: number[] = [], start = 0, rows = 0;
  const finish = (end: number) => {
    if (rows >= 3) {
      for (let i = start; i < end; i++) lines[i]!.tableRow = true;
      const header = lines[start - 1], first = lines[start]!;
      if (header && first.y - header.y <= 2.5 * first.size && header.text.length <= 160 &&
          columns.every((x) => header.items.some((it) => it.str.trim() && it.str.trim().split(/\s+/).length <= 3 &&
            Math.abs(it.x + it.width / 2 - x) < first.size))) header.tableRow = true;
    }
    rows = 0; columns = [];
  };
  for (const [i, line] of lines.entries()) {
    const fields: PdfTextItem[] = [];
    if (!line.tableRow && line.items.length >= 3 && line.text.length <= 180 && /\d/.test(line.text)) {
      for (let j = line.items.length - 1; j >= 0; j--) {
        const it = line.items[j]!, value = it.str.trim();
        if (!value) continue;
        if (!(numeric.test(value) || /^[-–—]$/.test(value))) break;
        if (fields.length && fields.at(-1)!.x - it.x - it.width < 0.55 * line.size) break;
        fields.push(it);
      }
    }
    if (fields.length < 3 || !fields.some((it) => numeric.test(it.str.trim()))) { finish(i); continue; }
    const centers = fields.map((it) => it.x + it.width / 2);
    if (rows && (centers.length !== columns.length || line.y - lines[i - 1]!.y > 3 * line.size ||
        centers.some((x, j) => Math.abs(x - columns[j]!) > line.size * 0.8))) finish(i);
    if (!rows) { start = i; columns = centers; }
    rows++;
  }
  finish(lines.length);
}

/** For an all-text grid, the PDF's own order provides evidence independent of
 *  geometry. Short names read across repeated categories (or under a distinct
 *  header) describe records. Independent lists commonly paint down each column. */
function textTable(rows: Cell[][], lines: Line[], start: number): boolean {
  if (rows.length < 4 || rows[0]!.length < 2) return false;
  const body = rows.slice(1);
  if (!rows.every((row) => row.every(({text}) => text.length <= 48 &&
      /^[\p{L}\p{M}][\p{L}\p{M} ’',-]*$/u.test(text.trim()) && text.trim().split(/\s+/).length <= 3))) return false;

  let item = -1;
  for (let i = start; i < start + rows.length; i++) {
    for (const run of lines[i]!.runs) {
      if (run.item < item) return false;
      item = run.item;
    }
  }
  if (new Set(body.map((row) => row[0]!.text.trim())).size < 3) return false;
  const header = lines[start]!.font;
  if (header && body.every((_, i) => lines[start + i + 1]!.font && lines[start + i + 1]!.font !== header)) return true;
  if (rows[0]!.length < 3) return false;
  return rows[0]!.slice(1).some((_, j) => {
    const count = new Set(body.map((row) => row[j + 1]!.text.trim())).size;
    return count >= 2 && count <= body.length - 2;
  });
}

/** Infer an unruled table only when successive rows have aligned, short fields and
 *  repeated data values. Aligned prose columns alone do not supply that evidence. */
function markUnruledTables(lines: Line[]): void {
  let start = 0, values = 0;
  const rows: Cell[][] = [];
  const finish = (end: number) => {
    if (!rows.length) return;
    if (rows.length >= 3 && (values >= Math.ceil(rows.length * 0.6) || textTable(rows, lines, start))) {
      for (let i = start; i < end; i++) lines[i]!.tableRow = true;
    }
    rows.length = 0;
    values = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.tableRow || line.text.length > 160 || !line.items.some((it, j, row) => j > 0 && it.x - (row[j - 1]!.x + row[j - 1]!.width) > 2 * line.size)) { finish(i); continue; }
    const cells: Cell[] = [];
    for (const item of line.items) {
      const last = cells.at(-1);
      if (!last || item.x - last.right > 2 * line.size) {
        cells.push({ left: item.x, right: item.x + item.width, text: item.str });
      } else {
        if (item.x - last.right > line.size * SPACE_GAP) last.text += " ";
        last.text += item.str;
        last.right = Math.max(last.right, item.x + item.width);
      }
    }
    if (cells.length < 2 || cells.some((c) => c.text.trim().split(/\s+/).length > 6 || /[!?。！？]$/.test(c.text.trim()))) {
      finish(i); continue;
    }
    const anchors = rows[0];
    if (anchors && (cells.length !== anchors.length || line.y - lines[i - 1]!.y > 4 * line.size ||
        cells.some((c, j) => Math.min(Math.abs(c.left - anchors[j]!.left), Math.abs(c.right - anchors[j]!.right)) > line.size * 0.75))) {
      finish(i);
    }
    if (!rows.length) start = i;
    rows.push(cells);
    // In a two-column layout a quantitative value supplies the distinction from a
    // pair of columns of short prose. In a wider grid, short identifiers also recur.
    const data = cells.slice(1).filter((c) => {
      const value = c.text.trim();
      return cells.length === 2 ? /^[+−–(\d$€£-][\d\s.,%+±−–():/$€£-]*$/u.test(value)
        : value.length <= 32 && value.split(/\s+/).length <= 3 && /\d/u.test(value);
    });
    if (data.length && (cells.length > 2 || /\p{L}/u.test(cells[0]!.text))) values++;
  }
  finish(lines.length);
}

/**
 * Tag each line with its column. Columns are rarely printed exactly level with each other,
 * so the page-wide grouping made "lines" out of one column's line and the other's a few
 * points lower, anchored on whichever came first — and a subscript a point or two under
 * its own column's text could lie further below that anchor than a line holds, and come
 * out as a line of its own ("s s+1 e" under a formula, splitting its paragraph in three).
 * So each column's runs are grouped into lines again, on their own. A line with a run that
 * actually straddles a gutter is the real thing — a title, a spanning header — and stays
 * whole, in its place.
 */
function splitColumns(page: PdfPageText, lines: Line[], { at: gutters, from, to }: Gutters, index: ItemIndex): Line[] {
  const out: Line[] = [];
  const columns = new Map<number, PdfTextItem[]>();
  for (const line of lines) {
    // Outside the stretch the gutters divide, the page has no columns (stretchGutters).
    if (line.y <= from || line.y >= to) {
      out.push({ ...line, col: -1 });
      continue;
    }
    if (line.tableRow) {
      out.push({ ...line, col: columnOf({ x: line.x0, width: line.x1 - line.x0, height: line.size }, gutters) });
      continue;
    }
    if (line.items.some((it) => columnOf(it, gutters) < 0)) {
      out.push({ ...line, col: -1 });
      continue;
    }
    for (const it of line.items) {
      const col = columnOf(it, gutters);
      const items = columns.get(col);
      if (items) items.push(it);
      else columns.set(col, [it]);
    }
  }
  for (const [col, items] of columns) {
    for (const line of groupIntoLines({ ...page, items }, index)) out.push({ ...line, col });
  }
  return out.sort((a, b) => a.y - b.y || a.col - b.col);
}

/** A table can occupy one side of an otherwise single-column page. Shared
 *  baselines locate the adjacent prose even when the table is too short to
 *  establish a page-wide gutter. Read the whole paragraph on its own side. */
function orderBesideTables(lines: Line[]): Line[] {
  let consumed = 0;
  const out: Line[] = [];
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i]!;
    if (!row.tableRow) continue;
    const beside = [lines[i - 1], lines[i + 1]].find((l) => l && !l.tableRow &&
      Math.abs(l.y - row.y) <= Math.max(l.size, row.size) &&
      (l.x1 + row.size < row.x0 || row.x1 + row.size < l.x0));
    if (!beside) continue;
    const tableLeft = row.x1 < beside.x0;
    const gutter = tableLeft ? (row.x1 + beside.x0) / 2 : (beside.x1 + row.x0) / 2;
    const fits = (l: Line) => Boolean(l.tableRow) === tableLeft ? l.x1 <= gutter : l.x0 >= gutter;
    const near = (a: Line, b: Line) => b.y - a.y <= 3 * Math.max(a.size, b.size);
    let start = i, end = i + 1;
    while (start > consumed && fits(lines[start - 1]!) && near(lines[start - 1]!, lines[start]!)) start--;
    while (end < lines.length && fits(lines[end]!) && near(lines[end - 1]!, lines[end]!)) end++;
    for (let j = consumed; j < start; j++) out.push(lines[j]!);
    for (const left of [true, false]) {
      for (let j = start; j < end; j++) if ((lines[j]!.x1 <= gutter) === left) out.push(lines[j]!);
    }
    consumed = end;
    i = end - 1;
  }
  if (!consumed) return lines;
  for (let j = consumed; j < lines.length; j++) out.push(lines[j]!);
  return out;
}

/**
 * Reading order for a page in columns: a full-width line closes whatever every column
 * has collected and is read in place, so a paper's title and abstract come before its
 * columns and a spanning figure separates the columns above it from the ones below.
 */
function orderColumns(lines: Line[], columns: number): Line[] {
  const out: Line[] = [];
  let held: Line[][] = Array.from({ length: columns }, () => []);
  const flush = (): void => {
    for (const column of held) append(out, column);
    held = Array.from({ length: columns }, () => []);
  };
  for (const line of lines) {
    if (line.col < 0 || line.col >= columns) {
      flush();
      out.push({ ...line, col: -1 });
    } else held[line.col]!.push(line);
  }
  flush();
  return out;
}

// ---- front matter -----------------------------------------------------------------------

/** An e-mail address or a URL: not something a paragraph of prose has in it. An "@" with
 *  something on either side, not a run of non-spaces around one: tried at each character of a
 *  long run with no "@" in it, that search took time as the square of the run's length. */
const CONTACT = /\S@\S|https?:\/\/|www\./;
/** The front matter never reaches past this share of the first page. */
const FRONT_MATTER_MAX_Y = 0.5;
/** …nor past this many lines, however centred the page under them goes on being. */
const FRONT_MATTER_MAX_LINES = 24;
/**
 * Two lines starting within this much of the font size of each other are flush. Tight,
 * because prose really is set to the same left edge to the point: what it has to survive
 * is the odd centred author line landing by chance under the one above it.
 */
const FLUSH_TOL = 0.15;
/** …and this many lines in a row have to be flush before the prose is believed. */
const FLUSH_RUN = 3;
/**
 * A paragraph's first line is indented by a few ems at most. A centred line sits far
 * further in than that, which is how the line that opens the abstract is told from the
 * centred label above it.
 */
const FIRST_LINE_INDENT_MAX = 4;
/** A label closing the front matter ("Abstract", "Summary") is at most this many words. */
const FRONT_MATTER_LABEL_WORDS = 3;

/**
 * The block between the first page's title and the document's first prose: the authors,
 * their affiliations and e-mail addresses, the word "Abstract". It is short, unpunctuated
 * and set in the wrong size to be body text, which is exactly why the heading rule takes
 * it and why a paragraph rule welds it to the abstract underneath.
 *
 * It starts at the title, which is the largest line in the top half of the first page —
 * anything above the title (a licence note, a journal's stamp) is the publisher talking
 * and reads as ordinary text. Every line under it is set on its own measure — centred, or
 * ranged under one of several columns of authors — so no two lines of it in a row start
 * in the same place. Body text is the opposite: flush left, line after line, justified or
 * ragged, in every language and every script. That one difference is the whole rule, and
 * it needs no keyword. The block ends at the first pair of flush lines, at the first
 * numbered section heading, or half way down the page, whichever comes first.
 *
 * Naming it buys two things: it is a segment of its own, so the authors can never be
 * welded to the abstract, and its blocks are not headings — except the title, and a short
 * label closing the block, because neither of those is what goes wrong. Everything in it
 * is short enough that the 50-word floor leaves it unscored, which is right: an
 * author list is not prose and has no business carrying a verdict.
 */
function frontMatterOf(lines: Line[], pageHeight: number, bodySize: number): Set<Line> {
  const front = new Set<Line>();
  const limit = Math.min(lines.length, FRONT_MATTER_MAX_LINES);
  let title = -1;
  let largest = 0;
  for (let i = 0; i < limit; i++) {
    if (lines[i]!.y > pageHeight * FRONT_MATTER_MAX_Y) break;
    if (lines[i]!.size > largest) {
      largest = lines[i]!.size;
      title = i;
    }
  }
  if (title < 0 || largest < bodySize * HEADING_SIZE) return front;

  for (let i = title; i < limit; i++) {
    const line = lines[i]!;
    if (line.y > pageHeight * FRONT_MATTER_MAX_Y) break;
    if (i > title && SECTION_NUMBER.test(line.text)) break;
    if (isProse(lines, i)) break;
    front.add(line);
  }
  return front;
}

/**
 * Does the document's text start here? Three lines in a row set to the same left edge:
 * one coincidence of centring is common, three in a row is a paragraph. The line that
 * opens such a block from a first-line indent belongs to it, which is what keeps the
 * first line of an indented abstract out of the front matter and with its own paragraph.
 */
function isProse(lines: Line[], at: number): boolean {
  if (isFlushRun(lines, at)) return true;
  const line = lines[at];
  const first = lines[at + 1];
  if (line === undefined || first === undefined || !isFlushRun(lines, at + 1)) return false;
  const indent = line.x0 - first.x0;
  return indent > 0 && indent <= line.size * FIRST_LINE_INDENT_MAX;
}

/** Are the lines from here on set to the same left edge, line after line? */
function isFlushRun(lines: Line[], at: number): boolean {
  for (let i = at; i < at + FLUSH_RUN - 1; i++) {
    const line = lines[i];
    const next = lines[i + 1];
    if (line === undefined || next === undefined) return false;
    if (Math.abs(next.x0 - line.x0) > line.size * FLUSH_TOL) return false;
    // A column of e-mail addresses is a list of authors, not a paragraph.
    if (CONTACT.test(line.text) || CONTACT.test(next.text)) return false;
  }
  return true;
}

// ---- running headers, footers and page numbers ----------------------------------------

/** "Page 3 of 12", "— 3 —", "iv", "3." — a page number in any of its usual costumes. */
const PAGE_NUMBER = /^[\s\-–—|·•[\]()]*(?:page\s*)?(?:\d{1,5}|[ivxlcdm]{1,7})(?:\s*(?:of|\/)\s*\d{1,5})?[.\s\-–—|·•[\]()]*$/i;

/** Digits vary from page to page; everything else about a running header does not. */
function runningKey(line: Line): string {
  return line.text.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

/**
 * The lines to leave out: page numbers and running heads. A bare number in a margin
 * band goes on its own evidence; anything else has to prove itself by REPEATING at the
 * same height on most of the document's pages, which is the one thing a real first or
 * last paragraph never does.
 */
function findMarginLines(perPage: Line[][], pages: PdfPageText[]): Set<Line> {
  const drop = new Set<Line>();
  const candidates: { line: Line; band: "top" | "bottom"; rel: number }[] = [];

  perPage.forEach((lines, i) => {
    const height = pages[i]!.height || 1;
    for (const line of lines) {
      if (line.tableRow) continue;
      const rel = line.y / height;
      let band: "top" | "bottom" | null = rel <= MARGIN_TOP ? "top" : rel >= MARGIN_BOTTOM ? "bottom" : null;
      // Some footers put the baseline just inside the body (RFC 9110). A
      // separate page-number field lets the repeated-label check use the
      // height of the full line at the margin boundary.
      if (!band && line.y + line.size >= height * MARGIN_BOTTOM && line.items.length > 1 &&
          line.items.some((it) => PAGE_NUMBER.test(it.str.trim()))) band = "bottom";
      if (!band) continue;
      if (PAGE_NUMBER.test(line.text)) {
        drop.add(line);
        continue;
      }
      // A margin line that is a whole sentence is body text that happens to sit high
      // or low on the page — a running head is a label, not prose.
      if (line.text.split(/\s+/).length <= 14) candidates.push({ line, band, rel });
    }
  });

  const byKey = new Map<string, typeof candidates>();
  for (const c of candidates) {
    const key = `${c.band}|${runningKey(c.line)}`;
    const bucket = byKey.get(key);
    if (bucket) bucket.push(c);
    else byKey.set(key, [c]);
  }
  const evens = pages.filter((p) => p.page % 2 === 0).length;
  for (const bucket of byKey.values()) {
    const onPages = new Set(bucket.map((c) => c.line.page));
    if (onPages.size < RUNNING_MIN_PAGES) continue;
    const parities = new Set([...onPages].map((n) => n % 2));
    const against =
      parities.size === 1 && onPages.size >= RUNNING_MIN_PARITY_PAGES
        ? parities.has(0)
          ? evens
          : pages.length - evens
        : pages.length;
    if (onPages.size < against * RUNNING_MIN_SHARE) continue;
    // Same text at the same height: a header that moves is a heading, not furniture.
    const mid = median(bucket.map((c) => c.rel));
    for (const c of bucket) if (Math.abs(c.rel - mid) <= 0.02) drop.add(c.line);
  }
  return drop;
}

// ---- hyphenation ----------------------------------------------------------------------

/**
 * Prefixes English keeps hyphenated even when a line break lands right after them.
 * Deliberately short, and the test for an entry is strict: no common word may have a
 * syllable break immediately after it. "follow" fails that test ("follow-ing"), and so
 * does "long" ("long-est") and "in" ("in-formation") — which is exactly why "in-depth",
 * "follow-up" and "long-term" cannot be rescued by a list at all, and are left to the
 * document's own vocabulary below. Every entry here is a word we then fail to rejoin
 * when it really was a syllable break, so the list stays this short on purpose.
 */
const KEEP_HYPHEN = new Set([
  "self",
  "non",
  "semi",
  "quasi",
  "pseudo",
  "anti",
  "multi",
  "cross",
  "co",
  "ex",
  "well",
  "so",
]);

/** Hyphens that are NOT at a line end: the document telling us its own compounds. A match
 *  starts where a word does: tried at every letter of a word with no hyphen in it, the
 *  search ran to the word's end from each, and a run of fifty thousand letters (a sequence,
 *  an encoded blob, a PDF's own making) took time as the square of its length. */
const INLINE_COMPOUND = /(?<!\p{L})(\p{L}{2,})[-‐](\p{L}{2,})/gu;

/** Whole words, for the fused spellings a document that writes "nonlinear" attests. */
const WORD = /\p{L}{3,}/gu;

/**
 * A line that stops this much of its column's measure short of the right edge was not
 * broken by the typesetter: a hyphenation break happens because the rest of the word did
 * not fit, so it leaves the line all but full. Half the measure standing empty means the
 * line ended for some other reason — a heading, a table cell, a line of an address — and
 * the hyphen is the word's own. Half rather than less: a line set ragged right, with a
 * long word broken to keep the rag even, can legitimately end a good way short.
 */
const HYPHEN_MEASURE = 0.5;

export interface Spelling { stem: string; tail: string }

/** A printed hyphen the line layout allowed to be either literal or discretionary. */
export interface PrintedBreak extends Spelling {
  glyph: string;
  page: number;
  item: number;
  offset: number;
  after: string;
  kept: boolean;
}

export function sourcePosition(page: number, item: number, offset: number): string {
  return `${page}/${item}/${offset}`;
}

export interface BatchSpellings {
  fused: Set<string>;
  hyphenated: Set<string>;
  breaks: PrintedBreak[];
}

/**
 * What the document says about its own compounds — the only dictionary available, and a
 * better one than any list we could ship, because it is this document's usage.
 */
export interface Vocabulary {
  breaks?: PrintedBreak[];
  /** Compounds written WITH a hyphen where no line break forced it: "third-party". */
  hyphenated: Set<string>;
  /** Their first elements: "third", for the compound met only in its broken form. */
  heads: Set<string>;
  /** Every word written as one: "nonlinear" attests the mend of "non-/linear". */
  fused: Set<string>;
  /** How those words begin, from their first five letters on: "exper" of "experiment". */
  starts: Set<string>;
}

/**
 * Letters after a line break that, where a word the document writes begins with the stem
 * and them, show the break to be inside such a word: "ex-/perienced" in a document that
 * writes "experiment". Three, so that "near-/equilibrium" is not taken for "nearest".
 */
const CONTINUED = 3;

/** The longest word the vocabulary keeps. Every beginning of a word is kept (`starts`), and
 *  a "word" of fifty thousand letters had fifty thousand beginnings, gigabytes of them. No
 *  dictionary's longest word is half this long; German's longest compounds are not over it. */
export const LONGEST_WORD = 64;

/** Collect the evidence once per document — it is read at every broken line. */
export function vocabularyOf(texts: string[]): Vocabulary {
  return finish(vocabularyInSlices(texts));
}

/** vocabularyOf a few texts at a time, for a book's thousands of paragraphs
 *  (lib/pdf/structured.ts). */
export function* vocabularyInSlices(texts: string[]): Generator<void, Vocabulary> {
  const vocab: Vocabulary = { hyphenated: new Set(), heads: new Set(), fused: new Set(), starts: new Set() };
  for (const [i, text] of texts.entries()) {
    const lower = text.toLowerCase();
    for (const m of lower.matchAll(INLINE_COMPOUND)) {
      vocab.hyphenated.add(`${m[1]}-${m[2]}`);
      vocab.heads.add(m[1]!);
    }
    for (const m of lower.matchAll(WORD)) if (m[0].length <= LONGEST_WORD) vocab.fused.add(m[0]);
    if (i % 32 === 31) yield;
  }
  let n = 0;
  for (const word of vocab.fused) {
    for (let k = 2 + CONTINUED; k <= word.length; k++) vocab.starts.add(word.slice(0, k));
    if (++n % 2048 === 0) yield;
  }
  return vocab;
}

/**
 * Was the hyphen at the end of a line put there by the typesetter (drop it) or is it
 * part of the word (keep it)? Nothing short of a dictionary can answer that for every
 * case, so the rule weighs only the evidence the document itself supplies, in this order:
 *
 *   (a) the document writes "in-depth" somewhere no line break forced it to  → keep;
 *       it writes "straightforward" as one word somewhere, or a word that goes
 *       three letters on past the break ("experiment" for "ex-/perienced")   → join.
 *       This is the strongest signal there is and it outranks everything below.
 *   (b) the stem carries a hyphen of its own ("state-of-the-/art")           → keep,
 *       and so does the continuation ("state-/of-the-art").
 *   (c) the continuation opens in upper case or with a digit ("Anglo-/Saxon",
 *       "COVID-/19"), or the stem is an acronym ("AI-/generated"), or the stem is a
 *       single letter ("e-/mail", "x-/ray")                                  → keep.
 *   (d) the stem is one of the modifiers above                               → keep.
 *   (e) lower case broken to lower case, with nothing said against it        → join,
 *       which is what a line break in running text nearly always is.
 *
 * The cost of (e) is visible and accepted: a compound the document never spells out and
 * no rule above catches — "in-/depth" in a document that writes it exactly once, broken
 * — comes back fused. Spending a kept hyphen on every unattested compound instead would
 * leave far more real words ("straightfor-ward") broken, which reads worse to a scorer.
 */
export function dehyphenates(stem: string, head: string, vocab: Vocabulary): boolean {
  const word = brokenSpelling(stem, head);
  return word !== null && fusesWord(word, vocab);
}

function brokenSpelling(stem: string, head: string): Spelling | null {
  // What stands before a word is not part of it: "(Ta-" and "causal/en-" end in "Ta-", "en-".
  stem = stem.replace(/^.*[^\p{L}\p{M}‐-]/u, "");
  if (!/^\p{Ll}/u.test(head) || !/^\p{L}{2,}$/u.test(stem) || stem === stem.toUpperCase()) return null;
  const next = /^\p{L}+(?:[-‐]\p{L}+)*/u.exec(head)?.[0] ?? "";
  if (/[-‐]/u.test(next)) return null;
  return {stem: stem.toLowerCase(), tail: next.toLowerCase()};
}

export function continuedPrefix({stem, tail}: Spelling): string | null {
  return tail.length >= CONTINUED ? stem + tail.slice(0, CONTINUED) : null;
}

export function fusesWord(word: Spelling, vocab: Vocabulary): boolean {
  const {stem, tail} = word;
  if (vocab.hyphenated.has(`${stem}-${tail}`)) return false;
  if (vocab.fused.has(stem + tail)) return true;
  const prefix = continuedPrefix(word);
  if (prefix && vocab.starts.has(prefix)) return true;
  return !vocab.heads.has(stem) && !KEEP_HYPHEN.has(stem);
}

/** How a line ended, for the two decisions that need more than the text itself. */
interface Break {
  /** The line stopped so far short of its measure that no break was forced on it. */
  short?: boolean;
}

/**
 * The text's last token: what follows its last space, "" where it ends in one. Found from the
 * end: a regex anchored at the end (`(\S+)$`) is still tried from every character of the text
 * before it, and a paragraph asked at each of its lines took time as the square of its length.
 */
export function lastToken(text: string): string {
  let i = text.length;
  while (i > 0 && !/\s/.test(text[i - 1]!)) i--;
  return text.slice(i);
}

/** Append `next` to a paragraph that already reads `t.text`, mending the break. */
function appendLine(t: Traced, next: Traced, vocab: Vocabulary, br: Break = {}): void {
  if (t.text === "") {
    addTraced(t, next);
    return;
  }
  // The whole token is captured, hyphens and all, so "state-of-the-" arrives at the
  // test below as "state-of-the" and is refused for carrying a hyphen of its own.
  const hyphen = /^(\S+)[-‐­]$/u.exec(lastToken(t.text));
  if (hyphen && !br.short) {
    const word = brokenSpelling(hyphen[1]!, next.text);
    if (word) {
      const fuse = fusesWord(word, vocab);
      if (vocab.breaks && word.stem.length <= LONGEST_WORD && word.tail.length <= LONGEST_WORD) {
        const a = t.runs.at(-1), b = next.runs[0], glyph = t.text.slice(-1);
        if (a && b && a.at + a.length === t.text.length && b.at === 0 && glyph !== "\u00ad") {
          vocab.breaks.push({...word, glyph, kept: !fuse, page: a.page, item: a.item,
            offset: a.from + a.length - 1, after: sourcePosition(b.page, b.item, b.from)});
        }
      }
      if (fuse) dropLastChar(t);
    }
  } else if (!hyphen && !(CJK.test(t.text.slice(-1)) && CJK.test(next.text.slice(0, 1)))) {
    // Neither a real hyphen (which swallowed no space) nor CJK (which is set solid):
    // the line break stood for a word space, and the space is ours.
    addPlain(t, " ");
  }
  addTraced(t, next);
}

// ---- blocks ---------------------------------------------------------------------------

/** A block still knowing which run of lines it came from, so joins can be judged. */
interface Draft {
  kind: "heading" | "paragraph" | "table";
  text: string;
  /** Where every stretch of `text` was set — offsets into `text`. */
  runs: SourceRun[];
  page: number;
  /** Identifies the page+column the block ENDS in — the unit a join crosses. */
  segment: string;
  /** …and the one it BEGINS in, which a join never moves: the two differ only for a
   *  paragraph that was sewn back together across a break. */
  start: string;
  size: number;
  font: string;
  /** The block's last line stopped short of the column's right edge. */
  endsShort: boolean;
  /** The block is part of the first page's front matter, and reads as none of the rest. */
  front: boolean;
  /** The block interrupts the text without continuing it: a footnote, a caption. */
  aside?: boolean;
}

/**
 * Footnotes and figure captions are set INTO the text and read outside it. A footnote
 * sits at the foot of its column in smaller type, a caption under the figure it names,
 * and either of them can fall between a paragraph and the rest of that paragraph in the
 * next column or on the next page — which, without this, stops the two halves from ever
 * being sewn back together. Marking them is enough: they stay where they are, and the
 * join is allowed to reach past them.
 */
function markAsides(drafts: Draft[], bodySize: number): void {
  for (const d of drafts) {
    if (d.front || !CAPTION_START.test(d.text)) continue;
    // A paragraph that opens "Figure 3 shows that…" and then argues for a page is prose
    // about a figure, not the figure's legend.
    if (d.size < bodySize || d.text.split(/\s+/).length <= CAPTION_MAX_WORDS) d.aside = true;
  }

  // Footnotes, one column at a time: the run of small-type blocks that ENDS a column
  // under type of the column's own size. Asking for the body-size block above them is
  // what tells the foot of a page from a whole column set small — a reference list, a
  // table's notes — which is nobody's paragraph and needs no reaching past.
  let start = 0;
  for (let i = 1; i <= drafts.length; i++) {
    if (i < drafts.length && drafts[i]!.segment === drafts[start]!.segment) continue;
    if (!drafts[start]!.front) {
      let j = i - 1;
      while (j > start && drafts[j]!.size <= bodySize * FOOTNOTE_SIZE) j--;
      if (drafts[j]!.size > bodySize * FOOTNOTE_SIZE) {
        for (let k = j + 1; k < i; k++) drafts[k]!.aside = true;
      }
    }
    start = i;
  }
}

/**
 * A maximal run of consecutive lines set in the same column of the same page — and the
 * front matter is a column of its own, so nothing of it can share a block with the text.
 */
function segments(lines: Line[], front: Set<Line>): Line[][] {
  const out: Line[][] = [];
  let current: Line[] = [];
  let key = "";
  for (const line of lines) {
    const k = `${line.page}:${line.col}:${front.has(line) ? "front" : ""}`;
    if ((k !== key || line.tableRow) && current.length > 0) {
      out.push(current);
      current = [];
    }
    key = k;
    if (line.tableRow) out.push([line]); else current.push(line);
  }
  if (current.length > 0) out.push(current);
  return out;
}

/**
 * Cut one column's lines into paragraphs. Four signals, any one of which is enough:
 * a vertical gap wider than the column's own line pitch, a first-line indent where the
 * line before was flush, a change of type size, and a last line that stopped short
 * followed by a line that starts like a new sentence. Together they cover both of the
 * paragraph conventions printed text uses — blank line, and indent — without needing
 * to know which one the document chose.
 */
function paragraphsOf(lines: Line[], vocab: Vocabulary, front: boolean): Draft[] {
  const first = lines[0]!;
  if (first.tableRow) {
    const id = `${first.page}:table:${first.y}`;
    return [{ kind: "table", text: first.text, runs: first.runs, page: first.page, start: id, segment: id,
      size: first.size, font: first.font, aside: true, endsShort: true, front: false }];
  }
  const pitches: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const d = lines[i]!.y - lines[i - 1]!.y;
    if (d > 0) pitches.push(d);
  }
  const pitch = median(pitches) || median(lines.map((l) => l.size)) * PITCH_OF_SIZE || 1;
  // The measure is that of the stretch a line is set in, between two vertical gaps, not of
  // the whole column: a one-column paper sets its abstract inset on both sides above a
  // full-width body, and measured against the body every abstract line "stops short".
  // A stretch too short to have a measure of its own keeps the column's.
  const stretch: Line[][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i === 0 || lines[i]!.y - lines[i - 1]!.y > pitch * PARA_GAP) stretch.push([]);
    stretch[stretch.length - 1]!.push(lines[i]!);
  }
  const edgesOf = (of: Line[]) => {
    const leftEdge = percentile(of.map((l) => l.x0), EDGE_PERCENTILE);
    const rightEdge = percentile(of.map((l) => l.x1), 1 - EDGE_PERCENTILE);
    return { leftEdge, rightEdge, measure: Math.max(rightEdge - leftEdge, 1) };
  };
  const column = edgesOf(lines);
  const edges = new Map<Line, ReturnType<typeof edgesOf>>();
  for (const s of stretch) {
    const e = setOnItsOwnMeasure(s) ? edgesOf(s) : column;
    for (const l of s) edges.set(l, e);
  }
  /** Which lines open a list item — decided once, because a dash asks about the line above. */
  const opens = lines.map((line, i) => {
    if (LIST_MARKER.test(line.text)) return true;
    if (!DASH_ITEM.test(line.text)) return false;
    const before = i > 0 ? lines[i - 1]!.text : "";
    return i === 0 || SENTENCE_END.test(before) || ITEM_BEFORE.test(before);
  });

  const out: Draft[] = [];
  let group: Line[] = [];
  const flush = (): void => {
    if (group.length === 0) return;
    let t = traced();
    let previous: Line | null = null;
    for (const l of group) {
      const { rightEdge, measure } = edges.get(previous ?? l) ?? column;
      const short = previous !== null && previous.x1 < rightEdge - measure * HYPHEN_MEASURE;
      appendLine(t, { text: l.text, runs: l.runs }, vocab, { short });
      previous = l;
    }
    t = collapse(t);
    if (t.text !== "") {
      const last = group[group.length - 1]!;
      let widest = group[0]!;
      for (const l of group) if (l.x1 - l.x0 > widest.x1 - widest.x0) widest = l;
      const segment = `${group[0]!.page}:${group[0]!.col}${front ? ":front" : ""}`;
      out.push({
        kind: "paragraph",
        text: t.text,
        runs: t.runs,
        page: group[0]!.page,
        segment,
        start: segment,
        size: median(group.map((l) => l.size)),
        font: widest.font,
        endsShort: last.x1 < (edges.get(last) ?? column).rightEdge - last.size * SHORT_LINE,
        front,
      });
    }
    group = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // A line that ends mid-word is never a paragraph's last line, whatever else the
    // geometry says — the hyphen is the typesetter telling us so.
    if (i > 0 && !/[-‐­]$/.test(lines[i - 1]!.text)) {
      const prev = lines[i - 1]!;
      const { leftEdge, rightEdge } = edges.get(prev) ?? column;
      const gap = line.y - prev.y;
      // A list item's second line is ranged under its text, past the marker, and that
      // hanging indent is not a new paragraph — it is the same item still being read.
      const hanging = opens[i - 1];
      const indented =
        !hanging &&
        !line.wrapped &&
        line.x0 > leftEdge + line.size * INDENT &&
        prev.x0 <= leftEdge + prev.size * INDENT;
      const item = opens[i];
      const resized =
        Math.abs(line.size - prev.size) > Math.max(line.size, prev.size) * SIZE_CHANGE;
      const shortBefore = prev.x1 < rightEdge - prev.size * SHORT_LINE;
      const startsFresh = /^[\p{Lu}\p{Lt}\d"“'‘([]/u.test(line.text);
      // In the front matter every line is its own item — a name, an address, a label —
      // unless it is flush with the line above it and so a continuation of it.
      const moved = front && Math.abs(line.x0 - prev.x0) > line.size * FLUSH_TOL;
      if (
        gap > pitch * PARA_GAP ||
        indented ||
        item ||
        resized ||
        moved ||
        (shortBefore && startsFresh)
      ) {
        flush();
      }
    }
    group.push(line);
  }
  flush();
  return out;
}

/**
 * Is this stretch of lines prose set to a measure of its own — an inset abstract, a block
 * quote — rather than a table or a figure's labels? Enough lines to have a measure, most
 * of them starting and ending together, and no line holding a gap between two of its runs
 * wider than an em, which is what a table's cells always leave and prose never does.
 */
function setOnItsOwnMeasure(s: Line[]): boolean {
  if (s.length < FLUSH_RUN) return false;
  const left = percentile(s.map((l) => l.x0), EDGE_PERCENTILE);
  const right = percentile(s.map((l) => l.x1), 1 - EDGE_PERCENTILE);
  let flush = 0;
  for (const l of s) {
    for (let k = 1; k < l.items.length; k++) {
      if (l.items[k]!.x - (l.items[k - 1]!.x + l.items[k - 1]!.width) > l.size) return false;
    }
    if (Math.abs(l.x0 - left) <= l.size * FLUSH_TOL && l.x1 >= right - l.size * SHORT_LINE) flush++;
  }
  return flush * 2 > s.length;
}

/**
 * Sew a paragraph back together across a column or page break. A paragraph that really
 * continues never ends in sentence punctuation and never resumes in upper case, and a
 * broken word at the boundary is mended exactly as one inside a paragraph is.
 */
function joinAcrossSegments(drafts: Draft[], vocab: Vocabulary): Draft[] {
  const out: Draft[] = [];
  /** The last block of the running text, and the asides emitted since it. */
  let open: Draft | null = null;
  let held = 0;
  for (const d of drafts) {
    // The nearest block has the first claim: a caption or a footnote that runs out of its
    // own column is continued by what follows it in the next one, and only a block that
    // is NOT its continuation reaches back past it to the paragraph the page interrupted.
    const last = out[out.length - 1] ?? null;
    const reaching = held <= ASIDE_MAX && continuesInto(open, d) ? open : null;
    const prev = continuesInto(last, d) ? last : reaching;
    if (prev) {
      const joined: Traced = { text: prev.text, runs: prev.runs };
      appendLine(joined, { text: d.text, runs: d.runs }, vocab);
      prev.text = joined.text;
      prev.runs = joined.runs;
      prev.endsShort = d.endsShort;
      prev.segment = d.segment;
      if (!prev.aside) held = 0;
      continue;
    }
    const copy = { ...d };
    out.push(copy);
    if (copy.aside) held++;
    else {
      open = copy;
      held = 0;
    }
  }
  return out;
}

/**
 * Is `d` the rest of `prev`? A paragraph that really continues never ends in sentence
 * punctuation, never stopped short of its measure, never resumes in upper case — and is
 * set in the same type, which is what tells the second half of a caption from the second
 * half of the paragraph the caption interrupted when both are on offer.
 */
function continuesInto(prev: Draft | null, d: Draft): prev is Draft {
  return (
    prev !== null &&
    prev.kind === "paragraph" &&
    d.kind === "paragraph" &&
    !prev.front &&
    !d.front &&
    prev.segment !== d.segment &&
    !prev.endsShort &&
    !SENTENCE_END.test(prev.text) &&
    Math.abs(prev.size - d.size) <= Math.max(prev.size, d.size) * SIZE_CHANGE &&
    // Lower case is what a continuation looks like in a cased script. CJK has no case, so
    // an ideograph opening the block is the most its script can say, and the tests above
    // — a full last line and no sentence end — carry the decision there.
    (/^\p{Ll}/u.test(d.text) || CJK.test(d.text.slice(0, 1)))
  );
}

/**
 * Headings are the one structural distinction worth drawing: the walker never scores a
 * heading and treats it as a topic boundary, so getting them right keeps two unrelated
 * sections out of the same verdict. Three kinds of evidence, all requiring a short
 * block: type larger than the document's body, a face the document barely uses
 * elsewhere, and a printed section number at the front.
 */
function classifyHeadings(drafts: Draft[], bodySize: number, displayFonts: Set<string>): void {
  for (const d of drafts) {
    if (d.front || d.kind === "table") continue;
    if (d.text.split(/\s+/).length > HEADING_MAX_WORDS) continue;
    const display = displayFonts.has(d.font) || SECTION_NUMBER.test(d.text);
    if (d.size >= bodySize * HEADING_SIZE || (display && !SENTENCE_END.test(d.text))) {
      d.kind = "heading";
    }
  }
  classifyFrontMatter(drafts.filter((d) => d.front), bodySize);
}

/**
 * The front matter keeps two headings and no more: the title, which is the largest thing
 * on the page and the one heading a reader would agree with, and a short label closing
 * the block ("Abstract", "Summary"), which announces the text under it. The authors, the
 * affiliations and the addresses between them are blocks of their own — not headings,
 * because a heading is a topic boundary to the walker, and not prose, because nothing
 * joins them to the paragraph below.
 */
function classifyFrontMatter(front: Draft[], bodySize: number): void {
  if (front.length === 0) return;
  const largest = most(front, (d) => d.size);
  front.forEach((d, i) => {
    const words = d.text.split(/\s+/).length;
    const title = d.size === largest && d.size >= bodySize * HEADING_SIZE;
    const label =
      i === front.length - 1 && words <= FRONT_MATTER_LABEL_WORDS && !CONTACT.test(d.text);
    d.kind = (title && words <= HEADING_MAX_WORDS) || label ? "heading" : "paragraph";
  });
}

/** Protocol specifications print formal grammar among the prose. Keep its
 *  definitions and their continuations together when deciding what to omit.
 *  A single assignment, an inline quotation or a list of prose stays readable. */
function omitGrammar(lines: Line[]): Line[] {
  if (!lines.some((line) => line.text.includes("="))) return lines;
  const definition = /^[A-Za-z][A-Za-z0-9-]*\s*=(?:\/|\s|$)/;
  const terminal = /%[isbxd](?:["0-9])|\b(?:\d*DIGIT|ALPHA|SP|HTAB|OCTET|CRLF)\b/;
  const omitted = new Set<Line>();
  let start = 0, rules = 0, hasTerminal = false;
  const finish = (end: number) => {
    if (rules >= 2 && hasTerminal) for (let i = start; i < end; i++) omitted.add(lines[i]!);
    rules = 0;
    hasTerminal = false;
  };
  for (const [i, line] of lines.entries()) {
    const prev = lines[i - 1];
    if (prev && (line.font !== prev.font || line.col !== prev.col || line.y - prev.y > 6 * line.size)) finish(i);
    const text = line.text.trim();
    if (!line.tableRow && definition.test(text)) {
      if (!rules) start = i;
      rules++;
    } else if (!rules || !/^[;/]/.test(text) || line.tableRow) { finish(i); continue; }
    hasTerminal ||= terminal.test(text);
  }
  finish(lines.length);
  return omitted.size ? lines.filter((line) => !omitted.has(line)) : lines;
}

// ---- the entry point ------------------------------------------------------------------

/** Type sizes and faces of pages already measured, including the frontier page
 *  that will be laid out again with its successor. Maps travel with worker batches. */
export interface ReflowTypography {
  through: number;
  sizes: Map<number, number>;
  fonts: Map<string, number>;
}

export function copyTypography(from?: ReflowTypography): ReflowTypography {
  return {through: from?.through ?? 0, sizes: new Map(from?.sizes), fonts: new Map(from?.fonts)};
}

/**
 * Rebuild a document's paragraphs from its pages' text runs. The pages may be some of the
 * document only — the pages drawn, where the reader goes without Zotero's structure, or what
 * a reading surface shows — and running-head detection then works from what it has.
 */
export function reflowPdf(pages: PdfPageText[], compoundHeads: readonly string[] = [], typography = copyTypography(), spellings?: BatchSpellings): ReflowBlock[] {
  if (pages.length === 0) return [];

  // Every run of glyphs is known by its place in its page's `items`, which is the place
  // of its span in the text layer — the one thing that lets a reconstructed paragraph be
  // found again on the page it was printed on.
  const index = new Map<PdfTextItem, number>();
  for (const p of pages) p.items.forEach((it, i) => index.set(it, i));

  // A review copy's line numbers are no one's words, and left in they stand in front of
  // every line, where the paragraphs' indents and sentence starts are read.
  const numbers = lineNumberRuns(pages);
  const perPage = pages.map((whole) => {
    const tagged = whole.taggedRows?.length ? taggedLines(whole, index) : null;
    const ordinary = tagged ? { ...whole, items: whole.items.filter((it) => !tagged.taken.has(it)) } : whole;
    const readLines = (p: PdfPageText): Line[] => {
      const physical = groupIntoLines(p, index);
      const lines = p.tables?.length ? assembleTableRows(p, physical, p.tables, index) : physical;
      markMeasurementRows(lines);
      markUnruledTables(lines);
      return tagged ? lines.concat(tagged.rows).sort((a, b) => a.y - b.y || a.x0 - b.x0) : lines;
    };
    let p = ordinary, lines = readLines(p);
    // Sequential measurements in the outside column of a table can look exactly
    // like manuscript line numbers. Keep those cells when stripping the margin.
    if (numbers.size && lines.some((l) => !l.tableRow && l.items.some((it) => numbers.has(it)))) {
      const cells = new Set(lines.filter((l) => l.tableRow).flatMap((l) => l.items));
      p = { ...ordinary, items: ordinary.items.filter((it) => !numbers.has(it) || cells.has(it)) };
      lines = readLines(p);
    }
    const gutters = findGutters(lines.filter((l) => !l.tableRow), p.width, p.height);
    return gutters.at.length === 0
      ? orderBesideTables(lines)
      : orderColumns(splitColumns(p, lines, gutters, index), gutters.at.length + 1);
  });

  const drop = findMarginLines(perPage, pages);
  const lines = perPage.flatMap((onPage) => omitGrammar(onPage.filter((l) => !drop.has(l))));
  if (lines.length === 0) return [];

  // The body size is the size most CHARACTERS are set in, not the size most lines are:
  // a page of footnotes must not redefine what "normal" means for the document.
  for (const l of lines) {
    if (l.page <= typography.through) continue;
    const weight = Math.max(1, Math.round(l.text.length / 8));
    typography.sizes.set(l.size, (typography.sizes.get(l.size) ?? 0) + weight);
    typography.fonts.set(l.font, (typography.fonts.get(l.font) ?? 0) + l.text.length);
  }
  typography.through = Math.max(typography.through, pages.at(-1)!.page);
  const bodySize = medianOfWeights(typography.sizes);

  // A face carrying almost none of the document's text is a display face — the bold
  // used for section titles, the small caps of a running head that escaped the margin
  // rule. It is the only way to tell a bold heading from body text at the same size.
  let totalChars = 0;
  for (const chars of typography.fonts.values()) totalChars += chars;
  const displayFonts = new Set<string>();
  for (const [font, chars] of typography.fonts) {
    if (font !== "" && chars < totalChars * DISPLAY_FONT_SHARE) displayFonts.add(font);
  }

  // Heading classification comes BEFORE the cross-segment join, so a section title at
  // the top of a column can never be swallowed by the paragraph that ended above it.
  const vocab = vocabularyOf(lines.map((l) => l.text));
  if (spellings) {
    vocab.breaks = spellings.breaks;
    for (const word of vocab.fused) spellings.fused.add(word);
    for (const word of vocab.hyphenated) spellings.hyphenated.add(word);
  }
  for (const head of compoundHeads) vocab.heads.add(head);
  // Only the document's own first page has a title block. The reader reflows each run of
  // rendered pages on its own, and a run that starts deeper in opens on an ordinary page.
  const front = pages[0]!.page === 1
    ? frontMatterOf(perPage[0]!.filter((l) => !drop.has(l)), pages[0]!.height, bodySize)
    : new Set<Line>();
  const drafts = segments(lines, front).flatMap((s) => paragraphsOf(s, vocab, front.has(s[0]!)));
  classifyHeadings(drafts, bodySize, displayFonts);
  markAsides(drafts, bodySize);

  // What a block's NEIGHBOURS are is decided here, where the geometry still is: a block
  // that opens a column, a page or the front matter has nothing running into it, and a
  // caption, a footnote or a line of the front matter is beside the text rather than in
  // it. lib/pdf/units.ts reads nothing else of the layout.
  const joined = joinAcrossSegments(drafts, vocab);
  return joined.flatMap((d, i) => {
    const { text, runs } = d.kind === "table" ? d : withoutCitations(d);
    return text === "" ? [] : [{
      kind: d.kind,
      text,
      page: d.page,
      runs,
      apart: d.aside === true || d.front,
      columnBreak: i === 0 || joined[i - 1]!.segment !== d.start,
    }];
  });
}
