// lib/dom/walker.ts — v2 paragraph segmentation.
//
// One recursive pass over the COMPOSED tree (shadow roots + slots) segments the
// page into visual paragraphs by computed layout, then assembles them into
// scoreable Units:
//
//   walk  — text nodes accumulate into an inline RUN; block-laid-out elements
//           close runs (a run == one visual paragraph). Inline markup — <code>,
//           <em>, links, drop caps — never splits a sentence, and neither does a
//           sidenote floated into the margin: it is read after its paragraph. <br> and
//           blank lines in preserved-whitespace contexts are paragraph breaks.
//   asm   — a paragraph of at least the minimum length (MIN_WORDS; CollectOptions.minWords)
//           is a unit of its own. Consecutive SHORT runs of ONE VOICE (the lines of a post, list items, the short paragraphs of an
//           article or of one comment) MERGE into multi-part units — short text gets
//           covered instead of silently skipped. The stretch is read to its end and then
//           divided, between paragraphs and evenly, into groups of at most ONE MODEL
//           WINDOW: the merged-group analogue of a paragraph chip, never one verdict per
//           thousand words and never an arbitrary cut at the floor. A short text that
//           cannot stand alone joins the full paragraph next to it when the two fit one
//           window — no orphans inside one voice. A merge never crosses a voice
//           boundary: every run has a SCOPE (its post, quotation, figure or quoted card;
//           else the page) and merges only within it, an embedded scope interrupting the
//           text around it without ending it. A scope is declared by the markup or, where
//           a site declares nothing, recognised by its structure — one of several like
//           it, each with its own byline (lib/dom/scope.ts). A scope whose own prose fits ONE
//           window is a POST and becomes one unit whole, its full paragraphs included; a
//           longer one is an article and keeps a unit per full paragraph. What a short
//           run IS decides its part: a further line of the block being read and a
//           sentence join, an unpunctuated name / time / action row never does — and on
//           a page with no semantic markup that row is what separates two voices; inside
//           a post, short unpunctuated lines beside unstopped lines of the same body are
//           lines of verse, and join. Text
//           too short on its own, with nobody of its voice to join, gets no unit.
//           Headings, boilerplate, link-dense runs, name lists, ASCII art and separator
//           rules are barriers nothing is merged across (inside a post they are merely
//           left out).
//
// v1's hard 1000-char mid-paragraph split is gone: a long paragraph is ONE unit
// end-to-end (the HF-abstract "underline stops mid-paragraph" bug); a unit that does not
// fit the model's window is read in windows (lib/capture/windows.ts), never cut here.
import { query, queryAll, attr, hasAttr, matches, closest, domProperty, elementOf, parentOf, composedParent } from "./element";
import { NO_SCORE_TAGS, INLINE_FALLBACK_TAGS, isHeading, isHeadingLabel, tagOf } from "./tags";
import { findConsentBanners, isBoilerplate, isConsentBanner, isNoTranslate, pageTextSize } from "./boilerplate";
import {
  capsOwnText,
  createStyleCache,
  cutToOneLine,
  flowClassOf,
  isInlineDisplay,
  isOutOfFlow,
  isVisuallyHidden,
  preservesNewlines,
} from "./style";
import { createRectVisibleCache } from "./visibility";
import { shadowRootOf } from "./shadow";
import {
  type Unit,
  type UnitPart,
  extractPartText,
  hasLetters,
  countWords,
  linkTextRatio,
  symbolNoiseRatio,
  MAX_SYMBOL_NOISE,
  hasColumnGaps,
  isSeparatorRun,
  looksLikeNameList,
  shortcodeShare,
  isRepetitive,
  isServerDiagnostic,
  endsLikeProse,
  endsInColon,
  wordShape,
  shortRole,
  isAttribution,
  isCapsHeading,
  quoteDepth,
  runQuoteDepth,
  skipOffsets,
  unitPartText,
  MIN_WORDS,
  MIN_LINE_WORDS,
  MODEL_MIN_WORDS,
  unitTextOf,
  writingSystem,
} from "./text";
import { type Scopes, createScopes, liveScopeSurvey } from "./scope";
import { isTranslatedInPlace } from "./translation";
import { WINDOW_CHARS } from "../capture/windows";
// The arithmetic of grouping — the floor, the window, the even division, the orphan rule
// — is not the walk's own: a PDF's paragraphs are grouped by exactly these rules without
// a DOM anywhere (lib/plan/group.ts, lib/pdf/units.ts). What stays here is what only a
// walk can say: which runs stand beside each other, and in whose voice.
import { clearsFloor, fitsWindow, groupWords, modelSized, orphanHome } from "../plan/group";
import { PARAGRAPH, siblingParagraphs, soleParent, speaker } from "./siblings";
import { MARK_ATTR } from "../types";
import type { LeftOut } from "../stats/model";

/** Why the walk left text out (CollectOptions.onLeftOut): the reading log's reasons. */
export type LeftOutReason = LeftOut;
/** At most this much of a skipped element's text has its words counted. */
const MOST_LEFT_OUT_CHARS = 50_000;
import { cutTextAt } from "./splits";
import { finish } from "../slices";

/**
 * Formula containers of every renderer in use: raw MathML, MathJax v2/v3, KaTeX,
 * Wikipedia's math element, LaTeXML's equation tables, Material-for-MkDocs arithmatex.
 * A formula is skipped mid-sentence and counted — never a run break, whatever its
 * computed display (Chromium gives `<math>` `display: math`, MathJax an inline-block
 * with a hidden block child, LaTeXML display equations a `<table>`).
 * Case-sensitive on purpose: arXiv marks whole abstracts `class="abstract mathjax"`
 * (a "please typeset this" hint), which must not read as a formula.
 */
const MATH_CLASS_RE =
  /(?:^|\s)(?:katex|katex-display|MathJax|MathJax_Preview|MathJax_Display|MathJax_SVG|MathJax_CHTML|mwe-math-element|math-container|ltx_Math|ltx_equation|ltx_equationgroup|ltx_eqn|arithmatex)(?:\s|$)/;

function isMathContainer(el: Element, tag: string): boolean {
  if (tag === "MATH" || tag === "MJX-CONTAINER") return true;
  const cls = attr(el, "class");
  return !!cls && MATH_CLASS_RE.test(cls);
}

/**
 * Footnote and citation MARKS, which send the reader to a note or to the bibliography and
 * are no words of the sentence: `<sup class="reference">[7]</sup>` and its page locator
 * ":p. 7" (Wikipedia), `<sup class="ltx_note_mark">1</sup>` and a `<cite class="ltx_cite">`
 * set as numbers, "[4, 7–9]" or a superscript "1, 2" (arXiv), markdown footnote refs,
 * `[citation needed]`, daggers. Skipped without closing the run. An author–year citation,
 * "Smith et al. (2020)" or "(Smith and Lee, 2020)", and a citation by name alone are words
 * of the sentence and are read, as the PDF reader reads them (lib/pdf/structured.ts). What
 * the element holds and how it is marked decide, never its length. Numbers in a `<sup>`
 * are a mark only when they are a link or follow a word, so `km<sup>2</sup>` keeps its
 * exponent.
 */
const MARK_CLASS_RE =
  /(?:^|\s)(?:reference|references|footnote|footnote-ref|footnote-reference|footnoteRef|fn-ref|fnref|noteref|note-ref|ltx_note_mark|cite-bracket|Inline-Template|mw-ref)(?:\s|$)/;
/** An element that holds a citation of either kind. */
const CITE_CLASS_RE = /(?:^|\s)(?:ltx_cite|citation)(?:\s|$)/;
const MARK_NUMBER = String.raw`\d{1,4}[a-z]?`;
/** "7", "12, 13", "4, 7–9", "(48)", "[3]". */
const MARK_NUMBERS_RE = new RegExp(String.raw`^[[(]?${MARK_NUMBER}(?:\s*[,;–—-]\s*${MARK_NUMBER})*[\])]?$`);
/** A year as a word of its own ("2020", "2026a"), not the digits of a key ("warren2012"). */
const CITED_YEAR_RE = /(?<![\p{L}\p{N}])(?:1[5-9]|20)\d\d[a-z]?(?![\p{L}\p{N}])/u;

function isCitationMarker(el: Element, tag: string): boolean {
  if (tag !== "SUP" && tag !== "CITE") return false;
  const text = (domProperty(el, "textContent") ?? "").replace(/\s+/g, " ").trim();
  if (text === "") return false;
  const numbers = MARK_NUMBERS_RE.test(text);
  if (numbers && text.startsWith("[")) return true;
  // A year with a name, or in parentheses: an author–year citation.
  if (CITED_YEAR_RE.test(text) && (/\p{L}{2}/u.test(text) || text.startsWith("("))) return false;
  const cls = attr(el, "class") ?? "";
  if (MARK_CLASS_RE.test(cls)) return true;
  if (numbers) return CITE_CLASS_RE.test(cls) || (tag === "SUP" && (isLinkMark(el, text) || followsWord(el)));
  // [a] · [note 1] · [citation needed] · [Knu84]: labels, not a phrase.
  if (/^\[[^\]]+\]$/.test(text)) return text.slice(1, -1).split(/[,;]/).every((label) => countWords(label) <= 3);
  return tag === "SUP" && /^[*†‡§¶]{1,3}$/.test(text);
}

/** Letters of the word a raised number follows to be a mark; after fewer it is a unit's or
 *  a variable's exponent ("km²", "3x²"). The PDF reader draws the same line (lib/pdf/structured.ts). */
const MARKED_WORD = 3;

/** A raised number right after a word ("report⁴", "change.¹⁻⁴"): a note's or a citation's
 *  mark, linked or not. */
function followsWord(el: Element): boolean {
  const before = domProperty(el, "previousSibling")?.textContent ?? "";
  return (/(\p{L}+)[.,;:!?)\]’”"']*\s*$/u.exec(before)?.[1]!.length ?? 0) >= MARKED_WORD;
}

/** A mark that is a link, or the whole text of one (`<a href="#fn1"><sup>1</sup></a>`). */
function isLinkMark(el: Element, text: string): boolean {
  if (query(el, "a")) return true;
  const parent = parentOf(el);
  return parent !== null && tagOf(parent) === "A" && (parent.textContent ?? "").trim() === text;
}

/** Longer than this, a floated phrase element is no drop cap whatever it holds. */
const DROP_CAP_CHARS = 12;

/** A drop cap or a raised initial word — `T`, `“T`, `Once` — begins the sentence it floats
 *  beside. A float of several words is a note beside it. */
function isDropCap(el: Element): boolean {
  const text = (domProperty(el, "textContent") ?? "").trim();
  return text.length <= DROP_CAP_CHARS && countWords(text) <= 1;
}

/** One assembled inline run (== one visual paragraph) awaiting unit assembly. */
interface Run {
  nodes: Text[];
  container: Element;
  text: string;
  /** Pre-collapse text — interior column gaps only survive here. */
  raw: string;
  /** Run came from preserved-whitespace context (column-gap check applies). */
  preserved: boolean;
  words: number;
  /** `text.length`, so a Run is a `Sized` block the grouping rules can measure. */
  chars: number;
  linkRatio: number;
  /** Formulas skipped inside this run. */
  formulas: number;
  /** Nodes something was left out right before (UnitPart.skips). */
  skips: number[];
  /** Position in the walk (set by the assembler) — units are returned in this order. */
  index: number;
  /** Incremental re-scan: a live unit already owns exactly this run. */
  claimed: boolean;
  /** A sidenote or margin note, read right after the paragraph it floats beside (see visitNote). */
  note: boolean;
  /** The end of a preview the SITE cut, with the control that brings the rest (see markCut):
   *  no unit that holds it is emitted. Set as the run is read, or just after it, when the
   *  control stands in a block of its own. */
  truncated: boolean;
}

/** A run the walk has found but nobody has READ yet: reading — joining the text, counting
 *  its words, measuring its links and its box — is most of what a run costs. */
interface Found {
  nodes: Text[];
  container: Element;
  preserved: boolean;
  formulas: number;
  skips: number[];
  note: boolean;
  truncated: boolean;
}

export interface CollectOptions {
  /** Emit source paragraphs in reading order. Mark the start of each sibling sequence. */
  passageStarts?: WeakSet<Unit>;
  /**
   * Ownership filter for incremental re-scans. "skip" → exactly these nodes are a part
   * of a live unit; "take" → process them (the orchestrator invalidates any stale owner
   * before answering "take"). Asked once per run. A re-scan reads the page the way a
   * first scan would, owned runs included, and a unit that would come out holding only
   * owned runs is the live one and is left alone. One that would hold owned runs NEXT TO
   * new ones — a post that gained a paragraph — is asked for once more, as a whole: that
   * node list is no live part, so the stale owner is retired and the unit is taken anew.
   */
  claimFilter?: (nodes: Text[]) => "take" | "skip";
  /**
   * The evidence floor in words: a paragraph this long is a unit of its own, and shorter
   * ones of one voice are grouped until they reach it. MIN_WORDS (lib/dom/text.ts), which is
   * what the extension reads at; another is for measuring (the benchmarks, the tests).
   */
  minWords?: number;
  /**
   * Prose the walk found and decided to leave unread: a stretch of short runs that stayed
   * under the evidence floor with nobody of its own voice to join. Called with its text
   * nodes as the assembler gives up on it, which is the only moment the answer exists —
   * it is not a property of anything `collectUnits` returns, and deriving it afterwards
   * would mean reading the page a second time.
   */
  onShortText?: (nodes: Text[]) => void;
  /** CSS can reveal an existing passage without rewriting any of its text. */
  onConcealed?: (el: Element, reason: "layout" | "paint") => void;
  /** A paragraph still being written. Its observer will ask again once it settles. */
  editing?: ReadonlySet<Element>;
  /**
   * Text the walk left out, by why and how many words, where it decides to (the reading log's
   * `leftOut`): runs mostly of links, of symbols or of names, code, a teaser the site cut,
   * the page's chrome (navigation, header and footer, a consent banner, the mail program's
   * lines over a quote), what is hidden. `key` is the node the count is of, so a walk that
   * runs again over the same part of the page is counted once. Only the counting walks pay
   * for the words of what they skip whole.
   */
  onLeftOut?: (why: LeftOutReason, words: number, key: Node) => void;
  /**
   * Called once per shadow root, open or closed, the walk descends into. The orchestrator
   * registers a MutationObserver on each: subtree observation of the document
   * never crosses a shadow boundary, so content appended inside a web component
   * after the first scan would otherwise never be seen.
   */
  onShadowRoot?: (root: ShadowRoot) => void;
  /**
   * What changed, for a re-scan of a mutation burst: the walk does not go into a block that
   * is a voice scope of its own (lib/dom/scope.ts) holding none of these nodes and standing
   * in none, if an earlier walk read it as one (`scopesRead`). Nothing in a scope merges with
   * what is outside it, and its units, owned already, would only be found again — a feed
   * that appends a post re-walked every post before it, each time, slower with every page
   * of the feed. A post that has only now become a scope (the third card of a list) is
   * walked: what was read across it before it was one is read again.
   */
  changed?: readonly Node[];
  /** The voice scopes walks have gone into, as blocks: the caller keeps it across walks
   *  (`changed`). */
  scopesRead?: WeakSet<Element>;
}

/** Max link-text fraction for a run to count as prose (nav/menu barrier above it). 0.7 from the
 *  web benchmark's sweep (2026-10-09): +0.11 F1 on the held-out pages, mostly reference and
 *  course lists and documentation, at 0.03 points of precision; past it each step costs more
 *  leaked words for each word gained, and no barrier at all costs a point of precision. */
export const MAX_LINK_RATIO = 0.7;
/** Max share of a run's characters in unrendered shortcodes (lib/dom/text.ts, shortcodeShare). */
export const MAX_SHORTCODE_SHARE = 0.3;
/** Words a text inside a card link needs, a sentence's end with them, to be prose. */
const CARD_TEXT_WORDS = 20;

/**
 * Text in a block INSIDE a link is link text only because the whole card around it can be
 * clicked: stackoverflow.blog sets each newsletter issue on its front page as one
 * `a.d-block` holding a date, a title and a paragraph of prose, and the paragraph was a
 * link-dense barrier like a menu item. A menu's link stands inside its block or is the block
 * itself, and stays one; a card's text is read when it runs to a sentence of some length.
 */
function inCardLink(r: Run): boolean {
  if (r.words < CARD_TEXT_WORDS || !endsLikeProse(r.text)) return false;
  const parent = parentOf(r.container);
  return !!parent && closest(parent, "a[href]") !== null;
}
/** An out-of-flow element with at most this much text is a marker (page number,
 *  badge, anchor label), not content — skipped without breaking the sentence. */
export const SMALL_OUT_OF_FLOW_CHARS = 40;

/**
 * How deep in the composed tree, shadow trees included, the walk goes. The walk is a
 * generator per level of the tree, and a page's script can nest elements as deep as it
 * likes: at some 1,500 levels Chromium ran out of stack, the walk threw, and nothing on the
 * page was read, at its first walk or any after. The HTML parsers of Chromium and WebKit nest
 * no deeper than 512 (markup past that is set as siblings), so only a script builds a tree
 * deeper, and what it puts there is left unread: an element this deep closes the run like a
 * block of its own, and the walk does not go into it.
 */
export const MAX_WALK_DEPTH = 512;

/**
 * The most nodes the walk visits without a pause. It pauses between blocks, where no run is
 * open, and on a page that comes every few dozen nodes; but a paragraph of a million inline
 * elements held its page for five seconds without one. Past this many nodes in one stretch
 * the walk pauses inside the paragraph too: what the page changes meanwhile, the observers
 * record, as across any other pause.
 */
const MOST_NODES_UNPAUSED = 4096;

/** Blank line inside preserved-whitespace text == paragraph gap. */
const PARA_GAP_RE = /\n[ \t\r]*\n/;
/** A step of splitPreservedText that closes the run; its other steps are pieces to read. */
const CLOSE = -1;

/** How far a clamping box may sit above the text, and a control above its label or after
 *  the text it cuts. */
const CLAMP_BOX_LEVELS = 4;

/** A text that ends in an ellipsis — "…", "...", "……" — spaces and zero-width ones aside. */
const ENDS_IN_ELLIPSIS_RE = /(?:\u2026|\.\.\.)[\s\u200b]*$/;
/** A control label that opens with the ellipsis itself: LinkedIn's "…see more". */
const LEADING_ELLIPSIS_RE = /^(?:\u2026|\.\.\.)/;
const MAX_EXPAND_LABEL_CHARS = 40;

/**
 * What the controls that bring the rest of a text say, in the languages Anagram's readers
 * browse in: Facebook's "See more", X's "Show more", YouTube's and Reddit's "Read more",
 * Quora's "(more)", LinkedIn's "…see more", Weibo's "展开" / "展开全文" / "全文", Zhihu's
 * "阅读全文". Lower case, without the ellipsis, parentheses or arrow around them.
 */
const EXPAND_LABELS = new Set([
  "more", "see more", "show more", "read more", "view more", "continue reading", "keep reading",
  "read the rest", "see full post", "show full text", "expand",
  "展开", "展开全文", "全文", "阅读全文", "查看全文", "展开阅读全文", "显示全部", "更多", "顯示更多", "展開",
  "続きを読む", "もっと見る", "さらに表示", "全文を表示", "더보기", "더 보기",
  "mehr anzeigen", "weiterlesen", "mehr", "voir plus", "lire la suite", "afficher la suite",
  "ver más", "leer más", "ver mais", "leia mais", "mostra altro", "leggi tutto",
  "ещё", "показать полностью", "читать далее",
]);

export function isExpandLabel(label: string): boolean {
  if (label === "" || label.length > MAX_EXPAND_LABEL_CHARS) return false;
  const bare = label
    .toLowerCase()
    .replace(/^[\s.\u2026·]+/, "")
    .replace(/[\s›»>▾▼⌄→]+$/, "")
    .replace(/^[(（[]\s*(.*?)\s*[)）\]]$/, "$1")
    .trim();
  return EXPAND_LABELS.has(bare);
}

/**
 * A text the site cut where it ends: "…", "...", "[…]" (WordPress' excerpt), "(…)", with at
 * most a "Read more" after the mark in the same line. What follows the mark is group 1.
 */
const CUT_END_RE = /(?:\u2026|\.\.\.|[[(]\s*(?:\u2026|\.\.\.)\s*[\])])[\s\u200b]*([^\s.\u2026][^.\u2026]{0,39})?[\s\u200b]*$/;

function endsCut(text: string): boolean {
  const m = CUT_END_RE.exec(text);
  return m !== null && (m[1] === undefined || isExpandLabel(m[1].trim()));
}

/** How far above a teaser's text its card is looked for, and the most words a card holds. */
const TEASER_CARD_LEVELS = 3;
const TEASER_CARD_WORDS = 150;

/** A link that opens another page: not a fragment of this one, not a script. */
function opensAnotherPage(a: Element): boolean {
  const href = a.getAttribute("href") ?? "";
  if (href === "" || href.startsWith("#") || /^\s*javascript:/i.test(href)) return false;
  try {
    const doc = a.ownerDocument;
    return new URL(href, doc.baseURI).href.replace(/#.*$/, "") !== doc.URL.replace(/#.*$/, "");
  } catch {
    return false;
  }
}

/** A heading that is all one link to another page: a card's title. */
function isTitleLink(h: Element): boolean {
  const text = (h.textContent ?? "").trim();
  if (text === "") return false;
  const a = h.querySelector("a[href]") ?? h.closest("a[href]");
  return a !== null && (a.textContent ?? "").trim().length >= text.length * 0.9 && opensAnotherPage(a);
}

/**
 * A TEASER: the opening of another page's text, cut by the site where the card ends. A front
 * page, a "related posts" row under an article, a site's list of events set each card as a
 * title that links to the page, a few sentences of it, and "…", "[…]" or "… Read more"; at a
 * minimum length of 50 words those excerpts cleared the floor one by one, and each got a
 * verdict on a text nobody wrote to end there. It is the rule for a preview cut behind "See
 * more" (markCut), for a cut whose rest is on another page: a text that ends in the site's
 * cut mark, in a small card — the box around it holds no more than a card's words — whose
 * title is a link to another page, or that is itself inside such a link, or that holds a
 * "Read more" to one. A paragraph that trails off in an ellipsis in an article, a post or a
 * comment has no such card around it. Only under the model's own minimum (MODEL_MIN_WORDS):
 * a longer excerpt was read at every floor before, and on a blog's index, where the excerpts
 * are what the page holds, they are.
 */
function isTeaserCut(container: Element, text: string): boolean {
  if (!endsCut(text)) return false;
  const card = closest(container, "a[href]");
  if (card !== null) return opensAnotherPage(card) && countWords(card.textContent ?? "") <= TEASER_CARD_WORDS;
  let box = container;
  for (let up = 0; up < TEASER_CARD_LEVELS; up++) {
    const parent = parentOf(box);
    if (!parent || parent === domProperty(box, "ownerDocument").body || tagOf(parent) === "MAIN") return false;
    box = parent;
    if (countWords(domProperty(box, "textContent") ?? "") > TEASER_CARD_WORDS) return false;
    for (const h of queryAll(box, 'h1,h2,h3,h4,h5,h6,[role="heading"]')) if (!h.contains(container) && isTitleLink(h)) return true;
    for (const a of queryAll(box, "a[href]")) if (isExpandLabel((a.textContent ?? "").trim()) && opensAnotherPage(a)) return true;
  }
  return false;
}

let _unitSeq = 0;

/**
 * Units in the order a reader meets them on the page. `order` cannot say that: it is the
 * order units were FOUND in, and an incremental walk numbers what it finds after every
 * unit found before it, so a post a feed prepends, or a reply inserted above, would come
 * last. So the page is asked, by each unit's first text node, in the composed tree the
 * walk itself follows: shadow text where its host is, slotted text where its slot is.
 * Every node on the way is keyed by its place among its siblings, counted once per parent
 * — compareDocumentPosition cannot see across a shadow boundary, and walks the siblings on
 * every call, which cost a 6000-post feed 126 ms a sort. Discovery order breaks a tie, and
 * stands where the page cannot answer: a unit whose nodes have left it.
 */
export function inPageOrder(units: readonly Unit[]): Unit[] {
  const at = siblingIndex();
  const keys = new Map<Unit, number[] | null>();
  for (const u of units) {
    const first = u.parts[0]?.nodes[0];
    keys.set(u, first?.isConnected ? composedPath(first).map(at) : null);
  }
  return units.toSorted((a, b) => {
    const ka = keys.get(a), kb = keys.get(b);
    // Where two paths part, both nodes have one parent in the DOM as well: a host's shadow
    // root, the host whose children a slot shows, or an ordinary element.
    if (ka && kb) for (let i = 0; i < ka.length && i < kb.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
    return a.order - b.order;
  });
}

/** A node's place among its DOM siblings, each parent's children counted once. */
function siblingIndex(): (node: Node) => number {
  const byParent = new Map<Node, Map<Node, number>>();
  return (node) => {
    const parent = domProperty(node, "parentNode");
    if (!parent) return 0;
    let index = byParent.get(parent);
    if (!index) {
      index = new Map();
      let i = 0;
      for (const child of domProperty(parent, "childNodes")) index.set(child, i++);
      byParent.set(parent, index);
    }
    return index.get(node) ?? 0;
  };
}

/** Root first: every composed-tree ancestor of `node`, and the node. A slotted node hangs
 *  from its slot, a shadow root's children from its host. */
function composedPath(node: Node): Node[] {
  const path: Node[] = [];
  for (let at: Node | null = node; at; ) {
    path.push(at);
    const slot: HTMLSlotElement | null = domProperty(at as Element | Text, "assignedSlot");
    const parent: Node | null = slot ?? domProperty(at, "parentNode");
    at = parent instanceof ShadowRoot ? parent.host : parent;
  }
  return path.reverse();
}

/**
 * TOP-LEVEL — collect scoreable Units under `root` (default: document.body).
 * Safe to call on subtree roots for incremental re-scans; claimed runs are skipped.
 */
export function collectUnits(
  root: ParentNode = document.body,
  opts: CollectOptions = {},
): Unit[] {
  return finish(collectUnitsInSlices(root, opts));
}

/**
 * collectUnits, pausing between blocks: run by finishInSlices (lib/slices.ts), a page of a
 * hundred thousand nodes is walked a few milliseconds at a time and its own work goes on in
 * between. It pauses only where a block has closed its run, never inside a sentence, and the
 * observers record what the page changes meanwhile (lib/capture/observers.ts).
 */
export function* collectUnitsInSlices(
  root: ParentNode = document.body,
  opts: CollectOptions = {},
): Generator<void, Unit[]> {
  if (!root) return [];
  const rootEl: Element | null = root instanceof Element ? root : null;
  if (rootEl && !rootEl.isConnected) return [];
  // Before anything climbs from it: a re-scan root past the depth the walk goes to has
  // nothing to read, and every ancestor of it is a step of the climbs below.
  if (rootEl && composedPath(rootEl).length > MAX_WALK_DEPTH) return [];
  if (rootEl && isExcludedByAncestry(rootEl, opts.onConcealed)) return [];

  const plainTextDoc = document.contentType === "text/plain";
  const styles = createStyleCache();
  const rects = createRectVisibleCache();
  const startEl = rootEl ? wholePost(rootEl) : document.body;
  const scopes = scopesOfScan();
  scanScopes = null; // the next scan looks at the page anew
  if (!startEl) return [];
  /** The composed depth of the element being visited, the document counted (MAX_WALK_DEPTH). */
  let level = composedPath(startEl).length;
  /** Nodes visited since the walk last paused (MOST_NODES_UNPAUSED). */
  let unpaused = 0;
  // Each of these looks over the whole page once: a pause between them, as between blocks.
  yield;
  const consentBanners = findConsentBanners(startEl);
  // A consent box known by what it holds can stand around a re-scan's root (its second tab).
  for (const banner of consentBanners) if (banner !== startEl && Node.prototype.contains.call(banner, startEl)) return [];
  yield;
  const pageText = pageTextSize(document);
  yield;
  /** The elements a re-scan was asked about (CollectOptions.changed). */
  const changed = opts.changed?.flatMap((n) => {
    const el = elementOf(n);
    return el ? [el] : [];
  }) ?? null;
  /** A block that is a voice scope of its own: one a re-scan passes by where nothing in it
   *  changed and an earlier walk read it as one; else one it goes into, and records. */
  const passesBy = (el: Element): boolean => {
    if (!opts.scopesRead || scopes.of(el) !== el) return false;
    if (changed !== null && el !== startEl && opts.scopesRead.has(el) &&
      !changed.some((c) => composedContains(el, c) || composedContains(c, el))) return true;
    opts.scopesRead.add(el);
    return false;
  };
  const asm = createAssembler(scopes, opts.minWords ?? MIN_WORDS, startEl, read, (nodes) => opts.claimFilter?.(nodes) !== "skip", opts.onShortText, opts.onLeftOut, opts.passageStarts);
  /** The words of an element the walk does not go into, for the reading log. */
  const leftOutWhole = (el: Element, why: LeftOutReason): void => {
    if (!opts.onLeftOut) return;
    const words = countWords((domProperty(el, "textContent") ?? "").slice(0, MOST_LEFT_OUT_CHARS));
    if (words > 0) opts.onLeftOut(why, words, el);
  };
  /** The words of a run read and not kept. */
  const leftOutRun = (nodes: Text[], preserved: boolean, skips: readonly number[], why: LeftOutReason): void => {
    if (!opts.onLeftOut || !nodes[0]) return;
    const words = countWords(unitPartText(extractPartText(nodes), preserved, skipOffsets(nodes, skips)));
    if (words > 0) opts.onLeftOut(why, words, nodes[0]);
  };

  // ---- run accumulation ------------------------------------------------------------

  let cur: Text[] = [];
  let curContainer: Element | null = null;
  let curPreserved = false;
  let curFormulas = 0;
  /** Nodes of the open run that something left out stands right before (UnitPart.skips). */
  let curSkips: number[] = [];
  /** Something was left out since the open run's last node. */
  let skipped = false;
  /** Quote depth the last processed run spoke in (e-mail quotations, see processRun). */
  let quoteLevel = 0;
  /** Quote depth the OPEN run speaks in; -1 until it has its first node. */
  let curQuote = -1;
  /** The open run is a preview the site cut (see markCut). */
  let curTruncated = false;
  /** The run read last, while nothing else has been: a control in a block of its own after
   *  it may still say it was cut (see markCut). */
  let lastRun: Run | null = null;

  function pushNode(tn: Text, ctx: Ctx): void {
    if (cur.length === 0) {
      curContainer = ctx.container;
      curPreserved = ctx.preserves;
      curQuote = ctx.preserves ? runQuoteDepth(tn.textContent ?? "") : 0;
    } else if (skipped) curSkips.push(cur.length);
    skipped = false;
    cur.push(tn);
  }

  /** Something that takes space in the sentence — a formula, a mark, an image — is left out
   *  of the open run here, and the space it leaves before punctuation is the walk's own. */
  function leaveOut(): void {
    if (cur.length > 0) skipped = true;
  }

  /** Does the text accumulated so far end a line, so that the next node opens one?
   *  lore.kernel.org wraps every quoted block in a `<span class="q">` of its own, which
   *  puts the quote boundary BETWEEN two text nodes rather than inside one. */
  function atLineStart(): boolean {
    for (let i = cur.length - 1; i >= 0; i--) {
      const s = cur[i]!.textContent ?? "";
      if (s.length === 0) continue;
      return /\n[ \t]*$/.test(s);
    }
    return true;
  }

  /** Runs read inside a floated note while the walk was in the middle of a paragraph: they
   *  wait for that paragraph to close, and are processed right after it (see visitNote). */
  let notes: Found[] = [];
  /** How many floated notes the walk is inside. */
  let inNote = 0;

  function closeRun(): void {
    // Interior whitespace nodes were kept (see visitText); trailing ones are not
    // part of the paragraph.
    while (cur.length > 0 && (cur[cur.length - 1]!.textContent ?? "").trim() === "") cur.pop();
    const kept = cur.length;
    const found: Found | null =
      cur.length > 0
        ? { nodes: cur, container: curContainer as Element, preserved: curPreserved, formulas: curFormulas, skips: curSkips.filter((n) => n < kept), note: inNote > 0, truncated: curTruncated }
        : null;
    cur = [];
    curContainer = null;
    curPreserved = false;
    curFormulas = 0;
    curSkips = [];
    skipped = false;
    curQuote = -1;
    curTruncated = false;
    if (found && found.note) notes.push(found);
    else if (found) processRun(found);
    if (inNote === 0 && notes.length > 0) {
      const waiting = notes;
      notes = [];
      for (const note of waiting) processRun(note);
    }
  }

  /**
   * A SIDENOTE or a MARGIN NOTE: a phrase element in the middle of a paragraph that CSS floats
   * into the margin (tufte-css sets `span.sidenote` and `span.marginnote` right after the
   * word they annotate, with `float: right`). It is the author's text, but not the sentence it
   * interrupts in the markup: the paragraph is read on across it, as one run, and the note is
   * read as a paragraph of its own right after it. The run the walk was in the middle of is
   * set aside while the note is walked and taken up again after it.
   */
  function* visitNote(el: Element, ctx: Ctx): Generator<void, void> {
    const open = { cur, curContainer, curPreserved, curFormulas, curSkips, skipped, curQuote, curTruncated };
    cur = [];
    curContainer = null;
    curPreserved = false;
    curFormulas = 0;
    curSkips = [];
    skipped = false;
    curQuote = -1;
    curTruncated = false;
    inNote++;
    yield* visitChildren(el, { ...ctx, container: el });
    closeRun();
    inNote--;
    ({ cur, curContainer, curPreserved, curFormulas, curSkips, skipped, curQuote, curTruncated } = open);
  }

  function read(found: Found, claimed: boolean): Run | null {
    const { nodes, container, preserved, formulas, skips, note, truncated } = found;
    if (!rects.get(container)) { leftOutRun(nodes, preserved, skips, "hidden"); return null; } // zero-size container → invisible text
    if (cutToOneLine(container, styles)) { leftOutRun(nodes, preserved, skips, "teaser"); return null; } // a one-line preview of somebody's text (style.ts)
    const raw = extractPartText(nodes);
    // One definition of a part's text (lib/dom/text.ts), because the orchestrator recomputes
    // it to tell whether a unit changed and the locator maps offsets in it back to the page.
    // `raw` keeps the `>` markers, because the depth and the column-gap tests read them.
    const text = unitPartText(raw, preserved, skipOffsets(nodes, skips));
    if (!text) return null;
    const words = countWords(text);
    return {
      nodes,
      container,
      text,
      raw,
      preserved,
      words,
      chars: text.length,
      linkRatio: linkTextRatio(nodes),
      formulas,
      skips,
      index: 0,
      claimed,
      note,
      // A teaser's excerpt is cut by the site as well, and its rest is on another page.
      truncated: truncated || (words < MODEL_MIN_WORDS && isTeaserCut(container, text)),
    };
  }

  function processRun(found: Found): void {
    const { nodes, container, preserved } = found;
    // A change of e-mail quote depth is a change of voice: the reply of a
    // lists.debian.org message never merges with the lines it quotes, nor those with
    // the quotation nested inside them. It is raised for an OWNED run as well, BEFORE the
    // claim filter is asked: on a re-scan the quotation is usually the part a live unit
    // owns while the "alice wrote:" line above it is new, and a barrier that only new runs
    // could raise let the assembler read the two as one voice — which asked for the
    // quotation back (`retake`) and re-read the whole message on every mutation near it.
    // It costs the first line of the run, not its text: an owned run is not read.
    const depth = preserved ? firstLineQuoteDepth(nodes) : 0;
    if (depth !== quoteLevel) {
      quoteLevel = depth;
      asm.barrier(container);
    }
    if (opts.claimFilter && opts.claimFilter(nodes) === "skip") {
      lastRun = null;
      asm.owned(found); // a live unit's part: read only if something new turns up beside it
      return;
    }
    const run = read(found, false);
    if (!run) return;
    asm.run(run);
    lastRun = run;
  }

  // ---- previews the site cut ---------------------------------------------------------

  /** The last text the open run holds, spaces aside. */
  function openRunTail(): string {
    for (let i = cur.length - 1; i >= 0; i--) {
      const t = (cur[i]!.textContent ?? "").trimEnd();
      if (t) return t;
    }
    return "";
  }

  /** A box around the text, up to its voice, that caps its height: the text is all in the
   *  page and only the view of it is cut (a clamp), whatever the control under it says. */
  function heldBack(container: Element): boolean {
    const scope = scopes.of(container);
    let at: Element | null = container;
    for (let up = 0; at && up <= CLAMP_BOX_LEVELS; up++, at = parentOf(at)) {
      const cs = styles.get(at);
      if (cs && capsOwnText(at, cs)) return true;
      if (at === scope) break;
    }
    return false;
  }

  /**
   * A control that brings the rest of a text — "See more", "(more)", "全文", "…see more" —
   * right after it, and the text before it ends in an ellipsis, or the control carries the
   * ellipsis itself and nothing clamps the text: the SITE cut the text to a preview, and only
   * the preview is in the page. Facebook ends the last paragraph of a long post or comment in
   * "…" and sets an inline "See more" button after it; Weibo's mobile site ends a long status
   * in " ..." and a link "全文" to the whole of it; Quora an answer in "…" and "(more)". Read as
   * the whole text, a preview got a verdict that speaks for words nobody has read to the end.
   * Behind a box that caps the text's height nothing was cut: the whole text is in the page
   * and the control only lifts the clamp, so that is read as it always was.
   * The control stands at the end of the open run, or in a block of its own right after the
   * run read last, in the same voice. Returns whether the preview was marked.
   */
  function markCut(label: string, control: Element): boolean {
    const carries = LEADING_ELLIPSIS_RE.test(label);
    if (cur.length > 0) {
      if (!carries && !ENDS_IN_ELLIPSIS_RE.test(openRunTail())) return false;
      if (heldBack(curContainer as Element)) return false;
      curTruncated = true;
      return true;
    }
    const r = lastRun;
    if (!r || r.truncated || !r.container.isConnected || scopes.of(r.container) !== scopes.of(control)) return false;
    let near = false;
    for (let at: Element | null = control, up = 0; at && up <= CLAMP_BOX_LEVELS && !near; up++, at = parentOf(at)) near = Node.prototype.contains.call(at, r.container);
    if (!near) return false;
    if (!carries && !ENDS_IN_ELLIPSIS_RE.test(r.text)) return false;
    // A text that ends in an ellipsis of its own behind a clamp is all in the page: the
    // control only lifts the clamp (YouTube's "Read more").
    if (heldBack(r.container)) return false;
    r.truncated = true;
    return true;
  }

  /** Something a reader clicks: a link, a button, or an element made to act as one. */
  function isControl(el: Element): boolean {
    const tag = tagOf(el);
    if (tag === "A" || tag === "BUTTON" || tag === "SUMMARY") return true;
    const role = attr(el, "role");
    if (role === "button" || role === "link") return true;
    if (hasAttr(el, "tabindex") || hasAttr(el, "onclick")) return true;
    return styles.get(el)?.cursor === "pointer";
  }

  /** The control a text node is the whole label of, looked for through the wrappers that
   *  hold nothing but it (`div[role=button] > span > "See more"`). */
  function controlOf(tn: Text, label: string): Element | null {
    let el = parentOf(tn);
    for (let up = 0; el && up <= CLAMP_BOX_LEVELS; up++, el = parentOf(el)) {
      if ((domProperty(el, "textContent") ?? "").trim() !== label) return null;
      if (isControl(el)) return el;
    }
    return null;
  }

  // ---- traversal ---------------------------------------------------------------------

  interface Ctx {
    container: Element; // nearest block-laid-out ancestor
    hidden: boolean; // computed visibility: hidden/collapse
    preserves: boolean; // computed white-space preserves newlines
    /** The children of an inline flex or grid box: block boxes by the rules of that layout,
     *  phrasing all the same (see hasBlockChildren). */
    blockified?: boolean;
  }

  /** A shadow root the walk descends into: observed, and looked in for consent banners. */
  const onShadowRoot = (root: ShadowRoot): void => {
    opts.onShadowRoot?.(root);
    findConsentBanners(root, consentBanners);
  };

  function* visitChildren(el: Element, ctx: Ctx): Generator<void, void> {
    // An empty quote or subsection still separates the text on its two sides.
    // Keep that boundary even if CSS lays the element out as display:contents.
    const separates = opts.passageStarts && matches(el, `blockquote,section,article,aside,ul,ol,dl,figure,table,[role=region],[role=list],[role=blockquote],${speaker}`);
    if (separates) { closeRun(); asm.barrier(el); }
    level++;
    for (const child of composedChildren(el, onShadowRoot)) yield* visit(child, ctx);
    level--;
    if (separates) { closeRun(); asm.barrier(el); }
  }

  function* visit(node: Node, ctx: Ctx): Generator<void, void> {
    if (++unpaused >= MOST_NODES_UNPAUSED) {
      unpaused = 0;
      yield;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      if (visitText(node as Text, ctx)) yield* splitPreservedText(node as Text, ctx);
      return;
    }
    if (domProperty(node, "nodeType") !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (level >= MAX_WALK_DEPTH) {
      closeRun();
      return;
    }
    const tag = tagOf(el); // normalized — SVG/MathML/XHTML report lowercase nodeName

    if (tag === "BR") {
      closeRun(); // hard line/paragraph break — merge logic rejoins short halves
      return;
    }
    if (tag === "WBR") return; // word-break OPPORTUNITY — must not split the word
    if (hasAttr(el, MARK_ATTR)) return; // our own UI — transparent, mid-flow safe
    if (opts.editing?.has(el)) {
      closeRun();
      asm.barrier(el);
      lastRun = null;
      return;
    }

    const cs = styles.get(el);
    const flow = ctx.blockified && (INLINE_FALLBACK_TAGS.has(tag) || NO_SCORE_TAGS.has(tag)) && flowClassOf(el, cs) === "block" ? "inline" : flowClassOf(el, cs);
    // display:none takes NO space: the text around it reads as one sentence, so it
    // must never close the run (hidden template spans, lazy content, <script>…).
    if (flow === "hidden") {
      if (opts.onConcealed && !NO_SCORE_TAGS.has(tag) && (domProperty(el, "firstChild") || shadowRootOf(el)))
        opts.onConcealed(el, "layout");
      return;
    }
    if (opts.passageStarts && isHeading(el) && isHeadingLabel(el, true)) {
      closeRun();
      asm.barrier(el);
      return;
    }
    // A post a re-scan has no business in (CollectOptions.changed): a block, as it would be.
    if (flow !== "inline" && flow !== "contents" && passesBy(el)) {
      closeRun();
      lastRun = null;
      return;
    }
    if (tag === "BUTTON") {
      const label = (domProperty(el, "textContent") ?? "").trim();
      if (isExpandLabel(label) && markCut(label, el)) {
        if (flow !== "inline" && flow !== "contents") closeRun();
        return;
      }
    }

    // Mid-sentence markup that is not prose — skipped WITHOUT closing the run, so the
    // sentence continues around it: formulas (counted for the card), footnote and
    // citation marks, and visually hidden out-of-flow copies (sr-only text, the
    // accessibility MathML that math renderers keep beside the visible glyphs).
    if (isMathContainer(el, tag)) {
      curFormulas++;
      leaveOut();
      return;
    }
    if (isCitationMarker(el, tag) || (cs && isVisuallyHidden(cs))) {
      if (cs?.opacity === "0") opts.onConcealed?.(el, "paint");
      leaveOut();
      return;
    }
    // Absolutely positioned page numbers ("[Pg 12]"), corner badges and anchor labels
    // sit in the middle of a paragraph's markup but not in its sentence. (Chromium
    // blockifies them, so without this they closed the run — Gutenberg paragraphs were
    // scored in two pieces.) Large out-of-flow boxes (tooltips, positioned columns)
    // keep behaving as their own blocks, and what makes a box large is the text it
    // COMPOSES, shadow trees included (composedTextLength).
    if (cs && isOutOfFlow(cs) && composedTextLength(el, SMALL_OUT_OF_FLOW_CHARS) <= SMALL_OUT_OF_FLOW_CHARS) {
      leaveOut();
      return;
    }

    // Exclusions: never descend, never score. Whether they BREAK the sentence
    // depends on layout — inline exclusions (icons, <img>, MathJax spans, sr-only,
    // aria-hidden decorations) sit mid-sentence and are skipped silently; block
    // exclusions occupy their own space and close the run.
    const boiler = consentBanners.has(el) || isBoilerplate(el, pageText);
    const excluded =
      boiler ||
      NO_SCORE_TAGS.has(tag) ||
      // Chrome's text viewer wraps .txt in body>pre. A <pre> of PROSE — an RFC or a man
      // page published as HTML, a mailing-list message — is read like any other block.
      (tag === "PRE" && !plainTextDoc && !isProsePre(el)) ||
      isNoTranslate(el) ||
      isTranslatedInPlace(el) ||
      domProperty(el as HTMLElement, "isContentEditable") ||
      attr(el, "aria-hidden") === "true" ||
      (cs !== null && (cs as any).contentVisibility === "hidden") ||
      // The From / Sent / To / Subject block over a quoted mail message, and the "On … wrote:"
      // line over a quotation: the mail program's words (lib/dom/scope.ts).
      scopes.header(el) ||
      // The name, the stars, the date and "Helpful" of a review whose text the page declares.
      scopes.furniture(el);
    if (excluded) {
      if (cs?.contentVisibility === "hidden") opts.onConcealed?.(el, "paint");
      if (flow !== "inline" && flow !== "contents") closeRun();
      else leaveOut();
      if (opts.onLeftOut) {
        if (boiler || scopes.header(el) || scopes.furniture(el)) leftOutWhole(el, "chrome");
        else if (tag === "PRE" || tag === "CODE") leftOutWhole(el, "code");
        else if (attr(el, "aria-hidden") === "true" || (cs !== null && (cs as any).contentVisibility === "hidden")) leftOutWhole(el, "hidden");
      }
      if (boiler) asm.barrier(el); // page chrome separates sections — no merging across
      return;
    }

    const hidden = cs ? cs.visibility === "hidden" || cs.visibility === "collapse" : ctx.hidden;
    if (hidden && !ctx.hidden) opts.onConcealed?.(el, "paint");
    const preserves = cs ? preservesNewlines(cs) : ctx.preserves;

    if (flow === "contents") {
      yield* visitChildren(el, { container: ctx.container, hidden, preserves });
      return;
    }

    if (flow === "inline") {
      // An inline-block/-flex/-grid hosting its own block children is a CARD laid
      // into the line (tweet embeds, product tiles) — treat as a block boundary.
      if (cs && cs.display.startsWith("inline-") && hasBlockChildren(el, cs.display)) {
        closeRun();
        yield* visitChildren(el, { container: el, hidden, preserves });
        closeRun();
        unpaused = 0;
        yield;
        return;
      }
      const blockifies = cs !== null && (cs.display === "inline-flex" || cs.display === "inline-grid");
      yield* visitChildren(el, { container: ctx.container, hidden, preserves, blockified: blockifies });
      return;
    }

    // block-laid-out from here on.
    // A floated phrase element: a drop cap (<span class="dropcap">T</span>) still reads as
    // part of the sentence and stays in the run; anything longer is a sidenote.
    const float = cs ? ((cs as any).float ?? cs.cssFloat ?? "none") : "none";
    if (float !== "none" && INLINE_FALLBACK_TAGS.has(tag)) {
      if (isDropCap(el)) yield* visitChildren(el, { container: ctx.container, hidden, preserves });
      else yield* visitNote(el, { container: ctx.container, hidden, preserves });
      return;
    }
    // A heading is a barrier only while it is a LABEL. A container that merely declares
    // itself one — lobste.rs' comment bodies, a teaser card wrapped in <h2> — is walked
    // like the block it is (isHeadingLabel); the real headings inside it still stop here.
    if (isHeading(el) && isHeadingLabel(el)) {
      closeRun();
      asm.barrier(el); // topic boundary; headings themselves are never scored
      return;
    }
    closeRun();
    yield* visitChildren(el, { container: el, hidden, preserves });
    closeRun();
    // Between blocks, with no run open: where a walk may pause (collectUnitsInSlices).
    unpaused = 0;
    yield;
  }

  /** Read a text node into the open run; true where it holds paragraph breaks of its own,
   *  which splitPreservedText reads instead. */
  function visitText(tn: Text, ctx: Ctx): boolean {
    if (ctx.hidden) return false;
    if (scopes.furniture(tn)) return false; // "by alice" beside a review's declared text (lib/dom/scope.ts)
    const s = tn.textContent ?? "";
    if (s.length <= MAX_EXPAND_LABEL_CHARS) {
      const label = s.trim();
      if (isExpandLabel(label)) {
        const control = controlOf(tn, label);
        if (control && markCut(label, control)) return false; // the control is not the text
      }
    }
    if (ctx.preserves && s.trim() !== "" && curQuote >= 0 && (curQuote > 0 || s.indexOf(">") >= 0)) {
      // The quotation ends (or begins) at a node boundary rather than inside a node:
      // lore.kernel.org puts every quoted block in a `<span class="q">` of its own. The
      // boundary is a line start on either side of the seam — the span ends its line, or
      // the text after it opens one.
      const opensLine = /^[ \t]*\n/.test(s) || atLineStart();
      if (opensLine && runQuoteDepth(s) !== curQuote) closeRun();
    }
    if (ctx.preserves && (PARA_GAP_RE.test(s) || nextQuoteBoundary(s) > 0)) return true;
    if (s.trim().length === 0) {
      // A whitespace-only node BETWEEN inline elements is the space between two
      // words (`<b>Alan</b> <i>Turing</i>`); dropping it glued them into one token
      // and starved the word count. Keep it while a run is open; leading ones are
      // nothing, trailing ones are trimmed in closeRun.
      if (cur.length > 0) pushNode(tn, ctx);
      return false;
    }
    pushNode(tn, ctx);
    return false;
  }

  /**
   * Preserved-whitespace text (plain-text docs, pre-wrap chat transcripts, a
   * mailing-list message): blank lines are paragraph gaps, and so is the line where an
   * e-mail quotation starts or ends — a reply written under the quoted lines with no
   * blank line between them is still two voices. The node is split ONCE at each break
   * (idempotent — the resulting chunk nodes contain no further breaks) so parts stay
   * whole-node spans. Every cut is recorded (lib/dom/splits.ts), so the page gets its
   * node back the moment it writes to it, removes it or moves it.
   *
   * The cuts are found in one pass over the text and made together (cutTextAt): found and
   * made one at a time, each looked through, and copied, all the text after it, and a 10 MB
   * chat log of short paragraphs held its page for minutes. The walk may pause after each
   * paragraph, as it does after a block.
   */
  function* splitPreservedText(tn: Text, ctx: Ctx): Generator<void, void> {
    const s = tn.data;
    /** Where the node is cut, and what the walk does with the pieces: a piece's number is
     *  read (when it holds text), CLOSE closes the run. */
    const cuts: number[] = [];
    const steps: number[] = [];
    const gaps = new RegExp(PARA_GAP_RE.source, "g");
    /** The first gap at or after the piece being read; null when none is left. */
    let m: RegExpExecArray | null = gaps.exec(s);
    /** The first quotation marker at or after the piece being read; -1 when none is left. */
    let marker = s.indexOf(">");
    for (let from = 0; ; ) {
      // The gap found last, for as long as it lies ahead.
      if (m !== null && m.index < from) {
        gaps.lastIndex = from;
        m = gaps.exec(s);
      }
      // A quotation's edge counts only before the gap: past it, the gap cuts first. Each is
      // looked for no further than that, and the next marker once the pieces have passed it.
      const to = m === null ? s.length : m.index;
      if (marker >= 0 && marker < from) marker = s.indexOf(">", from);
      const quoteAt = marker >= 0 && marker < to ? nextQuoteBoundary(s, from, to) : -1;
      if (quoteAt > from) {
        steps.push(cuts.length, CLOSE);
        cuts.push(quoteAt); // the boundary is a line start: never `from`
        from = quoteAt;
        continue;
      }
      if (m === null) {
        steps.push(cuts.length);
        break;
      }
      if (m.index > from) {
        steps.push(cuts.length, CLOSE);
        cuts.push(m.index); // the piece keeps the paragraph text, the rest begins with the gap
        from = m.index;
        continue;
      }
      // A gap where the piece begins: it and any blank space after it are read by nobody.
      let end = m.index + m[0].length;
      while (end < s.length && /\s/.test(s[end]!)) end++;
      steps.push(CLOSE);
      // Whole piece is gap: NOTHING to split. splitText(length) would be a mutating
      // no-op that fires fresh mutation records — the first scan already left this
      // gap in its own node, and re-splitting it forever fed an infinite
      // observe→rescan loop with one leaked empty text node per cycle.
      if (end >= s.length) break;
      cuts.push(end);
      from = end;
    }
    const pieces = cuts.length > 0 ? cutTextAt(tn, cuts) : [tn];
    for (const step of steps) {
      if (step !== CLOSE) {
        if (pieces[step]!.data.trim()) pushNode(pieces[step]!, ctx);
        continue;
      }
      closeRun();
      unpaused = 0;
      yield;
    }
  }

  /**
   * Does an inline-level box hold blocks of its own? A flex or grid container makes every
   * child a block box whatever it is (CSS Display, "blockification"): an inline-flex link
   * that sets its label in a <span> beside an icon — aaa.com's links, a design system's —
   * holds phrasing, not a card, and cut every sentence it stood in into three runs, the link
   * a barrier in the middle. There only an element that is a block by what it is counts.
   */
  function hasBlockChildren(el: Element, display: string): boolean {
    const blockified = display === "inline-flex" || display === "inline-grid";
    for (const c of domProperty(el, "children")) {
      const ccs = styles.get(c);
      const d = ccs?.display ?? "";
      if (ccs && isOutOfFlow(ccs)) continue; // absolutely positioned helpers are not layout
      if (blockified && (INLINE_FALLBACK_TAGS.has(tagOf(c)) || NO_SCORE_TAGS.has(tagOf(c)))) continue;
      if (d && d !== "none" && d !== "contents" && !isInlineDisplay(d)) return true;
    }
    return false;
  }

  // ---- go ------------------------------------------------------------------------

  yield* visit(startEl, { container: startEl, hidden: false, preserves: false });
  closeRun();
  return asm.finish();
}

/**
 * How much text a box really SHOWS, measured over the composed tree and counted only as
 * far as `limit` — past it the exact number decides nothing. `textContent` is the answer
 * for ordinary markup, but a shadow host reports none of its shadow tree in it however
 * much that tree holds: Google Docs' reading overlay is one `position:fixed` host with a
 * whole document inside, and the small-out-of-flow rule read it as an empty decoration and
 * skipped it whole (lib/docsOverlay.ts now keeps its shadow host in flow). Slots resolve to what is assigned to them, so light children are counted where
 * they render rather than twice or not at all.
 */
function composedTextLength(root: Element, limit: number): number {
  let total = 0;
  // The trees still to count, rather than a call per tree inside a tree: a page can nest
  // shadow trees deeper than the stack goes.
  const trees: (Element | ShadowRoot)[] = [root];
  for (let tree = trees.pop(); tree !== undefined; tree = trees.pop()) {
    // The light tree, in one native call and exactly as this rule always measured it.
    total += (domProperty(tree, "textContent") ?? "").trim().length;
    if (total > limit) return total;
    // Then the shadow trees: the element's own — that is the Docs overlay — and the ones
    // hanging inside it. What a slot renders is the host's light children, already counted,
    // so only a shadow tree's own text is added to them.
    const own = tree instanceof Element ? shadowRootOf(tree) : null;
    if (own !== null) trees.push(own);
    for (const el of queryAll(tree, "*")) {
      const sr = shadowRootOf(el);
      if (sr !== null) trees.push(sr);
    }
  }
  return total;
}

/** Composed-tree children: shadow root replaces light children, closed ones included (see
 *  lib/dom/shadow.ts); slots resolve. */
function composedChildren(el: Element, onShadowRoot?: (root: ShadowRoot) => void): Node[] {
  // A closed disclosure still lays out its first summary. Its other
  // descendants can have ordinary computed styles despite being hidden.
  if (el.localName === "details" && !hasAttr(el, "open")) {
    const shown = query(el, ":scope > summary");
    return shown ? [shown] : [];
  }
  const sr = shadowRootOf(el);
  if (sr) {
    onShadowRoot?.(sr);
    return Array.from(sr.childNodes);
  }
  if (typeof HTMLSlotElement !== "undefined" && el instanceof HTMLSlotElement) {
    return el.assignedNodes({ flatten: true });
  }
  const children = domProperty(el, "childNodes");
  return Array.from(children);
}

/**
 * Hard exclusion check up the ancestor chain — guards partial re-scan roots.
 *
 * Exported for the page diagnostics (lib/diagnostics/silence.ts), which has to answer
 * "why did this text get nothing?" with the walk's own verdict rather than a copy of this
 * list: it asks this first, and only then re-runs the individual predicates to name which
 * of them fired. Read-only, like every predicate here.
 */
export function isExcludedByAncestry(start: Element, onConcealed?: CollectOptions["onConcealed"]): boolean {
  const plainTextDoc = document.contentType === "text/plain";
  const pageText = pageTextSize(document);
  // A partial walk can start inside a panel skipped by the full walk. Ask
  // the browser first. Only inspect ancestor styles when we may be hidden.
  // display:contents has no box but its children can still be readable.
  const checkStyle = Element.prototype.checkVisibility?.call(start, { opacityProperty: true }) === false;
  let el: Element | null = start;
  let child: Element | null = null;
  while (el) {
    const tag = tagOf(el);
    if (child && tag === "DETAILS" && !hasAttr(el, "open") && query(el, ":scope > summary") !== child) return true;
    if (NO_SCORE_TAGS.has(tag)) return true;
    if (checkStyle) {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.opacity === "0" || style.contentVisibility === "hidden") {
        onConcealed?.(el, style.display === "none" ? "layout" : "paint");
        return true;
      }
    }
    if (tag === "PRE" && !plainTextDoc && !isProsePre(el)) return true;
    if (hasAttr(el, MARK_ATTR)) return true;
    if (isNoTranslate(el) || isTranslatedInPlace(el)) return true;
    if (domProperty(el as HTMLElement, "isContentEditable")) return true;
    if (attr(el, "aria-hidden") === "true") return true;
    if (isBoilerplate(el, pageText) || isConsentBanner(el)) return true;
    child = el;
    el = composedParent(el);
  }
  return false;
}

// ---- <pre>: machine text, or prose that happens to be typeset? -----------------------

/** How much of a <pre> is sampled for the shape tests. Twenty-five lines settle it,
 *  and an RFC published as HTML has 176 of these blocks in one document. */
const PRE_SAMPLE_CHARS = 2000;
/** Below this there is nothing to score anyway, and a short <pre> is nearly always a
 *  command line or a snippet. */
const PRE_MIN_WORDS = 20;
const PRE_MIN_LINES = 3;
/** Code lines are short (a statement, a key, a flag); wrapped prose fills its column. */
const PRE_MIN_WORDS_PER_LINE = 4;
/** Share of non-space characters that may be code punctuation — `(){}[];=<>`. Prose in
 *  an RFC stays under 0.03 even where it quotes header syntax; Python sits at 0.10,
 *  C and JavaScript above that, a unified diff at 0.12. */
const PRE_MAX_CODE_PUNCT = 0.03;
/** Share of words that begin in lower case (or in a script without case): running text.
 *  JSON, SQL, logs and a table of contents are far below it. */
const PRE_MIN_LOWER_SHARE = 0.5;
/** Sentence ends per hundred words. Code, configuration and log lines have none. */
const PRE_MIN_SENTENCE_ENDS = 1.5;

const CODE_PUNCT_CHARS = new Set(["(", ")", "{", "}", "[", "]", ";", "=", "<", ">"]);

/** Markup that means "this is code", on the <pre> itself or just above it: the
 *  `<pre><code>` idiom, and the class tokens every highlighter and docs generator
 *  leaves behind (highlight.js, Pygments/Sphinx, Chroma, prettify, Prism's
 *  `language-*`, GitHub's `data-lang`, SyntaxHighlighter's `brush: xml; gutter: true`). */
const CODE_MARKUP_SELECTOR = "code,samp,kbd,var";
const CODE_CLASS_RE =
  /(?:^|[\s_-])(?:code|codeblock|codehilite|highlight|highlighter|hljs|chroma|prettyprint|prettyprinted|linenums|sourcecode|syntax|snippet|terminal|console|repl|crayon|gist|diff|patch|listing|language-[\w+#.-]+|lang-[\w+#.-]+|brush:\s*[\w+#.-]+\S*)(?:[\s_-]|$)/i;
/** How far above the <pre> the wrapper of a highlighter sits (Sphinx: `<div
 *  class="highlight-python"><div class="highlight"><pre>`). */
const CODE_WRAPPER_LEVELS = 3;

function hasCodeMarkup(el: Element): boolean {
  if (query(el, CODE_MARKUP_SELECTOR) !== null) return true;
  let cur: Element | null = el;
  for (let up = 0; cur && up < CODE_WRAPPER_LEVELS; up++, cur = parentOf(cur)) {
    if (up > 0 && tagOf(cur) === "CODE") return true;
    if (hasAttr(cur, "data-lang") || hasAttr(cur, "data-language")) return true;
    const hay = `${(cur as HTMLElement).id ?? ""} ${attr(cur, "class") ?? ""}`;
    if (hay.trim() !== "" && CODE_CLASS_RE.test(hay)) return true;
  }
  return false;
}

/**
 * Does this text READ as prose? One pass over the sample counts lines, words, words
 * that begin in lower case, code punctuation and sentence ends — no allocation, because
 * a document may hold 176 of these blocks. Every threshold has to be cleared, so
 * anything ambiguous stays excluded, exactly as before.
 */
function readsAsProse(raw: string): boolean {
  const t = raw.length > PRE_SAMPLE_CHARS ? raw.slice(0, PRE_SAMPLE_CHARS) : raw;
  let lines = 0;
  let words = 0;
  let lowerWords = 0;
  let punct = 0;
  let nonSpace = 0;
  let sentences = 0;
  let lineHasText = false;
  let inWord = false;
  let wordHasLetter = false;
  let wordStartsLower = false;
  const endWord = (): void => {
    if (inWord && wordHasLetter) {
      words++;
      if (wordStartsLower) lowerWords++;
    }
    inWord = false;
    wordHasLetter = false;
    wordStartsLower = false;
  };
  for (let i = 0; i < t.length; i++) {
    const code = t.charCodeAt(i);
    if (code === 10 /* \n */) {
      endWord();
      if (lineHasText) lines++;
      lineHasText = false;
      continue;
    }
    if (code === 32 || code === 9 || code === 13) {
      endWord();
      continue;
    }
    nonSpace++;
    lineHasText = true;
    const ch = t[i]!;
    if (CODE_PUNCT_CHARS.has(ch)) punct++;
    if (code === 46 /* . */ || code === 33 /* ! */ || code === 63 /* ? */) {
      // A full stop ends a sentence only where a space or the end of the text follows
      // it, so "1.1" and "ls.1" do not count.
      const next = i + 1 < t.length ? t.charCodeAt(i + 1) : 32;
      if (next === 32 || next === 9 || next === 10 || next === 13) sentences++;
    }
    // Letters: ASCII plus everything above it (accented Latin, Cyrillic, CJK). A script
    // without case counts as lower case — its prose is running text too.
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code > 127;
    if (!inWord) {
      inWord = true;
      wordStartsLower = (code >= 97 && code <= 122) || code > 127;
    }
    if (letter) wordHasLetter = true;
  }
  endWord();
  if (lineHasText) lines++;
  if (words < PRE_MIN_WORDS || lines < PRE_MIN_LINES) return false;
  if (words / lines < PRE_MIN_WORDS_PER_LINE) return false;
  if (punct / Math.max(1, nonSpace) > PRE_MAX_CODE_PUNCT) return false;
  if (lowerWords / words < PRE_MIN_LOWER_SHARE) return false;
  return (sentences / words) * 100 >= PRE_MIN_SENTENCE_ENDS;
}

/**
 * Whole classes of document are prose typeset in a `<pre>`: RFCs published as HTML
 * (RFC 2616 has 176 of them, 59 963 words, and produced nothing — while the same RFC
 * served as text/plain was read), the messages of lore.kernel.org and lists.debian.org,
 * man pages on man7.org. Excluding every `<pre>` lost all of it.
 *
 * The test is deliberately one-sided: a `<pre>` is prose only when nothing around it
 * says "code" (no `<code>`/`<samp>`/`<kbd>` inside or above it, no highlighter or
 * `language-*` class on it or its wrapper) AND the text itself reads as prose. When
 * anything is unclear it stays excluded, exactly as it was. What gets in is walked as
 * preserved-whitespace text, so blank lines are paragraph gaps and the existing
 * column-gap and symbol-noise barriers still keep tables of contents, ASCII tables,
 * headers and diffs out of the units.
 *
 * Exported so survey tooling re-runs the shipped predicate rather than keeping a copy of
 * it: a `<pre>` reported as excluded, or as a block of code, has to be one this answers
 * `false` for.
 */
export function isProsePre(el: Element): boolean {
  if (hasCodeMarkup(el)) return false;
  return readsAsProse(domProperty(el, "textContent") ?? "");
}

// ---- e-mail quotations ---------------------------------------------------------------
//
// Depth, markers and stripping live in lib/dom/text.ts: the walk reads them here, and the
// map back from an offset to the page has to drop exactly the same characters.

/** The quote depth a run speaks in, taken from its first line with text in it without
 *  joining the run's text — the barrier around a run a live unit owns has to be raised
 *  without reading it (see processRun). */
function firstLineQuoteDepth(nodes: Text[]): number {
  for (const n of nodes) {
    if (n.data.trim() === "") continue;
    return runQuoteDepth(n.data);
  }
  return 0;
}

/** Offset of the first line whose quote depth differs from the line before it, or -1, among
 *  the lines that open in [from, to) — `from` read as a line's start. Blank lines carry no
 *  depth of their own and never break the comparison. The text of a page has no quote
 *  marker in it at all nine times out of ten — that is one indexOf, and the line scan never
 *  runs. */
function nextQuoteBoundary(s: string, from = 0, to = s.length): number {
  const marker = s.indexOf(">", from);
  if (marker < 0 || marker >= to) return -1;
  let depth = -1;
  for (let lineStart = from; lineStart < to; ) {
    let end = s.indexOf("\n", lineStart);
    if (end < 0) end = s.length;
    const line = s.slice(lineStart, end);
    if (line.trim() !== "") {
      const d = quoteDepth(line);
      if (depth >= 0 && d !== depth && lineStart > from) return lineStart;
      depth = d;
    }
    lineStart = end + 1;
  }
  return -1;
}

// ---- unit assembly ---------------------------------------------------------------

interface Assembler {
  run(r: Run): void;
  /** A run a live unit owns (incremental re-scan), not read yet. */
  owned(found: Found): void;
  /** No group of short runs continues across this point. `at` — the element the barrier
   *  sits in — keeps a barrier INSIDE a quotation or a figure from also ending the
   *  author's text around it; without it everything open is closed. */
  barrier(at?: Element): void;
  finish(): Unit[];
}

/**
 * Merge compatibility: same container (BR-split halves), sibling containers (the
 * paragraphs of one post, <li>s), or a block and the child of its sibling. Anything further
 * apart is a different section and must not merge — except by list markup (`outsideLists`).
 */
function compatible(a: Element, b: Element): boolean {
  if (near(a, b)) return true;
  const la = outsideLists(a);
  const lb = outsideLists(b);
  return (la !== a || lb !== b) && near(la, lb);
}

function near(a: Element, b: Element): boolean {
  if (a === b) return true;
  const ap = parentOf(a);
  const bp = parentOf(b);
  if (ap && ap === bp) return true;
  if (ap && bp && (ap === parentOf(bp) || bp === parentOf(ap))) return true;
  // Separately wrapped paragraphs can be part of the same template even if
  // one sits in a deeper section. Keep unlike boxes (columns, widgets) apart.
  return !!ap && !!bp && a.localName === b.localName && ap.localName === bp.localName &&
    attr(ap, "class") === attr(bp, "class") && siblingParagraphs(a, b);
}

/** Markup that sets an item a level deeper than the text around it without taking it out
 *  of that text: the items of a list, the terms and definitions of a <dl>. */
const LIST_MARKUP = new Set(["UL", "OL", "LI", "DL", "DT", "DD"]);

/**
 * The outermost list `el` stands in, or `el` itself. A list is no section boundary: an
 * epam.com article sets its bullets as `ul > li > p` between two paragraphs, each item a
 * cousin of the next and of the paragraphs around the list, and the lead-in, the six items
 * and the sentence after them — 112 words of one section — were read as nine texts too
 * short to judge. Seen from outside its lists, an item stands where the list stands.
 */
function outsideLists(el: Element): Element {
  let at = el;
  for (let up = parentOf(at); up && LIST_MARKUP.has(tagOf(up)); up = parentOf(up)) at = up;
  return at;
}

/**
 * VOICE BOUNDARIES. Every run belongs to a SCOPE — its post, comment, quotation, figure or
 * quoted card, declared by the markup or recognised by its structure (lib/dom/scope.ts);
 * else the page — and runs merge only inside one scope. The answers are cached per scan,
 * and a scan asks twice: `wholePost` before the walk, the walk and its assembler during it.
 * The first to ask creates the scopes of the scan and the walk takes them over, so the page
 * is surveyed for bylines and mail quotations once. What the page's light DOM alone decides
 * (scope.ts, ScopeSurvey) is kept from one scan to the next, and only what a change can reach
 * is forgotten (liveScopeSurvey): a chat's drain walks the stretch a new message joined and
 * then, one at a time, the messages the groups it re-divided had held — 24 walks a drain on a
 * chat adding a message every 300 ms — and every one of them surveyed the whole page again;
 * a feed's posts were recognised again at every drain.
 */
let scanScopes: Scopes | null = null;
const keptSurvey = liveScopeSurvey();

function scopesOfScan(): Scopes {
  return (scanScopes ??= createScopes(document, keptSurvey()));
}

/** `root` holds `el` in the COMPOSED tree: contains() alone stops at a shadow root. */
function composedContains(root: Element, el: Element): boolean {
  for (let cur: Element | null = el; cur; ) {
    if (Node.prototype.contains.call(root, cur)) return true;
    const shadow: Node = Node.prototype.getRootNode.call(cur);
    cur = shadow instanceof ShadowRoot ? shadow.host : null;
  }
  return false;
}

/** How many wrappers `unwrapped` looks through, and what a wrapper is: a box of layout, never
 *  list or table markup — an item a level deeper stays out of the post's text. */
const LAYOUT_WRAPPER_HOPS = 3;
const LAYOUT_WRAPPERS = new Set(["DIV", "SPAN"]);

/**
 * The box a paragraph really stands in: up through wrappers that hold that one block and
 * nothing else (inside a scope, no further than the scope). Facebook sets each paragraph of
 * a post — `div[dir=auto]` — in a `pre-wrap` box of its own, so two paragraphs of one post
 * are cousins, never siblings, and a post of two short paragraphs got nothing: neither
 * `compatible` with the other. Inside one declared voice such a wrapper separates nothing.
 * On the bare page it may be the section boundary it looks like, and two wrapped paragraphs
 * are read together only when their boxes come from one template (see `together`); a
 * recognised post has its own rule (`oneBody`).
 */
function unwrapped(el: Element, scope: Element | null): Element {
  let at = el;
  for (let hops = 0; hops < LAYOUT_WRAPPER_HOPS; hops++) {
    const parent = soleParent(at);
    if (!parent || parent === scope || !LAYOUT_WRAPPERS.has(tagOf(parent))) break;
    at = parent;
  }
  return at;
}

/** Two blocks of ONE BODY of text: siblings of the same tag and the same class — the <p>s
 *  of one rendered answer, not a paragraph and the stats row the card sets beside it. */
function sameBody(a: Element, b: Element): boolean {
  return (
    a !== b &&
    parentOf(a) !== null &&
    parentOf(a) === parentOf(b) &&
    a.tagName === b.tagName &&
    (a.getAttribute("class") ?? "") === (b.getAttribute("class") ?? "")
  );
}

/** All the text of a scope — names, counters and a quoted post included — up to which a
 *  walk that was asked to start INSIDE the scope starts at the scope instead. */
const WHOLE_POST_CHARS = 2 * WINDOW_CHARS;

/**
 * Where a walk asked to start at `root` really starts. Whether a declared scope is a post
 * or an article (see `settle`) can only be told from ALL of its prose, and a re-scan
 * usually starts inside one: React sets the text of X's `div[data-testid=tweetText]`
 * anew when a post is opened or translated in place, a forum appends a paragraph to the
 * post body, and the orchestrator re-scans what a retired unit released one container at
 * a time — each <p> of a comment, read by itself, is a short text with nobody to join. A
 * root inside a scope that is small ALTOGETHER is therefore moved up to the scope: cheap
 * by construction, and the re-scan decides from what the first scan saw. Inside anything
 * larger the walk stays where it was asked to start and the scope is read as an article,
 * so a mutation in a long article never re-reads the article.
 */
function wholePost(root: Element): Element {
  const scope = scopesOfScan().of(root);
  // A quoted mail history is named by its marker, which need not contain `root` (scope.ts).
  if (!scope || scope === root || !composedContains(scope, root)) return root;
  const all = scope.textContent ?? "";
  // Pretty-printed markup is mostly indentation; far beyond the bound it is not worth collapsing.
  if (all.length > 8 * WHOLE_POST_CHARS) return root;
  return all.replace(/\s+/g, " ").length <= WHOLE_POST_CHARS ? scope : root;
}

/** Two runs in two writing systems are two texts: a Chinese paragraph and the English note
 *  after it were read as one, and its chip stood after the English. */
function sameScript(a: Run, b: Run): boolean {
  const x = writingSystem(a.text), y = writingSystem(b.text);
  return x === null || y === null || x === y;
}

/**
 * The prose of a post, divided by where it stands: a run belongs with the first earlier
 * run it is `compatible` with. A LinkedIn card sets the author's headline ("VP, Chief
 * Strategy Officer at …", eleven words that read like running text) in the entity lockup
 * at the top of the same <article>, far from the commentary; X hangs a reader-written
 * context note under a status. Neither is the post, and the rule that keeps a group of
 * short runs to one section keeps them out of it. Paragraphs on both sides of a list whose
 * items sit a level deeper still find each other, because ANY earlier run will do.
 */
function standingTogether(runs: Run[], together: (a: Run, b: Run) => boolean): Run[][] {
  const places: Run[][] = [];
  for (const r of runs) {
    const home = places.find((place) => place.some((other) => together(other, r)));
    if (home) home.push(r);
    else places.push([r]);
  }
  return places;
}

/** The merge state of one scope. Scopes nest (a quotation inside a post inside the
 *  page), so the assembler keeps a stack of these. */
interface Frame {
  /** The voice boundary element; null = the page itself. */
  scope: Element | null;
  /** The short runs being read together; open until the voice ends. */
  group: Run[];
  /** Container of the line the group read last (or of `pending`): a further run in
   *  the SAME container is the next line of one text block. */
  block: Element | null;
  /** An unpunctuated first line that could not open a group by itself. */
  pending: Run | null;
  /** Inside a post: unpunctuated lines in blocks of their own, side by side, that nothing
   *  has shown to be text yet (see `short`, lines of verse). */
  lines: Run[];
  /** The unit of the last FULL paragraph, not yet let go: a short text right after it that
   *  cannot stand alone may still join it (see `endGroup`). */
  prev: Run[] | null;
  /** A declared scope: every run of its own prose, in document order … */
  prose: Run[];
  /** … and the units it becomes if it turns out to be an article. Both are held until the
   *  walk leaves the scope, because only then is it known which of the two it is. */
  held: Run[][];
  /** The walk started inside this scope and cannot see all of it. */
  partial: boolean;
  /** Owned runs that arrived while nothing new was being read here, in order, position in
   *  the walk included; `null` is a barrier among them (see `owned`). */
  unread: ((Found & { index: number }) | null)[];
  /** Something NEW is being read here, so owned runs are read as they come (see `owned`):
   *  on the page while a new run is open, in a declared scope from the first new run on. */
  live: boolean;
}

function createAssembler(
  /** The voices of this scan (see scopesOfScan). */
  scopes: Scopes,
  /** The evidence floor (CollectOptions.minWords). */
  minWords: number,
  walkRoot: Element,
  /** Read a found run; null when there is nothing to read (invisible, empty). */
  read: (found: Found, claimed: boolean) => Run | null,
  /** Ask the claim filter for a whole would-be unit; true = its stale owners are gone. */
  retake: (nodes: Text[]) => boolean,
  /** Short prose nobody could take (CollectOptions.onShortText). */
  onShortText?: (nodes: Text[]) => void,
  /** Runs left out, for the reading log (CollectOptions.onLeftOut). */
  onLeftOut?: CollectOptions["onLeftOut"],
  passageStarts?: WeakSet<Unit>,
): Assembler {
  const leftOut = (runs: readonly Run[], why: LeftOutReason): void => {
    const words = runs.reduce((n, r) => n + r.words, 0);
    if (onLeftOut && words > 0 && runs[0]?.nodes[0]) onLeftOut(why, words, runs[0].nodes[0]);
  };
  /** Emitted units with the walk index of their first run — scopes interleave, so
   *  units complete out of document order and are sorted once at the end. */
  const emitted: { unit: Unit; at: number; paragraph?: Run }[] = [];
  const stack: Frame[] = [];
  let runIndex = 0;
  const scopeOf = (el: Element): Element | null => scopes.of(el);

  /**
   * Do two runs of one frame stand in the same place? Proximity (`compatible`) everywhere.
   * Inside a RECOGNISED post also when nothing but that person's text lies between them
   * (scope.ts, `oneBody`): there proximity is not what keeps a voice together — the post is.
   * Inside a declared scope, whatever wrappers each paragraph stands in. On the bare page,
   * when each stands in a wrapper of ONE TEMPLATE, side by side (`sameBody`): Asciidoctor sets
   * every paragraph in a `div.paragraph` of its own, a CMS in a `div.j6zgbu0`, and the short
   * paragraphs of one section were read as strangers, each too short to judge. Two boxes of
   * different names side by side — a column and a sidebar — are still two places.
   */
  function together(f: Frame, a: Element, b: Element): boolean {
    if (compatible(a, b)) return true;
    if (f.scope === null) return sameBody(unwrapped(a, null), unwrapped(b, null));
    if (scopes.recognised(f.scope)) return scopes.oneBody(a, b, f.scope);
    return compatible(unwrapped(a, f.scope), unwrapped(b, f.scope));
  }
  /** Two runs one unit may hold: in the same place, and in the same writing system. */
  function alike(f: Frame, a: Run, b: Run): boolean {
    return sameScript(a, b) && together(f, a.container, b.container);
  }

  let previousParagraph: Run | null = null;

  function emit(runs: Run[]): Unit {
    const parts: UnitPart[] = runs.map((r) => ({ nodes: r.nodes, container: r.container, preserved: r.preserved, ...(r.skips.length > 0 ? { skips: r.skips } : {}) }));
    const { text, wordCount } = unitTextOf(runs.map((r) => r.text), () => groupWords(runs));
    const unit: Unit = {
      id: "",
      parts,
      text,
      wordCount,
      formulas: runs.reduce((n, r) => n + r.formulas, 0),
      order: 0,
      topElement: runs[0]!.container,
      container: runs[runs.length - 1]!.container,
      isScored: false,
    };
    emitted.push({ unit, at: runs[0]!.index, paragraph: passageStarts ? runs[0] : undefined });
    return unit;
  }

  /**
   * One would-be unit leaves the assembler. Runs a live unit owns (incremental re-scan)
   * are never emitted a second time: all of them owned → this IS the live unit. Owned
   * runs next to new ones — a comment that gained a paragraph while it was on screen,
   * a chat answer still being streamed into its <article> — are what the old unit no
   * longer describes: the whole is asked for again, which retires the owner, and taken
   * as one unit. Emitting only the new paragraph would leave it a short text with
   * nobody to join, under a chip that speaks for a post it has not read to the end.
   */
  function release(runs: Run[]): void {
    if (runs.some((r) => r.truncated)) { leftOut(runs, "teaser"); return; } // a preview the site cut is not the text (markCut)
    const owned = runs.reduce((n, r) => n + (r.claimed ? 1 : 0), 0);
    if (owned === runs.length) return;
    if (owned > 0 && !retake(runs.flatMap((r) => r.nodes))) return;
    emit(runs);
  }

  /** What a frame produces: the page emits as it goes, a declared scope holds (see settle). */
  function out(f: Frame, runs: Run[]): void {
    if (f.scope === null) release(runs);
    else f.held.push(runs);
  }

  /**
   * The stretch of short runs ends here — at a barrier, another section, the end of the
   * scope, or at `following`, the full paragraph that comes right after it. Over the
   * floor it stands by itself, in model-sized groups. Under it, it used to be dropped,
   * and next to full paragraphs that is most of what went unjudged: a Substack article
   * lost 570 of its 2407 words that way (isolated paragraphs of 40 to 47 words between
   * full ones), a Zhihu answer the 13-word lead-in before a 57-word paragraph and the
   * 40-word close after an 82-word one. NO ORPHANS INSIDE ONE VOICE: such a text joins
   * the full paragraph standing next to it — the one before it by preference, else the
   * one after — when the two are in the same place (`compatible`, the proximity merging
   * always required) and together still fit one model window. The chip then reads ×2.
   * Nothing else may lie between them: a barrier or another voice's name row has let the
   * earlier unit go (`close`) before the orphan gets here. Returns what joins `following`.
   */
  function endGroup(f: Frame, following: Run | null): Run[] {
    const g = f.group;
    f.group = [];
    let lead: Run[] = [];
    if (g.length > 0 && clearsFloor(g, minWords)) {
      for (const runs of modelSized(g, minWords)) out(f, runs);
    } else if (g.length > 0) {
      const beside = (a: Run, b: Run): boolean => alike(f, a, b);
      // A preview the site cut takes nobody in: it is not read, and what joined it would not be.
      const prev = f.prev && !f.prev.some((r) => r.truncated) ? f.prev : null;
      const next = following && !following.truncated ? following : null;
      // Whether the paragraph on that side is in the same place is the walk's to answer;
      // the window bound and the order of preference are the shared rule's (plan/group).
      const home = orphanHome(g, prev, next, (side) =>
        side === "before" ? beside((prev as Run[])[(prev as Run[]).length - 1]!, g[0]!) : beside(g[g.length - 1]!, next as Run),
      );
      if (home === "before") (f.prev as Run[]).push(...g);
      else if (home === "after") lead = g;
      // else: below the evidence floor with nobody of its voice to join — dropped (by
      // policy), and counted, because a reader deserves to know a page held text nobody
      // judged rather than read "0 flagged" as "all clear".
      else onShortText?.(g.flatMap((r) => r.nodes));
    }
    if (f.prev) out(f, f.prev);
    f.prev = null;
    return lead;
  }

  /** End whatever the frame was reading: nothing is merged across this. */
  function close(f: Frame): void {
    endGroup(f, null);
    f.block = null;
    f.pending = null;
    f.lines = [];
    if (f.scope === null) f.live = false;
  }

  /**
   * The walk has left the scope: decide what it was. X cut a 181-word post of twelve
   * short paragraphs into three chips (×4 / ×4 / ×4) when groups still closed at the
   * floor, and a post written as [30 words][55][20][60][25] got two chips and three
   * paragraphs nobody judged — arbitrary pieces of what a reader sees as ONE thing said
   * by ONE person. So a declared scope whose own prose (nested scopes, name and action
   * rows left out as always) clears the floor and fits ONE model window is a POST: one
   * unit, every paragraph of it in document order, the full ones included. One window —
   * WINDOW_CHARS, some 300 words — is about the mean length of the texts the model was
   * trained on, and it is what it judges in a single reading.
   *
   * Barriers inside a post end nothing: a heading over a forum post, a line of hashtags
   * or a "Show more" link in the middle of a status, a row of asterisks are left out of
   * the unit, but the text on both sides of them is still the same person's. Proximity
   * still counts (standingTogether): what stands elsewhere in the card is not the post.
   *
   * Anything longer is an ARTICLE — a paper, a news story, a long answer — and keeps
   * what readers of those rely on: a chip per full paragraph, only the short ones
   * grouped. A scope the walk cannot see all of is read as one too (see wholePost).
   */
  function settle(f: Frame): void {
    conclude(f);
    f.unread = []; // nothing new came to stand beside them
  }

  /** Decide what the prose read so far in a scope was — a post or an article — and let it
   *  go. At the end of the scope (settle), and in a recognised post at a row of the card
   *  (see `short`): what comes after that row is read as a text of its own. */
  function conclude(f: Frame): void {
    close(f);
    if (f.scope === null) return;
    if (!f.partial && fitsWindow(f.prose) && f.prose.some((r) => r.truncated)) {
      // A post the site cut to a preview: none of it is the post (markCut).
      f.prose = [];
      f.held = [];
      return;
    }
    if (!f.partial && clearsFloor(f.prose, minWords) && fitsWindow(f.prose)) {
      for (const runs of standingTogether(f.prose, (a, b) => alike(f, a, b))) {
        if (clearsFloor(runs, minWords)) release(runs);
        else onShortText?.(runs.flatMap((r) => r.nodes));
      }
    } else {
      // A post that has just outgrown the window while a unit still owns ALL of what it was
      // (an answer streamed paragraph by paragraph does this once): its paragraphs are
      // about to get chips of their own, so that owner goes first.
      const owned = f.prose.filter((r) => r.claimed);
      if (
        !f.partial &&
        owned.length > 1 &&
        owned.length < f.prose.length &&
        clearsFloor(owned, minWords) &&
        fitsWindow(owned) &&
        retake(owned.flatMap((r) => r.nodes))
      ) {
        for (const r of owned) r.claimed = false;
      }
      for (const runs of f.held) release(runs);
    }
    f.prose = [];
    f.held = [];
  }

  /**
   * A label inside a recognised post stands AMONG THE TEXT when it is a sibling of one of
   * the post's paragraphs (or of the list one of its items sits in): the bold
   * `<p><b>二、后来发生的事</b></p>` in the middle of a Zhihu answer, the unpunctuated
   * three-to-seven-word <p>s between the lists of a V2EX topic. That is a pseudo-heading the
   * author wrote, and it cuts nothing.
   */
  function amongTheText(f: Frame, label: Element): boolean {
    const home = parentOf(label);
    return f.prose.some((r) => {
      const at = r.container.parentElement;
      if (at === home) return true;
      const tag = tagOf(r.container);
      return (tag === "LI" || tag === "DT" || tag === "DD") && at !== null && parentOf(at) === home;
    });
  }

  /**
   * Leave every frame the walk is no longer inside. A frame that CONTAINS `scope` stays
   * open underneath: a quotation, a caption or a quoted post interrupts the author's
   * text, it does not end it — the two short paragraphs around a block quotation in a
   * news article still read as one unit, without the quotation. A frame that does not
   * contain it is settled for good (a subtree is contiguous; the walk never comes back).
   * Returns the frame of `scope` itself if it is open.
   */
  function unwindTo(scope: Element | null): Frame | null {
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (top.scope === scope) return top;
      if (top.scope === null || (scope !== null && scopes.holds(top.scope, scope))) return null;
      settle(top);
      stack.pop();
    }
    return null;
  }

  /**
   * The frame of `scope`, opened if the walk has just entered it. A DECLARED scope inside
   * another text — a quotation, a caption, a quoted post — interrupts that text and no more
   * (unwindTo). A RECOGNISED post is a peer, one of several like it, and it begins with a
   * byline: on the bare page that byline was a name row or a link row and ended the group
   * being read, and it still has to. A chat transcript whose name rows carry an avatar has
   * every such row recognised as a "post" of its own; were it merely to interrupt, alice's
   * last message and bob's first — siblings, both short — would be read together across it.
   */
  function enter(scope: Element | null): Frame {
    let f = unwindTo(scope);
    if (!f) {
      if (stack.length > 0 && scopes.recognised(scope)) cut(stack[stack.length - 1]!);
      const partial = scope !== null && !composedContains(walkRoot, scope);
      f = { scope, group: [], block: null, pending: null, lines: [], prev: null, prose: [], held: [], partial, unread: [], live: false };
      stack.push(f);
    }
    return f;
  }

  /**
   * A barrier ends the group of the scope it sits in, and whatever is nested inside that.
   * The link-dense `<cite><a>…</a></cite>` under a block quotation, the credit link of a
   * figure and a heading inside an embedded card are barriers INSIDE the embed: the
   * author's paragraphs around it are still adjacent. With no position, everything open
   * ends.
   */
  function barrier(at?: Element): void {
    previousParagraph = null;
    if (stack.length === 0) return;
    if (!at) {
      while (stack.length > 0) settle(stack.pop() as Frame);
      return;
    }
    const f = unwindTo(scopeOf(at));
    if (f) cut(f);
  }

  /** Nothing of `f` is merged across this point of the walk. */
  function cut(f: Frame): void {
    if (f.scope === null) f.unread = []; // on the page nothing reaches across a barrier: never needed
    if (f.unread.length > 0) f.unread.push(null); // in a post it ends nothing, in an article it must keep its place
    else close(f);
  }

  /**
   * INCREMENTAL RE-SCANS. A re-scan reads the page the way a first scan would, the runs
   * live units own included — a full paragraph still ends the group before it, a line of
   * a post is still a line of that post — and `release` keeps them from being emitted
   * twice. But an owned run only matters if something NEW comes to stand beside it, and
   * nearly always nothing does: Wikipedia appends a preview card to <body> for every link
   * the pointer crosses, which re-scans a page of a thousand owned paragraphs, and reading
   * those (joining text, counting words, measuring boxes) is seven times the cost of
   * walking past them. So owned runs wait unread, in order, until a new run arrives in
   * their frame; a frame reading something new (`live`) reads them as they come.
   */
  function catchUp(f: Frame): void {
    if (f.unread.length === 0) return;
    const unread = f.unread;
    f.unread = [];
    for (const found of unread) {
      if (found === null) {
        close(f);
        continue;
      }
      const r = read(found, true);
      if (r) route(r, found.index);
    }
  }

  /**
   * The group does NOT close when it reaches the evidence floor. It used to, and one
   * voice came out in arbitrary pieces: a status of twelve short paragraphs as three
   * chips (×4 / ×4 / ×4), a list of ten items as two. The stretch is read to its end — a
   * barrier, a full paragraph, another section, the end of the scope — and divided
   * evenly then (endGroup, modelSized).
   */
  function push(f: Frame, r: Run): void {
    f.group.push(r);
    f.block = r.container;
    if (f.scope !== null) f.prose.push(r);
    if (!r.claimed) f.live = true;
  }

  /**
   * A FULL paragraph: a unit of its own, and the end of the stretch of shorts before it.
   * It is not let go at once: a short text on either side that cannot stand alone joins
   * it (endGroup), so the unit stays with the frame until what follows it is known.
   * Inside a declared scope it is held beyond that, like everything else, because a post
   * that fits one window is read whole (settle).
   */
  function full(r: Run): void {
    const f = enter(scopeOf(r.container));
    catchUp(f);
    const lead = endGroup(f, r);
    // Inside a post a further run in the same container is the next line of this text block
    // ("Here is what I learned" after a full paragraph of an X status). On the bare page
    // that is where a forum sets "Posted by alice on March 3" under the message.
    f.block = f.scope !== null ? r.container : null;
    f.pending = null;
    f.lines = [];
    f.prev = [...lead, r];
    if (f.scope !== null) f.prose.push(r);
    f.live = f.scope === null ? f.prev.some((x) => !x.claimed) : f.live || !r.claimed;
  }

  /**
   * A SHORT run. Whether it takes part in merging depends on what it IS, not on how
   * long it is: a flat eight-word floor dropped a whole post written one short
   * sentence per line (LinkedIn, X — exactly the text people want checked), and, being
   * transparent, let a thread's short comments merge ACROSS the "alice · 2h" and
   * "Reply · Share" rows between them — a floor's worth of words borrowed from others.
   */
  function short(r: Run): void {
    const f = enter(scopeOf(r.container));
    catchUp(f);
    if (!r.claimed && f.scope !== null) f.live = true;
    if (r.note) {
      note(f, r);
      return;
    }
    // A pseudo-heading in capitals (text.ts, isCapsHeading) is passed over wherever it
    // stands, as the author's pseudo-heading is inside a declared scope: it ends nothing, and
    // it is no line of the text under it — osCommerce opens each paragraph of a product's
    // description with "COLOR AND WEIGHT<br>", and the description was read as sections too
    // short to judge, each headed by its label.
    if (isCapsHeading(r.text)) return;
    const punctuated = endsLikeProse(r.text);

    if (f.block === r.container) {
      // The next LINE of the text block this group is reading (BR- or blank-line-
      // separated): the same author by construction, whatever the punctuation. One to
      // three unpunctuated words are skipped, not joined — that is where a name or
      // "2h ago" sits when a site sets it in the message's own block — and so is the
      // "On …, alice wrote:" a mail program sets over a quotation.
      if (!punctuated && (wordShape(r.text).letterWords < MIN_LINE_WORDS || isAttribution(r.text))) return;
      f.lines = [];
      if (f.pending) {
        const first = f.pending;
        f.pending = null;
        push(f, first);
      }
      push(f, r);
      return;
    }

    // What a block of its own IS, by its text alone (lib/dom/text.ts, shortRole): prose
    // that takes part in merging, a punctuated aside too small to be evidence, or a label.
    const shape = wordShape(r.text);
    const role = shortRole(r.text, shape);
    // What the text stood beside last: the open group, else the full paragraph before it.
    const last = f.group.length > 0 ? f.group[f.group.length - 1] : f.prev ? f.prev[f.prev.length - 1] : null;
    // Reads on without a stop at its end: a line of verse, if it is text at all.
    const unstopped = !punctuated && !endsInColon(r.text);
    if (role === "prose") {
      const lines = f.lines;
      f.lines = [];
      f.pending = null;
      if (last && !alike(f, last, r)) close(f); // another section, or another language
      // The short lines held before it are lines of the same verse (see below).
      if (unstopped && lines.length > 0 && sameBody(lines[lines.length - 1]!.container, r.container)) for (const line of lines) push(f, line);
      push(f, r);
      return;
    }

    // "Yes." / "Me too!" / "Hodges 1983, p. 208." — punctuated, but too little to be
    // evidence or to mean anything about who is speaking: skipped without consequence.
    if (role === "aside") return;

    // A LABEL: an unpunctuated handful of words in a block of its own — a username, a
    // timestamp, "Reply · Share", a pseudo-heading made of a div. On the bare page —
    // div-soup chat transcripts, hand-rolled comment widgets, nothing semantic anywhere —
    // a label standing WHERE THE TEXT STANDS (a sibling or one-level cousin of the
    // paragraph before it, the same proximity merging itself requires) is the only thing
    // between two voices, so it ends the open group. Everything else stays transparent:
    //   · inside a declared scope (one post, one quotation) it cannot be the next
    //     author's name row — the bold `**Title**` lines of a listicle in an <article>
    //     do not cut one author's text to pieces;
    //   · in list markup it is an item or a term ("Sea salt", a glossary <dt>);
    //   · buried deeper than the text, it is a widget's crumb — the "Play" link of the
    //     live samples between two paragraphs on MDN, which has no <article>.
    //
    // A RECOGNISED post is a card of several boxes, and only one of them is the text. Steam
    // sets "26 people found this review helpful / 3 people found this review funny" in a box
    // above "Recommended", "1,204 hrs on record" and "Posted: 12 September", and the review
    // under those; with every label transparent the two counter lines were read as the
    // opening lines of the review, and one 333-word review outgrew its window by them. So
    // there a label is transparent only AMONG THE TEXT. Standing where the text stands
    // without being one of its paragraphs it is a row of the card: what was read so far is
    // concluded, exactly where the bare page would have ended the group, and the post rule
    // does not reach across it.
    const tag = tagOf(r.container);
    // (An item is an item whether its text stands in the <li> or in a <p> inside it.)
    const up = r.container.parentElement;
    const listItem = tag === "LI" || tag === "DT" || (up !== null && (tagOf(up) === "LI" || tagOf(up) === "DT"));
    // (Where the text itself stands in a wrapper of its own on the bare page — one template's
    // box per paragraph, see `together` — it is that box a row stands beside.)
    const box = last && f.scope === null ? unwrapped(last.container, null) : null;
    const beside = !!last && (compatible(last.container, r.container) || (!!box && box !== last.container && compatible(box, unwrapped(r.container, null))));
    if (!listItem && beside) {
      if (f.scope === null) close(f);
      else if (scopes.recognised(f.scope) && !amongTheText(f, r.container)) conclude(f);
    }
    // The "On …, alice wrote:" over a quotation separates what it separates, and is never
    // a line of anybody's text.
    if (isAttribution(r.text)) return;
    // LINES OF VERSE. A Zhihu answer written one line per <p> — 4, 6, 13, 9, 13 and 7
    // words, not one of them ending in punctuation — got nothing: only the three lines long
    // enough to be prose without a full stop joined (35 words), and each shorter one was a
    // "label". Inside a post they are all the same person's text. What tells such a line
    // from the pseudo-heading that stays out (V2EX's "What we tried first" before a list,
    // Zhihu's bold one-liner between two paragraphs) is its company: a heading introduces
    // sentences, a line of verse stands beside other lines that read on without a stop, in
    // the SAME BODY — sibling blocks of one tag and one class. So a short line is held, and
    // counted only once an unstopped prose line of its body stands next to it, before or
    // after. Two counter rows above a punctuated review are never that, and a row of the
    // card has concluded what was read (above) before it gets here. List markup keeps its
    // own rule — an item is prose from eight words, "Sea salt" and "2 spoons of brown sugar"
    // are skipped: the short bullets of Google's terms of service and of an sspai article
    // joined their longer neighbours as "verse", which no reader would call them.
    const item = tag === "LI" || tag === "DT" || tag === "DD";
    if (f.scope !== null && !item && shape.running && shape.letterWords >= MIN_LINE_WORDS) {
      const before = f.group.length > 0 ? f.group[f.group.length - 1] : null;
      if (before && !endsLikeProse(before.text) && !endsInColon(before.text) && sameBody(before.container, r.container)) {
        push(f, r);
        return;
      }
      const held = f.lines;
      f.lines = held.length > 0 && sameBody(held[held.length - 1]!.container, r.container) ? [...held, r] : [r];
    }
    if (f.group.length === 0 && shape.letterWords >= MIN_LINE_WORDS) {
      // "I quit my job" — the unpunctuated first line of a post. It opens the group
      // only if the next run turns out to be a further line of the same block.
      f.pending = r;
      f.block = r.container;
      if (!r.claimed) f.live = true;
    }
  }

  /**
   * A short SIDENOTE, read right after the paragraph it floats beside. It is that author's
   * text and belongs with that paragraph: after a full one it joins its unit while the two
   * fit one window, after a short one it is the next text of the group being read. A note
   * that is no sentence — a credit, a figure label — is passed over without consequence: it
   * stands outside the text, so it separates nothing either, and neither does the note from
   * the line of its paragraph that may follow it.
   */
  function note(f: Frame, r: Run): void {
    if (shortRole(r.text) !== "prose") return;
    const last = f.group.length > 0 ? f.group[f.group.length - 1] : f.prev ? f.prev[f.prev.length - 1] : null;
    if (last && !alike(f, last, r)) close(f);
    if (!r.claimed) f.live = true;
    if (f.group.length === 0 && f.prev && fitsWindow([...f.prev, r])) {
      f.prev.push(r);
      if (f.scope !== null) f.prose.push(r);
      return;
    }
    const block = f.block;
    push(f, r);
    f.block = block;
  }

  /** What a run is decides where it goes. `index` is its position in the walk. */
  function route(r: Run, index: number): void {
    r.index = index;
    if (!hasLetters(r.text)) {
      // "* * *" and rule-like separators are section dividers → barrier. Other
      // letterless runs (an equation number "(3)", a page number, a lone "12") are
      // transparent: not prose, but not a boundary either.
      if (isSeparatorRun(r.text)) barrier(r.container);
      return;
    }
    const columns = r.preserved && hasColumnGaps(r.raw);
    if (symbolNoiseRatio(r.text) > MAX_SYMBOL_NOISE || shortcodeShare(r.text) > MAX_SHORTCODE_SHARE || columns || isRepetitive(r.text) || isServerDiagnostic(r.text)) {
      // ASCII diagrams / table rules / column-layout headers ("RFC 768   J.
      // Postel"), a page builder's unrendered shortcodes, a phrase repeated a hundred
      // times over and a server's warnings printed into the page: machine output, not prose —
      // barrier, never merged. The column-gap check applies ONLY to preserved-whitespace
      // runs: in normal HTML, interior space runs collapse invisibly and must not drop prose.
      leftOut([r], columns ? "code" : "symbols");
      barrier(r.container);
      return;
    }
    const links = r.linkRatio > MAX_LINK_RATIO && !inCardLink(r);
    if (links || looksLikeNameList(r.text)) {
      // Nav/menu/story-title lists and author/citation strings: not prose AND a
      // section boundary.
      leftOut([r], links ? "links" : "names");
      barrier(r.container);
      return;
    }
    if (passageStarts) {
      const explicit = matches(r.container, PARAGRAPH);
      if (r.truncated || (!explicit && r.words < minWords && shortRole(r.text) !== "prose")) {
        if (r.truncated) leftOut([r], "teaser");
        previousParagraph = null;
        return;
      }
      const previous = previousParagraph;
      const unit = emit([r]);
      if (!previous || r.note || previous.note || previous.index + 1 !== index ||
          scopeOf(previous.container) !== scopeOf(r.container) || !sameScript(previous, r) ||
          !siblingParagraphs(previous.container, r.container)) passageStarts.add(unit);
      previousParagraph = r;
      return;
    }
    if (r.words >= minWords) full(r);
    else short(r);
  }

  return {
    barrier,

    run(r: Run): void {
      route(r, runIndex++);
    },

    owned(found: Found): void {
      const index = runIndex++;
      const f = enter(scopeOf(found.container));
      if (!f.live) {
        f.unread.push({ ...found, index });
        return;
      }
      const r = read(found, true);
      if (r) route(r, index);
    },

    finish(): Unit[] {
      barrier();
      emitted.sort((a, b) => a.at - b.at);
      let afterPreview = false;
      const complete = !passageStarts ? emitted : emitted.filter(({ unit, paragraph }) => {
        // A following "Show more" control can mark the previous run after it was emitted.
        if (paragraph?.truncated) { afterPreview = true; leftOut([paragraph], "teaser"); return false; }
        if (afterPreview) passageStarts?.add(unit);
        afterPreview = false;
        return true;
      });
      return complete.map(({ unit }) => {
        const seq = _unitSeq++;
        unit.id = `u_${seq.toString(36)}`;
        unit.order = seq;
        return unit;
      });
    },
  };
}
