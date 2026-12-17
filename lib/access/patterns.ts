// lib/access/patterns.ts — the match patterns Anagram asks for, and what they cover.
//
// Website access is optional. Native Messaging needs no host pattern.
// Persistent grants come from the user, one site at a time or all at once.
// activeTab permits one-off analysis. The origin and registration rules are
// tested without a browser in test/node/accessPatterns.test.ts.
//
// Match patterns carry no port: `http://localhost/*` is every port on that host, which is
// what a dev server on `localhost:3000` gets from an all-sites grant.

import { MatchPattern } from "@webext-core/match-patterns";

/** Optional, and what "all sites" means: every http(s) page, granted in one click. */
export const ALL_SITES = ["https://*/*", "http://*/*"];

/**
 * Hosts no extension may run on, so asking for them would open a prompt that buys the
 * user nothing. The browsers' own pages are excluded by their scheme already; these are
 * ordinary https pages that the browser guards all the same.
 */
const OFF_LIMITS = new Set([
  "chromewebstore.google.com",
  "chrome.google.com", // where the store used to live
  "addons.mozilla.org",
]);

/** A pasted page address or bare hostname from either of the website forms. */
export function websiteAddress(input: string): URL | null {
  const address = input.trim();
  if (!address || /^[/?#]/.test(address) || address.includes("\\") || /[\t\r\n]/.test(address)) return null;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    // Chromium can accept spaces and wildcards in the authority and serialize them
    // as %20 and %2A. Check the parsed host, leaving a pasted article's path alone.
    const host = url.hostname;
    if (host.startsWith("[")) return url; // Valid IPv6 rule. sitePattern excludes it from grants.
    if (!/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/i.test(host)) return null;
    return url;
  } catch { return null; }
}

/**
 * The origin pattern that covers a tab's page, or null when this is not a page access can
 * be asked for: an extension page, a `file:` URL (a separate switch in the browser's own
 * UI that a prompt cannot grant), a browser page, or an IPv6 literal — match patterns
 * cannot spell one. The hostname comes out of `URL`, so an internationalised domain is
 * already in the punycode form the browser compares against.
 */
export function sitePattern(url: string | undefined | null): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (!/^[a-z0-9._-]+$/.test(host) || OFF_LIMITS.has(host)) return null;
  return `${u.protocol}//${host}/*`;
}

/** Is this one of the patterns that stand for "all sites"? */
export function isAllSitesPattern(pattern: string): boolean {
  return pattern === "<all_urls>" || ALL_SITES.includes(pattern);
}

/**
 * The origins a content script may be registered on: everything the user has granted,
 * each of them once. No required host patterns need to be subtracted from this list.
 */
export function browsingOrigins(origins: readonly string[] | undefined): string[] {
  return [...new Set((origins ?? []).flatMap((origin) =>
    (origin === "<all_urls>" || origin === "*://*/*") ? ALL_SITES : /^(?:https?|\*):\/\//.test(origin) ? [origin] : [],
  ))];
}

/** Granted access, as the popup, options and onboarding pages talk about it. */
export interface AccessSummary {
  /** Every http(s) site — the one-click grant. */
  all: boolean;
  /** The individually granted origin patterns. */
  sites: string[];
}

export function summarize(origins: readonly string[] | undefined): AccessSummary {
  const granted = browsingOrigins(origins);
  const all = ALL_SITES.every((pattern) => granted.includes(pattern));
  return {
    all,
    sites: all ? granted.filter((o) => !isAllSitesPattern(o)) : granted,
  };
}

/** Check the parsed hostname. Common site grants are a single lookup, even
 *  when a user has saved many sites. Let WebExt Core handle other match
 *  patterns the browser can return, such as subdomain wildcards. */
export function matcher(patterns: readonly string[]): (address: string | undefined) => boolean {
  const sites = new Set<string>();
  const other: MatchPattern[] = [];
  for (const pattern of patterns) {
    if (/^https?:\/\/(?:\*|[a-z0-9._-]+)\/\*$/.test(pattern)) {
      sites.add(pattern);
    } else if (pattern === "<all_urls>" || pattern.startsWith("file:///") ||
      /^(?:https?|\*):\/\/(?:\*|(?:\*\.)?[a-z0-9._-]+)\//.test(pattern)) {
      try { other.push(new MatchPattern(pattern)); } catch { /* Unusable grant. */ }
    }
  }
  return address => {
    const url = address && URL.parse(address);
    if (!url || !["http:", "https:", "file:"].includes(url.protocol)) return false;
    return sites.has(`${url.protocol}//${url.hostname}/*`) || sites.has(`${url.protocol}//*/*`) ||
      other.some(pattern => pattern.includes(url.href));
  };
}

/** Does any of these patterns cover this URL? */
export function matchesAny(patterns: readonly string[], url: string | undefined): boolean {
  return matcher(patterns)(url);
}
