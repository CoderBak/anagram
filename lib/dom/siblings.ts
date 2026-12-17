import { attr, closest, domProperty, hasAttr, matches, parentOf } from "./element";
import { MARK_ATTR } from "../types";

export const SPEAKER_ATTRS = ["data-author", "data-speaker", "data-message-author-role"];
export const speaker = SPEAKER_ATTRS.map(attr => `[${attr}]`).join(",");
export const PARAGRAPH = "p,li,[role=paragraph],[role=listitem]";
const semantic = `[role],[itemprop],[itemscope],[typeof],[lang],[dir],${speaker}`;
const paragraph = `${PARAGRAPH},div:not([role]),span:not([role])`;
const independent = `${semantic},:any-link,:enabled,:disabled,form,label,time,[tabindex],[contenteditable]`;

/** The parent can stand in for a child only if it contains no other content. */
export function soleParent(el: Element): Element | null {
  const parent = parentOf(el);
  if (!parent || domProperty(parent, "childElementCount") !== 1) return null;
  for (const n of domProperty(parent, "childNodes")) {
    if (n.nodeType === n.TEXT_NODE && n.textContent?.trim()) return null;
  }
  return parent;
}

/** An ordered list sometimes draws the item number ahead of the body. Keep
 * labels with words (a name, title or byline) as boundaries. */
function numberedItem(el: Element): Element | null {
  const item = parentOf(el);
  if (item?.localName !== "li" || item.lastElementChild !== el || parentOf(item)?.localName !== "ol") return null;
  let marker = "";
  let pastBody = false;
  for (const child of item.childNodes) {
    if (child === el) { pastBody = true; continue; }
    if (child.nodeType === Node.COMMENT_NODE) continue;
    // A number on a link, control or author label has meaning of its own,
    // even when a formatting element wraps it.
    if (child instanceof Element && (matches(child, independent) || child.querySelector(independent))) return null;
    const text = child.textContent ?? "";
    if (pastBody && text.trim()) return null;
    marker += text;
  }
  return /^\s*[([]?\p{N}+[.)\]、]?\s*$/u.test(marker) ? item : null;
}

/** A paragraph can occupy a layout wrapper or be the sole content of a sibling list item. */
export function paragraphBox(el: Element): Element {
  for (;;) {
    const parent = soleParent(el) ?? numberedItem(el);
    if (!parent) break;
    if (!matches(parent, "div,span,li") || matches(parent, semantic)) break;
    el = parent;
    if (matches(el, "li")) break;
  }
  return el;
}

export function siblingParagraphs(a: Element, b: Element): boolean {
  if (a === b) return true; // consecutive lines of one block, including a plain-text document
  if (!matches(a, paragraph) || !matches(b, paragraph)) return false;
  // Do not unwrap a shared parent, and keep two independently declared speakers apart.
  const voice = `${speaker},[itemscope],[role=article],[role=comment]`;
  if (closest(a, voice) !== closest(b, voice)) return false;
  const langA = closest(a, "[lang]"), langB = closest(b, "[lang]");
  if (langA !== langB && (langA && attr(langA, "lang")?.toLowerCase()) !== (langB && attr(langB, "lang")?.toLowerCase())) return false;
  const left = paragraphBox(a), right = paragraphBox(b);
  if (!left.parentNode || left.parentNode !== right.parentNode) return false;
  for (let n = domProperty(left, "nextSibling"); n; n = domProperty(n, "nextSibling")) {
    if (n === right) return true;
    if (n.nodeType === Node.ELEMENT_NODE && !hasAttr(n as Element, MARK_ATTR)) return false;
    if (n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) return false;
  }
  return false;
}
