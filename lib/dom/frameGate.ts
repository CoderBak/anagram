// The bootstrap and the reader agree on the minimum size for an embedded document.
import { matches } from "./element";
import { shadowRootOf, shadowRootSeen } from "./shadow";

export const MIN_FRAME_WIDTH = 200;
export const MIN_FRAME_AREA = 40_000;

export const frameLargeEnough = (): boolean =>
  window.innerWidth >= MIN_FRAME_WIDTH && window.innerWidth * window.innerHeight >= MIN_FRAME_AREA;

const UNREAD = new Set(["script", "style", "noscript", "template", "textarea"]);

/** A cheap lower bound on text. Editors, documents and complex top pages go
 * straight to the reader. A declarative shadow tree has no attachShadow event
 * and none of its text is visible to the outer TreeWalker. */
export function needsReader(top: boolean, least: number): boolean {
  if (!top && !frameLargeEnough()) return false;
  if (shadowRootSeen() || (top && (document.contentType !== "text/html" || location.hostname === "docs.google.com"))) return true;
  const body = document.body;
  if (!body) return false;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let chars = 0, nodes = 0;
  for (let n: Node | null = body; n; n = walker.nextNode()) {
    if (top && ++nodes >= 256) return true;
    if (n.nodeType === Node.ELEMENT_NODE) {
      const el = n as Element;
      if (shadowRootOf(el) || (top && matches(el, "iframe,frame,object,embed,textarea,[contenteditable],.textLayer"))) return true;
    } else if (!UNREAD.has(n.parentElement?.localName ?? "")) {
      const text = n.nodeValue ?? "";
      if (top && text.length > 4096) return true;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c > 32 && c !== 160 && ++chars >= least) return true;
      }
    }
  }
  return false;
}
