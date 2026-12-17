// lib/dom/mainContent.ts — where a page's main content lives, for the diagnostics report.
//
// A text-mass probe: semantic candidates (<main>, [role=main], <article>) first, then a
// dominant-path descent from <body>. Body itself means "no dominant region" → null.

import { domProperty } from "./element";
import { tagOf } from "./tags";

const SKIP_MASS_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "HEAD"]);

/** A child must hold at least this share of its parent's text to keep descending. */
const DOMINANCE = 0.56;
/** Minimum absolute text mass for a detected region to be trusted. */
const MIN_REGION_CHARS = 500;
/** Minimum share of the page's text a semantic candidate must hold. */
const MIN_SEMANTIC_SHARE = 0.2;
const MAX_DESCENT = 14;

/** Find the page's main content container, or null when none dominates: one linear text-mass pass. */
export function findMainContent(doc: Document = document): Element | null {
  if (!doc.body) return null;
  return fromTextMass(doc);
}

// ---- text-mass fallback ----------------------------------------------------------------

/** Text mass per element, skipping machine-text subtrees. One pass, memoized. */
function buildMassMap(root: Element): Map<Element, number> {
  const mass = new Map<Element, number>();
  // Parents before their children, without a call per level: a page can nest elements
  // deeper than the stack goes. Summed back to front, every child is measured before its
  // parent adds it up.
  const order: Element[] = [];
  for (const stack = [root]; stack.length > 0; ) {
    const el = stack.pop()!;
    order.push(el);
    if (SKIP_MASS_TAGS.has(tagOf(el))) continue;
    for (let c = domProperty(el, "firstElementChild"); c; c = domProperty(c, "nextElementSibling")) stack.push(c);
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const el = order[i]!;
    let total = 0;
    if (!SKIP_MASS_TAGS.has(tagOf(el))) {
      for (let n = domProperty(el, "firstChild"); n; n = domProperty(n, "nextSibling")) {
        if (n.nodeType === Node.TEXT_NODE) {
          const t = n.textContent;
          if (t) total += t.trim().length;
        } else if (n.nodeType === Node.ELEMENT_NODE) {
          total += mass.get(n as Element) ?? 0;
        }
      }
    }
    mass.set(el, total);
  }
  return mass;
}

function fromTextMass(doc: Document): Element | null {
  const body = doc.body;
  const mass = buildMassMap(body);
  const bodyMass = mass.get(body) ?? 0;
  if (bodyMass < MIN_REGION_CHARS) return null;

  // 1) semantic candidates, largest text mass wins.
  const candidates = [...doc.querySelectorAll("main, [role=main], article")].filter(
    (el) => body.contains(el),
  );
  let best: Element | null = null;
  let bestMass = 0;
  for (const el of candidates) {
    const m = mass.get(el) ?? 0;
    if (m > bestMass) {
      best = el;
      bestMass = m;
    }
  }
  if (best && bestMass >= MIN_REGION_CHARS && bestMass / bodyMass >= MIN_SEMANTIC_SHARE) {
    return best;
  }

  // 2) dominant-path descent from body.
  let cur: Element = body;
  for (let depth = 0; depth < MAX_DESCENT; depth++) {
    const curMass = mass.get(cur) ?? 0;
    if (curMass < MIN_REGION_CHARS) break;
    let dominant: Element | null = null;
    for (const child of domProperty(cur, "children")) {
      const m = mass.get(child) ?? 0;
      if (m / curMass >= DOMINANCE) {
        dominant = child;
        break;
      }
    }
    if (!dominant) break;
    cur = dominant;
  }

  if (cur === body) return null;
  if ((mass.get(cur) ?? 0) < MIN_REGION_CHARS) return null;
  return cur;
}
