// lib/dom/text.ts — the scoring Unit (v2) + text utilities.
//
// v2 replaces the single-run Unit with a SEGMENT: one or more visual paragraphs
// ("parts") scored together. A part is a run of consecutive text nodes inside one
// block container. Most units have exactly one part; short neighbouring paragraphs
// of ONE voice (list items, BR-separated lines of a post, the short paragraphs of
// one article or one comment) are merged into multi-part units so text below the
// per-paragraph evidence floor still gets covered instead of being silently skipped,
// and a post that fits one model window is one unit whole (lib/dom/walker.ts).
import { closest } from "./element";
import { foldLookalikes } from "./lookalikes";

/** One visual paragraph inside a unit: an inline run of text nodes + its block. */
export interface UnitPart {
  /** Ordered consecutive text nodes of the run. */
  nodes: Text[];
  /** Nearest block-laid-out ancestor of the run — render/measure anchor. */
  container: Element;
  /** The run came from preserved-whitespace text (a mailing-list message, a plain-text
   *  document). Only there is a leading `>` a quote marker rather than prose, so only
   *  there do the text and the offset map leave one out (leftOutOf). */
  preserved?: boolean;
  /** The walk left something out right before these nodes (indices into `nodes`): a formula,
   *  a citation mark, an image. The space that leaves before punctuation is closed up
   *  (skipGap). */
  skips?: number[];
}

/** A scoreable segment (≥1 visual paragraph). */
export interface Unit {
  /** Stable per-scan id (e.g. "u_3f"); rendering keys off this, NOT array index. */
  id: string;
  /** The visual paragraphs scored together, in document order. */
  parts: UnitPart[];
  /** Joined text of all parts ("\n\n" between parts), trimmed per part. */
  text: string;
  /** Word count of `text` (Intl.Segmenter — CJK counts correctly). */
  wordCount: number;
  /** Formulas (MathML / MathJax / KaTeX / Wikipedia math) skipped inside the unit —
   *  disclosed in the card, because the model scored prose with holes in it. */
  formulas: number;
  /** Where the unit comes in its source's order. The walker's is the order units were
   *  FOUND in — document order within one walk, after every earlier walk's units wherever
   *  they are — so where its units stand on the page is asked of the page instead
   *  (inPageOrder in lib/dom/walker.ts). */
  order: number;
  /** First part's container — IntersectionObserver anchor. */
  topElement: Element;
  /** Last part's container — badge anchor. */
  container: Element;
  /** Claim flag: a result has rendered for this unit. */
  isScored: boolean;
  /**
   * The unit's text is the DOCUMENT's, not the page's, and cannot be read back off the
   * nodes. The PDF reader is where this happens (lib/pdf/units.ts): a paragraph there has
   * had its hyphens mended, its running heads dropped and its two halves sewn across a
   * page break, so concatenating the spans it covers gives something else entirely. Two
   * things follow. The orchestrator must not recompute the text to ask whether it changed
   * — it would never match, and every dirty pass would retire the unit. And the PARTS are
   * pieces of a page rather than the paragraphs of one voice, so a unit of three parts is
   * still ONE paragraph unless the unit says otherwise (`paragraphs`).
   */
  textFixed?: true;
  /**
   * How many of the document's PARAGRAPHS this unit reads, where the parts do not say so.
   * A PDF's parts are the pieces a page break or a column cut one paragraph into, so a
   * unit built there states this outright: 1 for a paragraph however many pages it crosses,
   * N for N short paragraphs read together (lib/pdf/units.ts). Left out by the walker,
   * whose parts ARE the paragraphs.
   */
  paragraphs?: number;
  /**
   * The page of a paged document the unit's chip stands on (1-based): set by the PDF reader,
   * whose viewer draws a few pages at a time and lets the rest go. The verdicts of a page let
   * go are kept by the orchestrator, so its report covers the document read so far.
   */
  page?: number;
  /** The original glyph bounds on each drawn PDF page. The reading log uses these
   *  in memory to recognize a passage when reflow revises a line-break spelling. */
  pdfRanges?: readonly string[];
}

/**
 * How many paragraphs a unit reads — what the chip counts when it says "×3" and what the
 * card names. One per part, unless the unit stated it itself.
 */
export function unitParagraphs(unit: Unit): number {
  return unit.paragraphs ?? (unit.textFixed ? 1 : unit.parts.length);
}

// ---- thresholds -------------------------------------------------------------------

/**
 * The open EditLens model was trained and evaluated only on texts of at least 75 words, and
 * scores shorter ones less reliably. A text under this still gets a verdict when it clears
 * MIN_WORDS, and every place that shows one says it is short (coverageNote).
 */
export const MODEL_MIN_WORDS = 75;

/** The minimum length, in words: the evidence floor a unit is emitted at, which decides which
 *  paragraphs are read at all and how far short ones of one voice are grouped before they are
 *  (lib/plan/group.ts). Pangram's commercial product reads from 50 words, under the open
 *  model's training minimum, and verdicts under that say so (MODEL_MIN_WORDS). It is fixed,
 *  not a setting (the user's decision of 2026-10-05): every reader, and every participant of a
 *  study, reads under the same rule, and short paragraphs are always grouped. */
export const MIN_WORDS = 50;

/** A verdict on this few words is outside what the model was trained on. */
export function isShortText(words: number): boolean {
  return words < MODEL_MIN_WORDS;
}

/**
 * Prose by LENGTH: a short run that does not end like a sentence (a bullet item
 * without a full stop) still takes part in merging once it carries this many
 * words. Under it, an unpunctuated run in a block of its own is a LABEL — a
 * username, a timestamp, "Reply · Share", a pseudo-heading — and never prose.
 */
export const MIN_MERGE_WORDS = 8;

/** Prose by FORM: a run that ends like a sentence needs only this many words
 *  ("I agree completely."). Shorter ones ("Yes.", "Me too!") are asides — skipped. */
export const MIN_SENTENCE_WORDS = 3;

/**
 * A further LINE of the text block a group is already reading (BR- or blank-line-
 * separated lines of one post) joins without any punctuation from this many words:
 * "I quit my job", "Here is what happened next". Shorter unpunctuated lines are
 * skipped — that is where a name, a handle or "2h ago" sits when a site puts it in
 * the same block as the message.
 */
export const MIN_LINE_WORDS = 4;

/**
 * The most text one unit holds: some 32 000 words. This is a guard against a single node
 * that is not writing at all — a log, a data dump, a minified page in one <div> — and
 * NOT a limit on how much of a paragraph gets read: everything up to here is read, window
 * by window (lib/capture/windows.ts keeps MAX_READ_CHARS at or above this). It stood at
 * 20 000 with an eight-window reading cap on top, and a 4 220-word answer Gemini wrote as
 * ONE paragraph was judged on its first half only; the model is fast enough on the
 * machines this runs on that cost is no reason to stop early.
 */
export const MAX_UNIT_TEXT_CHARS = 200_000;

/** A unit's text from its paragraphs, "\n\n" between them, cut at MAX_UNIT_TEXT_CHARS, and
 *  its words: `words()`, what the caller counted of the paragraphs already, unless the cut
 *  took some, when only the words of the text kept count. The model never reads the rest,
 *  and the statistics count the words scored. */
export function unitTextOf(paragraphs: readonly string[], words: () => number): { text: string; wordCount: number } {
  const whole = paragraphs.join("\n\n");
  if (whole.length <= MAX_UNIT_TEXT_CHARS) return { text: whole, wordCount: words() };
  const text = whole.slice(0, MAX_UNIT_TEXT_CHARS);
  return { text, wordCount: countWords(text) };
}


// ---- extraction / normalization ---------------------------------------------------

/** The source text of one part = join of its text nodes' content. */
export function extractPartText(nodes: Text[]): string {
  let s = "";
  for (const n of nodes) s += n.textContent ?? "";
  return s;
}

/**
 * Characters that shape how a page is SET and are no part of what was written: soft
 * hyphens (hyphenation hints), the zero-width space and non-joiner, the byte-order mark,
 * the word joiner and the invisible math operators, bidi marks and controls. The same
 * sentence on two sites must reach the model alike — soft-hyphenated news text was scored
 * differently per site. The zero-width JOINER stays, as do the variation selectors: they
 * hold an emoji sequence together ("👨‍👩‍👧" is one family, not three people), and the
 * engine spells out each sequence by its name.
 */
const INVISIBLES_RE =
  // SHY | ZWSP ZWNJ | LRM RLM | BOM | LRE..RLO+PDF | word joiner..invisible plus | LRI..PDI
  /[\u00AD\u200B\u200C\u200E\u200F\uFEFF\u202A-\u202E\u2060-\u2064\u2066-\u2069]/g;

/** Un-rendered inline LaTeX ($\tau^{2}$): only spans that contain a command — "$5 and $10" stays. */
const RAW_LATEX_RE = /\$[^$\n]*\\[A-Za-z]+[^$\n]*\$/g;

/** Bump when normalized text or verdict rules change so cached labels stay valid. */
export const SCORING_NORMALIZATION_VERSION = "10";

/** Closing punctuation that ends a word: not the ".5" of a number, not ":-)" in a sentence. */
const CLOSING_RE = /[.,;:!?)]+(?=\s|$)/y;

/**
 * The space a READER leaves where it left something out between a word and the punctuation
 * after it: a citation mark ("the bases [4]." read as "the bases ."), a formula ("for $x$,"
 * as "for ,"), an image. Nobody wrote that space and the model reads it: on 1,464 paragraphs
 * of arXiv papers read both from the PDF and from the HTML it lowered the HTML's score by
 * 0.04 on average, and by 0.10 where citations were. `at` is where the thing left out stood
 * in `text`; the answer is the whitespace around it, [from, to), when a word comes before
 * it and closing punctuation after it, else null. Both readers close it up — the walker
 * (unitPartText) and the PDF reader (lib/pdf/structured.ts, lib/pdf/reflow.ts) — and only
 * there: a space an author typed before a full stop is part of what they wrote, and one
 * human text in six of EditLens's has one.
 */
export function skipGap(text: string, at: number): [number, number] | null {
  let from = at;
  let to = at;
  while (from > 0 && /\s/.test(text[from - 1]!)) from--;
  while (to < text.length && /\s/.test(text[to]!)) to++;
  if (from === to || from === 0) return null;
  CLOSING_RE.lastIndex = to;
  return CLOSING_RE.test(text) ? [from, to] : null;
}

/**
 * The text the model reads, which is also what its verdicts are cached under.
 *
 * EditLens was trained on text as it was written, prepared only by the cleaning the
 * engine applies itself (anagramd/engine.py clean_text, the official pipeline's): emoji
 * spelled out, a chatbot's opening paragraph dropped, lower case, whitespace collapsed.
 * Typography is part of that text — curly quotes, dashes, "…", "--" and "™" are evidence
 * of who wrote it — so nothing here folds them. The em dash alone was measured (EditLens
 * val, test, Enron and Llama, 2026-10-03): folded to " - ", human texts that use it read as
 * Human far more often (69–76% → 90–97%), but some 40% of AI-edited texts use it against 5%
 * of human ones, and the ternary accuracy fell on three of the four sets (test .862 → .842). Only what reading a page leaves behind is
 * repaired: the invisibles above out, `\%` `\&` `\_` `\#` `\$` escapes to the character and
 * un-rendered LaTeX spans out (arXiv-like pages), a PDF's ligature glyphs (ﬁ, ﬄ) to their
 * letters, a letter and its combining accents to one character (NFC: a PDF gives "e" and a
 * combining acute where a page writes "é", and the tokenizer reads the two apart), runs of
 * spaces to one space, and a run of whitespace that breaks a line to one "\n" — the engine
 * can drop an opening paragraph only where it sees one end. A space before punctuation is
 * the author's and stays; the one a reader leaves where it skipped a formula or a citation
 * mark is closed up where it is made (skipGap). One thing a reader would not notice is
 * undone too, although EditLens's own pipeline does not: English words written with
 * Cyrillic or Greek look-alike letters get their Latin letters back (lib/dom/lookalikes.ts).
 *
 * A FIXED POINT: m(m(x)) === m(x), so the worker can apply it again to what a page sends
 * and key its cache on the same bytes. Ligatures go first: "$\ﬁ$" is a LaTeX span only
 * once spelled out. Removing an invisible, an escape or a span can join what stood on
 * either side of it into another, so those steps repeat until none applies, and so does
 * the whole after look-alikes are folded: "$\аlpha$" is a LaTeX span only then.
 */
export function modelText(text: string): string {
  const f = foundOf(text);
  return (f.model ??= modelTextOf(text));
}

/** Preserve the paragraph breaks that the sentence decoder uses as boundaries. */
export function detectorText(text: string): string {
  const gap = /\n[^\S\n]*\n/u;
  return gap.test(text) ? text.split(gap).map(modelText).filter(Boolean).join("\n\n") : modelText(text);
}

function modelTextOf(s: string): string {
  for (;;) {
    s = modelForm(s);
    const folded = foldLookalikes(s);
    if (folded === s) return s;
    s = folded;
  }
}

/** modelText without the look-alike fold: a word of a text already folded as a whole. */
export function modelForm(s: string): string {
  s = s.replace(/[\uFB00-\uFB06]/g, (ligature) => ligature.normalize("NFKC"));
  for (;;) {
    const next = s.replace(INVISIBLES_RE, "").replace(/(?<!\\)\\+([%&_#$])/g, "$1").replace(RAW_LATEX_RE, "");
    if (next === s) break;
    s = next;
  }
  return s.normalize("NFC").replace(/\s+/g, (run) => (/[\n\r\u2028\u2029]/.test(run) ? "\n" : " ")).trim();
}

/** True if the text contains at least one letter in ANY script (incl. CJK). */
export function hasLetters(text: string): boolean {
  return /\p{L}/u.test(text);
}

// ---- what a text was found to be, kept -----------------------------------------------
//
// A page that keeps changing is read again and again, and the same paragraphs with it: a
// chat's every new message has the walk read the two hundred before it once more, to see
// which of them it joins; a feed's post is read again when its class or its counter changes;
// the text of a unit is put in the model's form for its cache key, its passes and its blocks.
// What a text IS — its words, their shape, its writing system, a phrase said over and over —
// does not change while the text does not, and finding out (Intl.Segmenter, a regular
// expression per character) was the most of what reading a known paragraph cost: a quarter of
// the content script's time on that chat. So each answer is kept with the text, for the texts
// seen last: up to KEPT_CHARS characters of them, then all forgotten at once and found again
// as asked. A text longer than KEPT_TEXT_CHARS is not kept: a whole card's or page's
// textContent, asked once.

/** What has been found about one text, each the first time it was asked. */
interface Found {
  words?: number;
  shape?: WordShape;
  repetitive?: boolean;
  noise?: number;
  names?: boolean;
  model?: string;
  script?: string | null;
}

const KEPT_CHARS = 1 << 19;
const KEPT_TEXT_CHARS = 1 << 13;
const found = new Map<string, Found>();
let foundChars = 0;

function foundOf(text: string): Found {
  if (text.length > KEPT_TEXT_CHARS) return {};
  let f = found.get(text);
  if (!f) {
    if (foundChars + text.length > KEPT_CHARS) {
      found.clear();
      foundChars = 0;
    }
    found.set(text, (f = {}));
    foundChars += text.length;
  }
  return f;
}

/** Letters a text needs before its writing system is told. */
const SCRIPT_MIN_LETTERS = 8;
/** Share of its letters one writing system must hold to be the text's. */
const SCRIPT_SHARE = 0.7;
const SCRIPTS: [string, RegExp][] = [
  ["cjk", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu],
  ["latin", /\p{Script=Latin}/gu],
  ["cyrillic", /\p{Script=Cyrillic}/gu],
  ["arabic", /\p{Script=Arabic}/gu],
  ["greek", /\p{Script=Greek}/gu],
];

/** The writing system most of a text's letters are in, Chinese, Japanese and Korean as one;
 *  null where none holds most of them, or the text has too few letters to tell. */
export function writingSystem(text: string): string | null {
  const f = foundOf(text);
  if (f.script === undefined) f.script = scriptIn(text);
  return f.script;
}

function scriptIn(text: string): string | null {
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  if (letters < SCRIPT_MIN_LETTERS) return null;
  for (const [name, pattern] of SCRIPTS) if ((text.match(pattern) ?? []).length >= letters * SCRIPT_SHARE) return name;
  return null;
}

// ---- segmenters (cached — constructing Intl.Segmenter per call is expensive) -------
//
// Every browser Anagram runs in has Intl.Segmenter (Chrome 87, Firefox 125; the Firefox
// build asks for 153), so there is no fallback.

type Seg = { segment(s: string): Iterable<{ segment: string; index: number; isWordLike?: boolean }> };

let _wordSeg: Seg | undefined;
function wordSegmenter(): Seg {
  return (_wordSeg ??= new Intl.Segmenter(undefined, { granularity: "word" }));
}

let _sentSeg: Seg | undefined;
function sentenceSegmenter(): Seg {
  return (_sentSeg ??= new Intl.Segmenter(undefined, { granularity: "sentence" }));
}

/** Word count via Intl.Segmenter (CJK counts correctly). */
export function countWords(text: string): number {
  const f = foundOf(text);
  if (f.words === undefined) segmentWords(text, f);
  return f.words!;
}

/** One pass of the word segmenter for the count and the repetition test (isRepetitive) both:
 *  segmenting is most of what either costs, and the walk asks both of every run. */
function segmentWords(text: string, f: Found): void {
  const seen = new Set<string>();
  let words = 0;
  for (const s of wordSegmenter().segment(text)) {
    if (!s.isWordLike) continue;
    words++;
    if (seen.size <= MAX_REPEATED_WORDS) seen.add(s.segment.toLowerCase());
  }
  f.words = words;
  f.repetitive = words >= REPEAT_MIN_WORDS && seen.size <= MAX_REPEATED_WORDS;
}

// ---- where a sentence starts ---------------------------------------------------------------

/**
 * Abbreviations after which a full stop ends no sentence. ICU drops a sentence break after
 * these when asked to (`-u-ss-standard`); V8's Intl.Segmenter never does, so without them a
 * sentence "started" at "Smith" in "Mr. Smith" and at "Army" in "The U.S. Army". CLDR's list
 * of English sentence-break suppressions, as it stands: https://github.com/unicode-org/cldr,
 * common/segments/en.xml, Unicode License V3, Copyright © 2001–2026 Unicode, Inc. Matched
 * exactly, case included, as ICU matches it — but as a whole word.
 */
const CLDR_SUPPRESSIONS = new Set([
  "L.P.", "Alt.", "Approx.", "E.G.", "O.", "Maj.", "Misc.", "P.O.", "J.D.", "Jam.",
  "Card.", "Dec.", "Sept.", "MR.", "Long.", "Hat.", "G.", "Link.", "DC.", "D.C.", "M.T.",
  "Hz.", "Mrs.", "By.", "Act.", "Var.", "N.V.", "Aug.", "B.", "S.A.", "Up.", "Job.",
  "Num.", "M.I.T.", "Ok.", "Org.", "Ex.", "Cont.", "U.", "Mart.", "Fn.", "Abs.", "Lt.",
  "OK.", "Z.", "E.", "Kb.", "Est.", "A.M.", "L.A.", "Prof.", "U.S.", "Nov.", "Ph.D.",
  "Mar.", "I.T.", "exec.", "Jan.", "N.Y.", "X.", "Md.", "Op.", "vs.", "D.A.", "A.D.",
  "R.L.", "P.M.", "Or.", "M.R.", "Cap.", "PC.", "Feb.", "Exec.", "I.e.", "Sep.", "Gb.",
  "K.", "U.S.C.", "Mt.", "S.", "A.S.", "C.O.D.", "Capt.", "Col.", "In.", "C.F.", "Adj.",
  "AD.", "I.D.", "Mgr.", "R.T.", "B.V.", "M.", "Conn.", "Yr.", "Rev.", "Phys.", "pp.",
  "Ms.", "To.", "Sgt.", "J.K.", "Nr.", "Jun.", "Fri.", "S.A.R.", "Lev.", "Lt.Cdr.", "Def.",
  "F.", "Do.", "Joe.", "Id.", "Mr.", "Dept.", "Is.", "Pvt.", "Diff.", "Hon.B.A.", "Q.",
  "Mb.", "On.", "Min.", "J.B.", "Ed.", "AB.", "A.", "S.p.A.", "I.", "a.m.", "Comm.", "Go.",
  "VS.", "L.", "All.", "PP.", "P.V.", "T.", "K.R.", "Etc.", "D.", "Adv.", "Lib.", "E.g.",
  "Pro.", "U.S.A.", "S.E.", "AA.", "Rep.", "Sq.", "As.",
]);

/**
 * CLDR's list has no "Dr.", "St." or "Gen.". pySBD's PREPOSITIVE abbreviations — set before
 * a name, never at the end of a sentence — and its NUMBER abbreviations, which hold only
 * before a number ("p. 55", "No. 7"), any case: https://github.com/nipunsadvilkar/pySBD,
 * pysbd/lang/common/standard.py, MIT, Copyright (c) 2019 Nipun Sadvilkar.
 */
const BEFORE_A_NAME = new Set([
  "adm", "attys", "brig", "capt", "cmdr", "col", "cpl", "det", "dr", "gen", "gov", "ing", "lt", "maj",
  "mr", "mrs", "ms", "mt", "messrs", "mssrs", "prof", "ph", "rep", "reps", "rev", "sen", "sens", "sgt",
  "st", "supt", "v", "vs", "fig",
]);
const BEFORE_A_NUMBER = new Set(["art", "ext", "no", "nos", "p", "pp"]);

/** Longer than this, a word ends in no abbreviation of the lists above. */
const LONGEST_ABBREVIATION = 10;

/** Does the break ICU puts at `at` follow one of those abbreviations, in the same paragraph? */
function afterAbbreviation(text: string, at: number): boolean {
  let end = at;
  while (end > 0 && /\s/.test(text[end - 1]!)) end--;
  if (end === at || text[end - 1] !== "." || text.slice(end, at).includes("\n")) return false;
  let start = end;
  while (start > 0 && !/\s/.test(text[start - 1]!)) if (end - --start > LONGEST_ABBREVIATION + 2) return false;
  const word = text.slice(start, end).replace(/^[(\["'“‘«]+/, "");
  if (CLDR_SUPPRESSIONS.has(word)) return true;
  const bare = word.slice(0, -1).toLowerCase();
  return BEFORE_A_NAME.has(bare) || (BEFORE_A_NUMBER.has(bare) && /\d/.test(text[at] ?? ""));
}

/**
 * Offsets at which a new sentence STARTS (ascending, never 0 and never the end of the
 * text) — the places a long text may be cut into windows. A sentence owns the
 * whitespace that follows it, so a cut never opens a window on a space. The "\n\n"
 * between the parts of a merged unit is a boundary too: a bullet list whose items carry
 * no full stop can still be cut between two items. CJK sentence marks count with
 * nothing after them, because Chinese and Japanese put no space there. No sentence starts
 * after an abbreviation that stands before a name or a number.
 */
export function sentenceStarts(text: string): number[] {
  const out: number[] = [];
  // ICU reports the second newline of a "\n\n" joint as a sentence of its own.
  for (const s of sentenceSegmenter().segment(text)) {
    if (s.index > 0 && /\S/.test(s.segment) && !afterAbbreviation(text, s.index)) out.push(s.index);
  }
  return out;
}

// ---- what a short run IS (the assembler's role test) -----------------------------------

/** Closing quotes/brackets and trailing emoji that may follow the last punctuation mark. */
const END_TAIL = String.raw`["'”’»)\]」』）】]*[\s\p{S}\p{M}\u200D\uFE0F]*$`;
const PROSE_END_RE = new RegExp(`[.!?…,;。！？，；、]${END_TAIL}`, "u");
const LEAD_IN_END_RE = new RegExp(`[:：]${END_TAIL}`, "u");

/**
 * Ends the way running prose ends: sentence or clause punctuation (Latin and CJK),
 * optionally followed by closing quotes/brackets and trailing emoji. Names, handles,
 * timestamps, action rows and headings do not end like that.
 */
export function endsLikeProse(text: string): boolean {
  return PROSE_END_RE.test(text);
}

/**
 * Ends in a colon. Kept apart from endsLikeProse because a colon cuts both ways:
 * "Can also be written as:" before a code sample is the author's own sentence (MDN
 * is full of them), while "alice:" and "bob wrote:" name somebody ELSE. The assembler
 * accepts the colon only on a run that is otherwise a sentence.
 */
export function endsInColon(text: string): boolean {
  return LEAD_IN_END_RE.test(text);
}

/** What the words of a short run look like — the assembler's role test reads this. */
export interface WordShape {
  /** Words that contain a letter: "10:42", "2026", "p. 208" are not the words of a
   *  sentence, and Wikipedia's "Hodges 1983, p. 208." is a citation, not a remark. */
  letterWords: number;
  /** Some word of two or more letters starts in lowercase, or most of the words are in
   *  a script that has no case at all (CJK, Arabic, Thai): running text — not a Name
   *  Surname, a Title In Title Case, "Acme Inc." or a SHOUTING BUTTON. */
  running: boolean;
}

export function wordShape(text: string): WordShape {
  const f = foundOf(text);
  return (f.shape ??= shapeOf(text));
}

function shapeOf(text: string): WordShape {
  let letterWords = 0;
  let casedWords = 0;
  let lowerStart = false;
  const see = (t: string): void => {
    if (!/\p{L}/u.test(t)) return;
    letterWords++;
    if (/[\p{Lu}\p{Ll}]/u.test(t)) casedWords++;
    if (/^\p{Ll}\p{L}/u.test(t)) lowerStart = true;
  };
  for (const s of wordSegmenter().segment(text)) if (s.isWordLike) see(s.segment);
  // A Chinese sentence that names OpenAI or an iPhone is still a Chinese sentence: one
  // capitalised brand used to make it "punctuated but not prose", and a 223-word post on X
  // was judged by 135 of its words. Most words caseless → running text.
  return { letterWords, running: lowerStart || casedWords * 2 < letterWords };
}

/**
 * The line a mail program writes over a quotation — "On 14 Sep 2026, at 09:12, Alice Moreau
 * <alice@example.org> wrote:" — which Apple Mail sets inside the quotation and Thunderbird and
 * Yahoo in a block of their own above it. It reads like a lead-in sentence, but nobody wrote
 * it. The shape is mailgun talon's RE_QUOTE_HEADER (https://github.com/mailgun/talon,
 * talon/html_quotations.py, Apache-2.0, Copyright Mailgun Inc.); a clock time or an address
 * in it tells it from an author's "On 3 March 1931 the editor wrote:".
 */
const ATTRIBUTION_RE = /^On\s.{0,500}\swrote\s?:$/s;
const ATTRIBUTION_DETAIL_RE = /\d{1,2}[:.]\d{2}|\S@\S/;

export function isAttribution(text: string): boolean {
  return ATTRIBUTION_RE.test(text) && ATTRIBUTION_DETAIL_RE.test(text);
}

/** Longer than this, a line in capitals is somebody shouting, not a heading. */
const MAX_CAPS_HEADING_WORDS = 12;
/** A word of two or more capitals: "COLOR", "LINE" — not the "G" of "G-LINE", not "I". */
const CAPS_WORD_RE = /^\p{Lu}{2,}/u;

/**
 * A PSEUDO-HEADING in capitals: "COLOR AND WEIGHT", "THE CHOICE OF YOUR FRISBEE" over the
 * paragraphs of a shop's description. Three words of capitals or more, no lower-case letter
 * and no sentence end. Nobody's name, time or action row is written that way — CSS that
 * shows one in capitals leaves its text as written — while one or two capitalised words
 * ("REPLY", "JOHN SMITH") may be either, and are not counted.
 */
export function isCapsHeading(text: string, shape: WordShape = wordShape(text)): boolean {
  if (shape.letterWords < 3 || shape.letterWords > MAX_CAPS_HEADING_WORDS || endsLikeProse(text) || /\p{Ll}/u.test(text)) return false;
  let caps = 0;
  for (const s of wordSegmenter().segment(text)) if (s.isWordLike && CAPS_WORD_RE.test(s.segment)) caps++;
  return caps >= 3;
}

/** What a short run turns out to BE (shortRole). */
export type ShortRole =
  /** A sentence, or long enough to be one without the full stop: it takes part in merging. */
  | "prose"
  /** Punctuated, but too little to be evidence or to mean anything about who is speaking
   *  ("Yes.", "Me too!", "Hodges 1983, p. 208."): passed over without consequence. */
  | "aside"
  /** An unpunctuated handful of words in a block of its own: a username, a timestamp,
   *  "Reply · Share", a pseudo-heading made of a div. */
  | "label";

/**
 * What a run under the evidence floor is, by its text alone. A block of its own is PROSE
 * when it reads like a sentence ("I agree completely.", or the lead-in "Can also be
 * written as:" before a code sample) or is long enough to be one without the full stop
 * (most bullet items). Either way it must be running text: "Alice Moreau, Ph.D." and
 * "SIGN UP TODAY!" are not, and neither is "alice:" nor "On …, alice wrote:".
 *
 * The caller passes the shape when it has already measured it — the walker reads it again
 * for its own tests, and wordShape segments the text.
 */
export function shortRole(text: string, shape: WordShape = wordShape(text)): ShortRole {
  if (isAttribution(text)) return "label";
  const prose =
    shape.running &&
    (((endsLikeProse(text) || endsInColon(text)) && shape.letterWords >= MIN_SENTENCE_WORDS) ||
      shape.letterWords >= MIN_MERGE_WORDS);
  if (prose) return "prose";
  return endsLikeProse(text) ? "aside" : "label";
}

/** Separator-looking runs ("* * *", "———"): punctuation/symbols only, no digits. */
export function isSeparatorRun(text: string): boolean {
  const t = text.replace(/\s+/g, "");
  return t.length >= 3 && /^[\p{P}\p{S}]+$/u.test(t);
}

// ---- structural noise ---------------------------------------------------------------

const STRUCTURAL_SYMBOLS = new Set([
  "+", "-", "|", "=", "_", "~", "^", "*", "\\", "/", "<", ">", "#", "`",
  "─", "│", "┌", "┐", "└", "┘", "├", "┤", "┬", "┴", "┼", "═", "║", "╔", "╗", "╚", "╝",
]);

/** Share of a text's characters that may be structural symbols before it is machine layout
 *  rather than writing (symbolNoiseRatio): the walker's barrier, the PDF reader's and the
 *  diagnostics' account of both. */
export const MAX_SYMBOL_NOISE = 0.2;

/**
 * Fraction of non-whitespace characters that are structural/box-drawing symbols.
 * ASCII diagrams, table rules and divider rows score far above prose (which sits
 * around 0.02–0.06 even with heavy hyphenation) — used as a merge barrier.
 */
export function symbolNoiseRatio(text: string): number {
  const f = foundOf(text);
  return (f.noise ??= symbolShare(text));
}

/** The same symbols as one character class, and a surrogate pair: characters are counted as
 *  code points, by the engine's own regexes rather than a test per character. */
const STRUCTURAL_SYMBOL_RE = new RegExp(`[${[...STRUCTURAL_SYMBOLS].map((c) => c.replace(/[\\\]^-]/g, "\\$&")).join("")}]`, "g");
const SURROGATE_PAIR_RE = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;

function symbolShare(text: string): number {
  const solid = text.replace(/\s+/g, "");
  if (solid === "") return 0;
  const total = solid.length - (solid.match(SURROGATE_PAIR_RE)?.length ?? 0);
  return (solid.match(STRUCTURAL_SYMBOL_RE)?.length ?? 0) / total;
}

/**
 * Column-layout detector for preserved-whitespace text: prose never contains 8+
 * consecutive INTERIOR SPACES on one line (newlines don't match), but headers,
 * TOCs and tabular layouts do ("RFC 768<spaces>J. Postel").
 */
export function hasColumnGaps(rawText: string): boolean {
  return /\S {8,}\S/.test(rawText);
}

// ---- name lists / citation strings ------------------------------------------------------

/**
 * "Pallarés-Carratalá V, Polo García J, Martín Rioboo E, …" — author lists, bylines
 * and citation strings clear the word floor on reference pages but are not prose:
 * nearly every token is a capitalised name or initial and commas come every few
 * tokens. Prose (even German, with its capitalised nouns) stays well under the
 * capitalised share; title-case headlines are too short to matter.
 */
export function looksLikeNameList(text: string): boolean {
  const f = foundOf(text);
  return (f.names ??= listsNames(text));
}

function listsNames(text: string): boolean {
  // Twelve tokens and a comma for every eight of them: two commas at the least. Counted first,
  // as they cost least; prose seldom has a comma every eight words.
  const commas = (text.match(/,/g) ?? []).length;
  if (commas < 2) return false;
  const tokens = text.split(/\s+/).filter((t) => /\p{L}/u.test(t));
  if (tokens.length < 12 || commas < tokens.length / 8) return false;
  let capitalised = 0;
  for (const t of tokens) if (/^[("]?\p{Lu}[\p{L}'’\-.]*[,;.)]?$/u.test(t)) capitalised++;
  return capitalised / tokens.length >= 0.6;
}

// ---- repetition ------------------------------------------------------------------------

/** A run this long that uses no more than MAX_REPEATED_WORDS different words is one phrase
 *  said over and over. */
const REPEAT_MIN_WORDS = 30;
const MAX_REPEATED_WORDS = 8;

/**
 * A phrase a machine repeats: a marquee's "Book Now *Book Now *…" two hundred words long,
 * set four times over for its animation. Thirty words of writing use more than eight
 * different ones.
 */
export function isRepetitive(text: string): boolean {
  const f = foundOf(text);
  if (f.repetitive === undefined) segmentWords(text, f);
  return f.repetitive!;
}

// ---- server diagnostics ------------------------------------------------------------------

/** One of PHP's diagnostics as `display_errors` prints it — "Warning: Undefined variable $x
 *  in /var/www/header.php on line 12" — or as phpBB's debug mode does: "[phpBB Debug] PHP
 *  Warning: in file [ROOT]/includes/bbcode.php on line 483: preg_replace(): …". */
const PHP_DIAGNOSTIC_RE =
  /^(?:\[phpBB Debug\]\s*)?(?:PHP\s+)?(?:Warning|Notice|Deprecated|Strict Standards|(?:Catchable |Recoverable )?Fatal error|Parse error)\s*:\s.*?\bin (?:file )?\S+\.(?:php\d?|inc|phtml)\b.*?\bon line\s+\d+/i;

/**
 * A server's error output printed into the page: a forum that runs with debugging on sets a
 * line of it above the page for every call that warned — 32 lines, 750 words, on one phpBB
 * topic — and the lines of one block were read together as a text. Every line must be one.
 */
export function isServerDiagnostic(text: string): boolean {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  return lines.length > 0 && lines.every((l) => PHP_DIAGNOSTIC_RE.test(l.trim()));
}

// ---- unrendered shortcodes -----------------------------------------------------------

/** A WordPress shortcode as a page builder writes it: a closing `[/vc_column_text]`, a name
 *  of two parts (`[vc_row …]`, `[et_pb_section]`), or settings (`[gallery ids="…"]`). A
 *  template's "[audience]" or "[doing this thing]" and a "[sic]" are none of these. The
 *  settings are read up to their first "=" and on from there: tried at every "=" of a text
 *  that never closes its bracket, the search took time as the square of the text's length,
 *  and a page could hold its own main thread with one paragraph. */
const SHORTCODE_RE = /\[\/[a-z][\w-]*\]|\[[a-z][a-z\d]*[_-][\w-]*(?:\s[^[\]]*)?\]|\[[a-z][\w-]*\s[^[\]=]*=[^[\]]*\]/g;

/**
 * The share of a text's characters that stand in shortcodes. A WordPress page whose page
 * builder is gone (WPBakery's `vc_row`, Divi's `et_pb_section`) shows its layout as text,
 * and a row of it with all its settings clears any floor and read as prose. A sentence with
 * a "[sic]" in it is not near.
 */
export function shortcodeShare(text: string): number {
  if (text.indexOf("[") < 0) return 0;
  let chars = 0;
  for (const m of text.matchAll(SHORTCODE_RE)) chars += m[0].length;
  return chars / text.length;
}

// ---- e-mail quotations ---------------------------------------------------------------

/**
 * Quote depth of a line: "> " once, ">> " twice. In a mailing-list message the quoted
 * lines are somebody ELSE's words and the reply around them is the author's, so the two
 * never belong to one unit — the same boundary a <blockquote> draws in HTML.
 */
export function quoteDepth(line: string): number {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === ">") {
      depth++;
      continue;
    }
    if (ch === " " || ch === "\t") continue;
    break;
  }
  return depth;
}

/** Quote depth a run speaks in: that of its first line with text in it. */
export function runQuoteDepth(raw: string): number {
  for (const line of raw.split("\n")) {
    if (line.trim() !== "") return quoteDepth(line);
  }
  return 0;
}

/** The markers at the start of a quoted line: any indent, the `>`s (`>>`, `> >`) and one
 *  space after the last of them. What follows keeps its own indentation. */
const QUOTE_MARKER_RE = /^[ \t]*(?:>[ \t]*)*>[ \t]?/gm;

/**
 * Which characters of a run's RAW text are no part of its text, as a flag per character, or
 * null for none — nearly always. Two kinds:
 *
 *  - The `>` a mail client puts in front of every quoted line is how it DRAWS the quotation —
 *    the indent a <blockquote> draws in HTML — and not a word of it. Scoring the markers sent
 *    the model a text with a `>` at the head of every line, which is nothing anybody wrote.
 *    They are left out of a preserved-whitespace run that speaks at a quote depth
 *    (lists.debian.org, lore.kernel.org), and nowhere else: a `>` at the start of ordinary
 *    prose is a shell prompt or a quotation somebody typed, and ours to leave alone.
 *  - The space the walk left where it skipped something before punctuation (skipGap), at
 *    `skips`, offsets into `raw` (skipOffsets).
 *
 * unitPartText drops these and lib/dom/locate.ts steps over them: the two must drop exactly
 * the same characters, or the text and the page disagree and every window falls back to
 * marking the whole unit.
 */
export function leftOutOf(raw: string, preserved: boolean, skips: readonly number[] = []): boolean[] | null {
  let mask: boolean[] | null = null;
  if (preserved && runQuoteDepth(raw) > 0) {
    mask = new Array<boolean>(raw.length).fill(false);
    for (const m of raw.matchAll(QUOTE_MARKER_RE)) mask.fill(true, m.index, m.index + m[0].length);
  }
  for (const at of skips) {
    const gap = skipGap(raw, at);
    if (!gap) continue;
    mask ??= new Array<boolean>(raw.length).fill(false);
    mask.fill(true, gap[0], gap[1]);
  }
  return mask;
}

/** Where in the joined text of `nodes` the walk left something out: the offsets of the
 *  nodes UnitPart.skips names. */
export function skipOffsets(nodes: readonly Text[], skips: readonly number[] | undefined): number[] {
  if (!skips || skips.length === 0) return [];
  const out: number[] = [];
  let at = 0;
  for (let n = 0, k = 0; n < nodes.length && k < skips.length; n++) {
    if (skips[k] === n) {
      out.push(at);
      k++;
    }
    at += (nodes[n]!.textContent ?? "").length;
  }
  return out;
}

/**
 * From a run's RAW text to the text a unit carries: what is no part of it out (leftOutOf) and
 * every whitespace run collapsed. THREE places read one paragraph this way and they must
 * agree character for character: the walker writes it (walker.ts, `read`), the orchestrator
 * recomputes it to ask whether a unit's text changed (`currentTextOf`), and
 * lib/dom/locate.ts maps offsets in it back to the page. It lives here so there is one
 * definition to agree with.
 */
export function unitPartText(raw: string, preserved: boolean, skips: readonly number[] = []): string {
  const mask = leftOutOf(raw, preserved, skips);
  let kept = raw;
  if (mask) {
    kept = "";
    for (let i = 0; i < raw.length; ) {
      let j = i;
      while (j < raw.length && mask[j] === mask[i]) j++;
      if (!mask[i]) kept += raw.slice(i, j);
      i = j;
    }
  }
  return kept.replace(/\s+/g, " ").trim();
}

/**
 * The same for a part that is already in a unit. The orchestrator asks this to learn
 * whether a unit's text CHANGED; rebuilding it any other way left a quoted unit never
 * equal to itself, so every mutation near it threw the unit away and read it again.
 */
export function partTextOf(part: UnitPart): string {
  return unitPartText(extractPartText(part.nodes), part.preserved === true, skipOffsets(part.nodes, part.skips));
}

// ---- link density ------------------------------------------------------------------

/**
 * Fraction of the run's text inside <a> links. Article prose has some links but is
 * mostly plain text; nav menus / story-title lists are ~all links. High ratio marks
 * a non-prose run that also acts as a merge barrier. A link is an <a> that goes somewhere:
 * an old page's named anchor (`<a name=best>`), left open, holds the whole section after it
 * in the DOM, and every paragraph of the section was a "link".
 */
export function linkTextRatio(nodes: Text[]): number {
  let total = 0;
  let link = 0;
  for (const n of nodes) {
    const len = (n.textContent ?? "").trim().length;
    if (len === 0) continue;
    total += len;
    if (n.parentElement && closest(n.parentElement, "a[href]")) link += len;
  }
  return total > 0 ? link / total : 0;
}
