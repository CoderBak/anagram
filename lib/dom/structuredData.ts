import { attr } from "./element";

// Only read local declarations. Never load a context or follow a linked item.
interface Declarations {
  forum: boolean;
  article: boolean;
  reviews: string[];
}

const MAX_REVIEWS = 200;
const cached = new WeakMap<Element, { source: string; data: Declarations }>();

function pageType(data: Declarations, name: string) {
  data.forum ||= /^(QAPage|DiscussionForumPosting)$/.test(name);
  data.article ||= /^(Article|NewsArticle|BlogPosting|Report|ScholarlyArticle|TechArticle)$/.test(name);
}

function parse(script: Element, source: string): Declarations {
  const old = cached.get(script);
  if (old?.source === source) return old.data;
  const data: Declarations = { forum: false, article: false, reviews: [] };
  function visit(value: unknown, depth: number, page: boolean) {
    if (depth > 12 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1, page);
      return;
    }
    const obj = value as Record<string, unknown>;
    const types = obj["@type"];
    for (const type of Array.isArray(types) ? types : [types]) {
      if (typeof type !== "string") continue;
      const name = type.replace(/^(?:https?:\/\/schema\.org\/|schema:)/, "");
      if (page) pageType(data, name);
      if (name.endsWith("Review") && data.reviews.length < MAX_REVIEWS) {
        const text = typeof obj.reviewBody === "string" ? obj.reviewBody : obj.description;
        if (typeof text === "string" && text) data.reviews.push(text);
      }
    }
    // Reviews can be nested in products. A related item does not declare the page's type.
    for (const key of Object.keys(obj)) {
      if (key !== "@context") visit(obj[key], depth + 1, page && (key === "@graph" || key === "mainEntity"));
    }
  }
  try { visit(JSON.parse(source), 0, true); } catch { /* Ignore invalid metadata. */ }
  cached.set(script, { source, data });
  return data;
}

/** Share the walk between review detection and page classification. Keep a
 * bounded amount of work on pages with large embedded product catalogues. */
export function structuredData(doc: Document): Declarations {
  const data: Declarations = { forum: false, article: false, reviews: [] };
  let remaining = 1_000_000;
  for (const script of doc.querySelectorAll('script[type="application/ld+json" i]')) {
    const source = script.textContent;
    if (!source || source.length > remaining) continue;
    remaining -= source.length;
    const part = parse(script, source);
    data.forum ||= part.forum;
    data.article ||= part.article;
    if (part.reviews.length) data.reviews.push(...part.reviews.slice(0, MAX_REVIEWS - data.reviews.length));
  }
  return data;
}

export function pageDeclarations(doc: Document): Declarations {
  const data = structuredData(doc);
  for (const el of doc.querySelectorAll("[itemtype]")) {
    for (const type of (attr(el, "itemtype") ?? "").split(/\s+/)) {
      const name = /^https?:\/\/schema\.org\/(\w+)\/?$/.exec(type)?.[1];
      if (name) pageType(data, name);
    }
  }
  return data;
}
