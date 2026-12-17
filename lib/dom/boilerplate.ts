// lib/dom/boilerplate.ts — page-chrome / boilerplate filter.
//
// Inspired by the extraction heuristics of trafilatura / resiliparse / Mozilla
// Readability, adapted to a constraint those tools don't have: we must keep LIVE
// DOM references for in-place rendering, so we cannot run an extractor over a
// serialized copy of the page. Instead we apply their strongest, safest signals
// (landmark roles, sectioning tags, class/id tokens) as subtree skips during the
// walk. The 50-word floor and the link-density barrier do the rest.
//
// Deliberately conservative: user-generated content (comments, chat, reviews) is
// exactly what an AI detector must cover, so nothing here matches "comment",
// "sidebar-content" or other patterns that real prose commonly lives in. Where
// trafilatura discards on a bare token ("social", "related"), we require the
// COMPOUND form ("social-share", "related-articles") — a paper's
// `<section class="related-work">` is content, not chrome.
import { domProperty, query, queryAll, attr, matches, closest } from "./element";
import { CONSENT_BANNER_SELECTORS } from "./consentBanners";
import { keptUntilChanged } from "./kept";
import { INLINE_FALLBACK_TAGS, tagOf } from "./tags";
import { registrableDomain } from "../publicSuffixes";

/** Landmark roles that are page chrome by definition. NOT "tablist": Bootstrap-style
 *  accordions put role="tablist" on the container that holds every panel's CONTENT
 *  (EUR-Lex wraps whole regulations that way) — only the tab labels (role="tab") are
 *  chrome. */
const CHROME_ROLES = new Set([
  "navigation", "banner", "contentinfo", "menu", "menubar", "toolbar",
  "tree", "directory", "tab", "search", "searchbox", "slider",
  "scrollbar", "progressbar", "switch",
  // Landmark for asides/widgets; live-region roles are toasts and counters.
  "complementary", "alert", "status",
]);

/**
 * A tab is the LABEL of a panel, and a label holds no panel, heading or paragraph. Bootstrap
 * and Drupal accordions put role="tab" on the ITEM — its header and its panel together
 * (PSE&G's rebate pages) — and carousels on each whole slide; read as tab labels, every panel
 * went unread with them.
 */
const NOT_A_TAB_LABEL = '[role="tabpanel"],p,li,blockquote,h1,h2,h3,h4,h5,h6';

/**
 * The components an AMP page draws around its article, by their tag names: the consent
 * prompt, notification bars, the sidebar, the app and push banners, and the ad, embed and
 * share slots (amp.dev's component catalogue, "Ads & analytics", "Presentation" and "Dynamic
 * content"). The runtime gives amp-sidebar `role="menu"` and amp-user-notification
 * `role="alert"`, which were skipped already; it gives amp-consent's prompt no role at all,
 * and the prompt holds a paragraph of consent text.
 */
const AMP_CHROME_TAGS = new Set([
  "AMP-CONSENT", "AMP-USER-NOTIFICATION", "AMP-SIDEBAR", "AMP-APP-BANNER",
  "AMP-WEB-PUSH-WIDGET", "AMP-STICKY-AD", "AMP-AD", "AMP-EMBED", "AMP-AUTO-ADS",
  "AMP-SOCIAL-SHARE", "AMP-SUBSCRIPTIONS-DIALOG",
]);

/** Containers a site-wide hint must never exclude (a `notranslate` <body> is a
 *  translation opt-out, not "no prose here"). */
const PAGE_LEVEL_TAGS = new Set(["BODY", "HTML", "MAIN", "ARTICLE"]);

/** Sectioning and landmark content: what an application SHELL holds and a widget does
 *  not. A brand name, a code sample or a date picker contains no <main> and no feed. */
const SECTIONING_SELECTOR =
  'main,article,section,[role="main"],[role="article"],[role="feed"],[role="region"]';

/** With no landmark anywhere on the page, a shell is still the box that holds most of
 *  it — this share of the document's elements. */
const SHELL_ELEMENT_SHARE = 0.5;

/**
 * Is this the page's own shell rather than something inside it? Mastodon's
 * web client is `<body> → <div id="mastodon" class="notranslate app-holder"> → … →
 * <main> → … → <article>`: taking that attribute at face value made every status on
 * every Mastodon instance unreachable (16 silent `<article>`s on a profile, 12 on
 * /explore, no unit anywhere). On a shell the attribute says "do not machine-translate
 * this application"; on the small things it says "this is not prose". The <form> rule
 * below asks the same question for the same reason: ASP.NET WebForms wraps a whole site in
 * one `<form runat="server">`, and a page is not a sign-up box.
 */
function isShell(el: Element): boolean {
  if (query(el, SECTIONING_SELECTOR) !== null) return true;
  const body = domProperty(el, "ownerDocument")?.body ?? null;
  if (!body || el === body || !body.contains(el)) return false;
  const total = body.getElementsByTagName("*").length;
  return total > 0 && el.getElementsByTagName("*").length >= total * SHELL_ELEMENT_SHARE;
}

/**
 * `translate="no"` / `.notranslate` honoured only below page level, only on things
 * smaller than the page, and only on boxes of their own: on a code block or a widget it
 * means "not prose"; on <body> or on an application shell it just opts out of machine
 * translation and would otherwise blank the whole site. In the middle of a line it marks a
 * WORD of the sentence — a brand name, the code literal Sphinx sets in the sentences of
 * Python's, Django's and Flask's docs (`code.docutils.literal.notranslate`) — which is not
 * for translating but is read: left out, it holed the sentence the model reads, and a
 * 76-word paragraph counted 73 and fell under the floor. The attribute test comes first —
 * the other tests touch the DOM and the layout, and all but a handful of elements never
 * carry the attribute at all.
 */
export function isNoTranslate(el: Element): boolean {
  if (attr(el, "translate") !== "no" && !matches(el, ".notranslate")) return false;
  const tag = tagOf(el);
  if (PAGE_LEVEL_TAGS.has(tag) || attr(el, "role") === "main") return false;
  const display = domProperty(el, "ownerDocument").defaultView?.getComputedStyle(el).display ?? "";
  if (display === "" ? INLINE_FALLBACK_TAGS.has(tag) : display.startsWith("inline")) return false;
  return !isShell(el);
}

/**
 * Class/id token patterns that mark unambiguous chrome. Each entry matches as a
 * WHOLE TOKEN (delimited by ^ $ or [-_ ]) so "subscription-article" style names
 * don't trip it. Grouped by origin:
 */
export const CHROME_TOKEN_PATTERNS: string[] = [
  // consent / paywall / promo (original set)
  "cookies?", "consent", "gdpr", "paywall", "subscribe", "subscription",
  "newsletter", "advert", "advertisement", "adsense", "sponsor", "sponsored",
  "promo",
  // the legal fine print a site sets under its text or its offer: Samsung's
  // `common-bottom-disclaimer`, a bank's `div.disclaimer`, a pricing disclaimer — and a box
  // whose name ENDS in "legal", the thing it is (Mailchimp's `copy-legal` footnotes under its
  // prices, Steam's `game_area_legal` licence terms), or that is legal text by name; never a
  // bare or leading "legal", which a law firm's `legal-services` is too, nor the block
  // editor's `has-legal-font-size`, a size a university's own tuition notes are set in
  "disclaimers?", "fine[-_]?print",
  "[a-z\\d]+[-_]{1,2}legal(?=\\s|$)", "legal[-_]?(?:text|copy|notices?|notes?|info|lines?|small|footer)",
  // structural navigation (original set)
  "breadcrumbs?", "pagination", "pager", "skip[-_]?link",
  "site[-_]?(?:nav|header|footer)",
  // trafilatura: sharing chrome — compound "social-*", standalone share verbs
  "share", "sharing", "sharedaddy", "syndication",
  "social[-_]?(?:share|links?|icons?|media|buttons?|bar)",
  // trafilatura: related/recommended widgets — compound forms only
  "related[-_]?(?:articles?|posts?|stories|links?|content|news|items?|cards?|resources?|reading|guides?|videos?|entries)",
  "recommended[-_]?(?:articles?|posts?|stories|reads?|for[-_]?you)",
  "read[-_]?next", "also[-_]?read", "more[-_]?from", "more[-_]?like[-_]?this", "more[-_]?stories",
  "you[-_]?(?:may|might)[-_]?(?:also[-_]?)?(?:like|enjoy)",
  "trending[-_]?(?:now|topics?|posts?|articles?|stories)",
  "popular[-_]?(?:posts?|articles?|stories|topics?)",
  "most[-_]?(?:read|popular|viewed|shared)",
  // content-recommendation ad networks (vendor names — always widgets)
  "outbrain", "taboola", "mgid", "revcontent",
  // and the related-posts plugin that names its box after itself (YARPP)
  "yarpp",
  // article metadata rows (bylines/dates render as text but are not prose)
  "byline", "dateline", "post[-_]?meta", "entry[-_]?meta", "article[-_]?meta",
  // the author's bio box beside or under the text — compound forms only, so a box of the
  // paper's authors that holds the paper (JMIR's `authors-container`) is no bio; BEM names
  // count too, with one element between (`author__bio`, `author-row__bio`, `author_desc`)
  "author(?:[-_]{1,2}[a-z]+)?[-_]{0,2}(?:bio|box|info|card|profile|about|details|desc|description|block|section|wrap|wrapper|footer)",
  "about[-_]?(?:the[-_]?)?authors?", "bio[-_]?(?:box|card|block)",
  // site furniture. (No bare "toc": Wikipedia's <body> carries utility classes
  // like "vector-toc-pinned-clientpref-1" — a delimited "toc" token nuked the
  // whole page. TOC boxes are link lists; the link-density barrier owns them.)
  "masthead", "colophon", "copyright", "site[-_]?index",
  "skip[-_]?to", "back[-_]?to[-_]?top", "toolbar", "menubar",
  // auth / search chrome — compound so "how to register" prose sections survive
  "(?:login|log[-_]?in|signin|sign[-_]?in|signup|sign[-_]?up|register)[-_]?(?:form|box|modal|panel|prompt|banner|wall|overlay|popup)",
  "search[-_]?(?:box|form|bar|field)",
  "rss", "print[-_]?only",
];

const CHROME_TOKEN_RE = new RegExp(
  `(?:^|[\\s_-])(?:${CHROME_TOKEN_PATTERNS.join("|")})(?:[\\s_-]|$)`,
  "i",
);

/**
 * A name that says where a skip link LANDS, not that it is one. Gemini wraps every
 * conversation in `<div id="xap-skip-link-target" class="main-content">`; the `skip-link`
 * token read that id as the "Skip to content" link itself and the whole app was taken for
 * chrome — not a chip on any conversation. Such a name is dropped before the tokens are
 * looked for, so whatever else the element is called still counts.
 */
export const SKIP_DESTINATION_RE = /\S*skip[-_]?(?:link|to|nav)\S*[-_](?:target|destination|anchor)\S*/gi;

/**
 * An id that says WHERE an element stands, not WHAT it is. PostgreSQL names its section on
 * the locking clause `SQL-FOR-UPDATE-SHARE` and links to it from the text above; Sphinx names
 * a section after its heading and points the heading's own ¶ link at it (`section#cookies` in
 * Flask's docs); Consumer Reports continues an article in
 * `div#more-on-car-repair-maintenance-related-articles-text`. Taken for component names, the
 * `share`, `cookies` and `related-articles` in them made each a share bar, a cookie banner or
 * a box of links, and the section went unread. An id some link on the page points at is an
 * anchor, and one of more than four parts is a slug — of a heading, or of the path through a
 * template: neither is looked in for chrome words. Class names are the component vocabulary
 * and always count, and so does a short id nothing links to (`share-buttons`).
 */
const MAX_ID_PARTS = 4;

function namesAPlace(el: Element, id: string): boolean {
  if (id.split(/[-_]+/).filter(Boolean).length > MAX_ID_PARTS) return true;
  return domProperty(el, "ownerDocument").querySelector(`a[href$="#${CSS.escape(id)}"]`) !== null;
}

/**
 * The names isBoilerplate looks in for chrome words: the classes, and the id where it is a
 * name at all. Exported so the page diagnostics blame the name the filter really read.
 */
export function chromeNames(el: Element): string {
  const cls = attr(el, "class") ?? "";
  let id = attr(el, "id") ?? "";
  // The page-wide question is asked only of an id that would count against the element.
  if (id && (CHROME_TOKEN_RE.test(id) || REPLY_FORM_TOKEN_RE.test(id)) && namesAPlace(el, id)) id = "";
  return `${id} ${cls}`.slice(0, 256);
}

/**
 * A term the post is filed under, written on the post's own wrapper. WordPress' post_class()
 * gives a post `category-<slug>` and `tag-<slug>` for every category and tag it has, beside
 * `type-`, `status-` and `format-` for its kind (wp-includes/post-template.php), and Ghost's
 * post_class writes `tag-<slug>` the same way. So a blog that files its issues under
 * "Newsletter", marks paid posts "Sponsored" or tags a recipe "cookies" had those posts taken
 * for a newsletter box, an advert or a cookie banner, whole. A term says what the post is
 * about, never what the box is: these names are dropped before the tokens are looked for.
 */
const TAXONOMY_TERM_RE = /(^|\s)(?:category|tag|type|status|format)-\S*/gi;

/**
 * An element that holds more than this share of the page's text is the page, whatever it is
 * called — except on a page too short for shares to mean anything. Adapted from Unclutter
 * (https://github.com/lindylearn/unclutter, AGPL-3.0, © the Unclutter authors), whose
 * `mainContentFractionThreshold` and `mainContentMinLength` (textContainer.ts) guard its
 * own class-name filter the same way. It catches what no prefix can: WordPress names the
 * terms of any other taxonomy `<taxonomy>-<slug>`, so an issue in a "Newsletter" series is
 * `series-newsletter`.
 */
const PAGE_TEXT_SHARE = 0.4;
const PAGE_TEXT_MIN_CHARS = 500;

/** The page's text size in characters, measured the first time a walk needs it. */
export type PageTextSize = () => number;

export function pageTextSize(doc: Document = document): PageTextSize {
  let chars: number | null = null;
  return () => (chars ??= doc.body ? textChars(doc.body) : 0);
}

/** Characters that are not spaces, script, style or markup kept as text. */
function textChars(el: Element): number {
  let n = nonSpaceChars(domProperty(el, "textContent") ?? "");
  for (const machine of queryAll(el, "script,style,noscript")) n -= nonSpaceChars(machine.textContent ?? "");
  return n;
}

function nonSpaceChars(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 32 && c !== 160) n++;
  }
  return n;
}

function holdsMostOfPage(el: Element, page: PageTextSize): boolean {
  const body = domProperty(el, "ownerDocument").body;
  if (!body || !body.contains(el)) return false;
  const mine = textChars(el);
  // Under this it is under the share of every page long enough to be asked.
  if (mine <= PAGE_TEXT_MIN_CHARS * PAGE_TEXT_SHARE) return false;
  const total = page();
  return total >= PAGE_TEXT_MIN_CHARS && mine > total * PAGE_TEXT_SHARE;
}

/**
 * The name of a page's footer as a whole class token or id — `footer`, `site-footer`,
 * `pg-footer`, `footer-wrapper`, `FooterContainer` — written on a <div> or a <section> where
 * the page has no <footer> element. Project Gutenberg's licence (`section#pg-footer`), a
 * blog's `div#footer` of text widgets, a bank's `div#footer-content` of risk notices were
 * read. A component's own footer (`card__footer`, `banner__footer`, `section-footer`) and
 * Weebly's content box (`wsite-not-footer`) are not the page's.
 */
const PAGE_FOOTER_NAME_RE =
  /^(?:(?:page|site|global|main|region|pg|bottom)[-_]?)?footer(?:[-_]?(?:wrapper|container|content|inner|area|section|region|block|bottom|main))?$/i;

function namesPageFooter(el: Element): boolean {
  const id = attr(el, "id");
  if (id && PAGE_FOOTER_NAME_RE.test(id)) return true;
  const cls = attr(el, "class");
  if (!cls || !/footer/i.test(cls)) return false;
  return cls.split(/\s+/).some((name) => PAGE_FOOTER_NAME_RE.test(name));
}

/** Where a page declares its main text. */
const MAIN_TEXT_SELECTOR = 'main,article,[role="main"],[role="article"]';

/**
 * A form that holds most of the page's text, with no main text declared anywhere else, is
 * the page: osCommerce and Zen Cart set the whole product page — name, price, description —
 * in the add-to-cart form (`form[name=cart_quantity]`), whose one field is the quantity, and
 * the description went unread as the text of a widget. A sign-up box or a job application
 * holds its own fields and some consent text, never the page the reader came for.
 */
function holdsThePage(el: Element, page: PageTextSize): boolean {
  if (!holdsMostOfPage(el, page)) return false;
  for (const main of domProperty(el, "ownerDocument").querySelectorAll(MAIN_TEXT_SELECTOR)) if (!Node.prototype.contains.call(el, main) && !Node.prototype.contains.call(main, el)) return false;
  return true;
}

/**
 * The element calls ITSELF the page's main content — as a whole class token or as its id,
 * never as part of a longer name ("main-content-share" is a share bar). That is a <main>
 * written as a <div>, and like <main> it is never chrome on the strength of a token.
 */
export const MAIN_CONTENT_NAME_RE = /^(?:main[-_]?content|content[-_]?main|primary[-_]?content|page[-_]?content)$/i;

/**
 * The reply FORM is chrome; the comments are not — they are exactly the user-generated text
 * a detector must read. WordPress' `#respond` convention gave these two tokens their
 * meaning, but 博客园 (cnblogs) wraps its comment LIST in boxes that carry `comment_form`
 * as well, and every comment on the page went with them. So the token alone no longer
 * decides: see `isReplyForm`.
 */
export const REPLY_FORM_TOKEN_RE = /(?:^|[\s_-])(?:comment[-_]?form|respond)(?:[\s_-]|$)/i;

/** Controls a reader types into or chooses from — what makes a box a form to fill in.
 *  Hidden inputs are bookkeeping (a CSRF token sits in every kind of box). */
const FORM_CONTROL_SELECTOR = "textarea,select,input:not([type=hidden])";

/** Boxes of one kind side by side that make a LIST rather than the fields of a form. */
const LIST_ITEM_MIN = 3;
/** Under this a box is a label, a button or a field, never somebody's comment. */
const LIST_ITEM_MIN_CHARS = 20;

/**
 * Does this box hold a LIST — several sibling boxes of one tag and one class, each with text
 * in it? Every comment comes off one template, while the fields of a reply form each carry
 * their own class (`comment-form-author`, `comment-form-email`, `comment-form-url`), so this
 * never matches the form it is meant to spare. Two levels, because the list usually sits in
 * a wrapper of its own inside the box that carries the token.
 */
function holdsAList(el: Element, depth = 2): boolean {
  const kinds = new Map<string, number>();
  for (const child of domProperty(el, "children")) {
    if ((child.textContent ?? "").trim().length >= LIST_ITEM_MIN_CHARS) {
      const kind = `${child.nodeName}.${attr(child, "class") ?? ""}`;
      const seen = (kinds.get(kind) ?? 0) + 1;
      if (seen >= LIST_ITEM_MIN) return true;
      kinds.set(kind, seen);
    }
    if (depth > 1 && holdsAList(child, depth - 1)) return true;
  }
  return false;
}

/**
 * A forum's list of SITE NOTICES, set over every page: XenForo's `ul.notices`, vBulletin's
 * `ul#notices` and `form#notices > ol` — "If this is your first visit, be sure to check out the
 * FAQ", "Please be sure to read the rules", a scam alert, a meetup. Each notice is a paragraph
 * of the forum's staff above whatever thread is open, and at a minimum length of 50 words each
 * was read beside the posts. Named `notices`, as a whole token, and a list: a box of that name
 * that holds no list is a theme's call-out in the text (Hugo's `div.notices`).
 */
const NOTICES_NAME_RE = /(?:^|\s)notices(?:\s|$)/i;

/** Is this a forum's list of site notices (see above)? Exported for the page diagnostics. */
export function siteNotices(el: Element): boolean {
  if (!NOTICES_NAME_RE.test(chromeNames(el))) return false;
  const tag = tagOf(el);
  if (tag === "UL" || tag === "OL") return true;
  // A box around the list (vBulletin's form, with its hidden fields beside the <ol>).
  let list = false;
  for (const child of domProperty(el, "children")) {
    const t = tagOf(child);
    if (t === "UL" || t === "OL") list = true;
    else if (t === "P") return false;
  }
  return list;
}

/** A box carrying a reply-form token is the form itself only when there is something in it
 *  to type in, and when it is not the list of comments (or the box around both). */
function isReplyForm(el: Element): boolean {
  if (query(el, `${FORM_CONTROL_SELECTOR},form`) === null) return false;
  return !holdsAList(el);
}

/**
 * Cookie banners whose platform names them after itself: Cookiebot's #CybotCookiebotDialog,
 * Didomi's #didomi-host, iubenda's #iubenda-cs-banner say nothing a class token could catch,
 * and every one of them holds a paragraph of consent text long enough to be scored.
 * (lib/dom/consentBanners.ts has the list.) Found ONCE per walk rather than asked of every
 * element: the ids are looked up directly, and the rest go into one querySelectorAll. On a
 * 140,000-element page that is 15 ms beside a 540 ms walk; the whole list as one selector
 * took 40, most of it matching every element against thirty ids.
 */
const CONSENT_SELECTOR = CONSENT_BANNER_SELECTORS.join(",");
const CONSENT_IDS = CONSENT_BANNER_SELECTORS.filter((s) => /^#[\w-]+$/.test(s)).map((s) => s.slice(1));
const CONSENT_OTHERS = CONSENT_BANNER_SELECTORS.filter((s) => !/^#[\w-]+$/.test(s)).join(",");

/** The consent banners in or around `root`, for a walk to skip — or, given a shadow root the
 *  walk has just descended into, the ones inside it, added to `found`: a platform that draws
 *  its banner in a shadow root of its own is out of reach of any lookup over the page. */
export function findConsentBanners(root: Element | ShadowRoot, found = new Set<Element>()): Set<Element> {
  for (const el of queryAll(root, CONSENT_OTHERS)) found.add(el);
  const byId = root instanceof ShadowRoot ? root : domProperty(root, "ownerDocument");
  for (const id of CONSENT_IDS) {
    const el = byId.getElementById(id);
    if (el) found.add(el);
  }
  // Over the whole page, as the ids are: a re-scan of the box's second tab holds no list.
  const lists = byId === globalThis.document ? keptVendorLists() : vendorLists(byId);
  for (const list of lists) {
    const box = consentBoxAround(list);
    if (box) found.add(box);
  }
  return found;
}

/** Links that may be a third party's privacy or cookie policy, by where they point. */
const VENDOR_LINK_SELECTOR = 'a[href*="privacy" i],a[href*="cookie" i]';
/** Items of one list, each linking a different site's policy, that make it a list of vendors. */
const VENDOR_LIST_MIN = 5;
/** How far above the list of vendors the controls that give or refuse consent may stand. */
const CONSENT_BOX_LEVELS = 8;
/** What those controls say: "Allow all", "Don't allow these partners", "Got it", "Reject all",
 *  "Save my preferences"; in Chinese 全部接受, 拒绝, 我同意, 知道了, 保存设置, 确认选择. */
const CONSENT_CONTROL_RE =
  /^(?:accept|allow|agree|reject|decline|refuse|deny|disallow|got it|i agree|i accept|don.?t allow|save (?:my )?(?:settings|preferences|choices)|confirm (?:my )?(?:choices|selection))\b|^(?:我|全部|所有)?(?:不?接受|不?同意|允[许許]|拒[绝絕])|^我?知道了|^(?:保存|储存|儲存)(?:我的)?(?:设置|設定|偏好|选择|選擇)|^(?:确认|確認)(?:我的)?(?:选择|選擇)/i;
const CONSENT_CONTROL_SELECTOR = 'button,[role="button"],input[type="button"],input[type="submit"]';
/** What holds the page itself, which no consent box ever does. */
const PAGE_ITSELF_SELECTOR = 'main,article,[role="main"],h1';

/**
 * Lists whose items link to the privacy policies of at least five DIFFERENT outside sites:
 * the vendors a consent box asks permission for. The Daily Mail's own box (`div.mol-ads-cmp`)
 * names 900 of them, each "Privacy policy" linked to that company's site, and no platform's
 * name is on it for CONSENT_BANNER_SELECTORS to find — nor can a `cmp` in a name say it,
 * because Adobe's AEM calls every component on a page `cmp-…`.
 */
function vendorLists(root: Document | ShadowRoot): Element[] {
  const doc = root instanceof ShadowRoot ? root.ownerDocument : root;
  const own = registrableDomain(doc.defaultView?.location.hostname ?? "");
  const byList = new Map<Element, Set<string>>();
  for (const a of root.querySelectorAll<HTMLAnchorElement>(VENDOR_LINK_SELECTOR)) {
    const list = a.closest("li")?.parentElement;
    if (!list) continue;
    let host: string;
    try {
      host = registrableDomain(new URL(a.href).hostname);
    } catch {
      continue;
    }
    if (!host || host === own) continue;
    let hosts = byList.get(list);
    if (!hosts) byList.set(list, (hosts = new Set()));
    hosts.add(host);
  }
  return [...byList].filter(([, hosts]) => hosts.size >= VENDOR_LIST_MIN).map(([list]) => list);
}

/** The document's lists of vendors, kept until it changes (lib/dom/kept.ts): every walk asks,
 *  a drain walks several roots in a row, and the answer reads every link of the page. */
const keptVendorLists = keptUntilChanged(() => vendorLists(document));

/** The box around a list of vendors that also holds the controls that give or refuse
 *  consent — the whole consent box, its explanations included — or null: a list of policies
 *  in an article about privacy has no "Allow all" beside it. Never the page's own body. */
function consentBoxAround(list: Element): Element | null {
  let at = list.parentElement;
  for (let up = 0; at && up < CONSENT_BOX_LEVELS; up++, at = at.parentElement) {
    if (PAGE_LEVEL_TAGS.has(tagOf(at)) || matches(at, PAGE_ITSELF_SELECTOR) || query(at, PAGE_ITSELF_SELECTOR)) return null;
    // (Not "most of the page's text": a list of 900 vendors is.)
    if (holdsConsentControl(at)) return at;
  }
  return null;
}

function holdsConsentControl(box: Element): boolean {
  if (query(box, 'input[name*="consent" i]')) return true;
  for (const control of queryAll(box, CONSENT_CONTROL_SELECTOR)) {
    const label = (control instanceof HTMLInputElement ? control.value : (control.textContent ?? "")).replace(/\s+/g, " ").trim();
    if (label.length <= 40 && CONSENT_CONTROL_RE.test(label)) return true;
  }
  return false;
}

/** Is this one element a consent banner? For single questions — a re-scan root's ancestors,
 *  the page diagnostics — where a lookup over the whole page would be the wrong price. */
export function isConsentBanner(el: Element): boolean {
  return matches(el, CONSENT_SELECTOR);
}

/** A line of text this long beside a box is the text the box stands in. */
const BESIDE_TEXT_CHARS = 40;

/** The words of a text, lower case, one space between them: what a pull quote repeats. */
function wordsOf(text: string): string {
  return ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

/** A sibling of a box that is running text: a line of it, a paragraph, a line break, or a
 *  phrase element — the tags a browser lays out inline, and custom elements, which are
 *  inline until a stylesheet says otherwise. */
function runningText(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? "").trim().length >= BESIDE_TEXT_CHARS;
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const tag = tagOf(node);
  if (tag === "BR") return true;
  if (tag !== "P" && !INLINE_FALLBACK_TAGS.has(tag) && !tag.includes("-")) return false;
  return (node.textContent ?? "").trim().length >= BESIDE_TEXT_CHARS;
}

/** Prose of its own: a paragraph, a quotation, a caption or an item with this much text
 *  outside links. A teaser's excerpt runs to a line and a "Read more". */
const ASIDE_PROSE_CHARS = 120;
const ASIDE_PROSE_BLOCKS = "p,blockquote,figcaption,li,dd";
/** What holds the page itself: its title, its main region. */
const PAGE_BODY_SELECTOR = 'h1,main,[role="main"]';

function holdsProse(el: Element): boolean {
  let seen = 0;
  for (const block of queryAll(el, ASIDE_PROSE_BLOCKS)) {
    if (++seen > 40) break;
    let chars = (block.textContent ?? "").trim().length;
    for (const a of block.querySelectorAll("a")) chars -= (a.textContent ?? "").trim().length;
    if (chars >= ASIDE_PROSE_CHARS) return true;
  }
  return false;
}

/** The aside stands IN the text rather than beside it (see asideApart). */
function inTheText(el: Element): boolean {
  const cs = domProperty(el, "ownerDocument").defaultView?.getComputedStyle(el) ?? null;
  if (cs && ((cs.cssFloat !== "none" && cs.cssFloat !== "") || cs.position === "absolute" || cs.position === "fixed" || cs.position === "sticky")) return false;
  // Teaser cards of other articles, however they stand, are no note on this one.
  if (query(el, "article") !== null || !holdsProse(el)) return false;
  let box = el;
  while (box.parentElement && tagOf(box.parentElement) === "DIV" && holdsOnly(box.parentElement, box)) box = box.parentElement;
  const around = box.parentElement;
  let beside = false;
  for (let n = around?.firstChild ?? null; n && !beside; n = domProperty(n, "nextSibling")) if (n !== box) beside = runningText(n);
  if (!beside || !around) return false;
  // A pull quote says again what the text around it says.
  const own = wordsOf(domProperty(el, "textContent") ?? "");
  const text = wordsOf(around.textContent ?? "");
  return text.indexOf(own) === text.lastIndexOf(own);
}

/**
 * An <aside> is a sidebar, a pull quote, a signature under a forum post, a box of related
 * articles: set APART from the text, and never read (a pull quote repeats a sentence of the
 * article, and would put a second chip on it). But the element is also what writers and
 * forum software reach for inside the text: garnix sets a callout — a heading and three
 * paragraphs of the article — between two paragraphs in an <aside>, XenForo sets the post a
 * reply quotes in `div.bbCodeQuote > aside` in the middle of the reply. So an aside is read
 * where it stands IN the text — running text beside it (through wrappers that hold nothing
 * but it), not floated or positioned beside it — and holds prose of its own, not the words
 * around it again, nor teasers of other articles. And one that holds most of the page, its
 * title or main region with it, is the page: fermyon.com never closes the <aside> of its
 * announcement banner, and the article after it went unread with it.
 */
export function asideApart(el: Element, page: PageTextSize = pageTextSize(domProperty(el, "ownerDocument"))): boolean {
  if (inTheText(el)) return false;
  return !(query(el, PAGE_BODY_SELECTOR) !== null && holdsMostOfPage(el, page));
}

/** `parent` holds `child` and nothing else: no other element, no text. */
function holdsOnly(parent: Element, child: Element): boolean {
  if (domProperty(parent, "childElementCount") !== 1) return false;
  for (let n = domProperty(parent, "firstChild"); n; n = domProperty(n, "nextSibling")) if (n !== child && n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "") return false;
  return true;
}

/**
 * True if this element is page chrome whose subtree should not be scored.
 * Called once per element during a walk — must stay cheap. A walk passes one `page` for all
 * its questions, so the page is measured at most once.
 */
export function isBoilerplate(el: Element, page: PageTextSize = pageTextSize(domProperty(el, "ownerDocument"))): boolean {
  const tag = tagOf(el); // XHTML documents report lowercase

  // Page-level containers are NEVER chrome, whatever utility classes a skin
  // piles onto them (Wikipedia's body carries "…-toc-pinned-…" etc). Matching
  // one of these on a token would exclude the entire page.
  if (tag === "BODY" || tag === "HTML" || tag === "MAIN" || tag === "ARTICLE") return false;
  if (attr(el, "role") === "main") return false;

  // <nav> and chrome landmark roles: always skip.
  if (tag === "NAV") return true;
  const role = attr(el, "role");
  if (role && CHROME_ROLES.has(role) && !(role === "tab" && query(el, NOT_A_TAB_LABEL) !== null)) return true;

  // <header>/<footer>/<aside>: skip at page level. Inside an <article>/<main>
  // scope they often hold real ledes and standfirsts, so those stay.
  if (tag === "HEADER" || tag === "FOOTER") {
    if (!closest(el, "article, main, [role=main], [role=article]")) return true;
  }
  // …and so is a box that NAMES itself the page's footer (see PAGE_FOOTER_NAME_RE).
  if (namesPageFooter(el) && !closest(el, "article, main, [role=main], [role=article]") && !holdsMostOfPage(el, page)) return true;
  if (tag === "ASIDE" && asideApart(el, page)) return true;
  if (AMP_CHROME_TAGS.has(tag)) return true;

  // A <form> with something to fill in is a widget, whatever prose stands between its
  // fields: a Greenhouse job application sets a paragraph of consent text among them and
  // got a unit of its own, a newsletter box sets its pitch there. Never the page's own
  // shell (ASP.NET wraps whole sites in one <form>), nor the form a shop wraps the whole
  // product page in (holdsThePage), and the walk keeps handling contenteditable and
  // <textarea> wherever they stand.
  if (tag === "FORM" && query(el, FORM_CONTROL_SELECTOR) && !isShell(el) && !holdsThePage(el, page)) return true;

  // Strong class/id tokens (cookie banners, paywalls, ads, share bars, …).
  const cls = attr(el, "class");
  const id = attr(el, "id");
  if (cls || id) {
    const names = `${id ?? ""} ${cls ?? ""}`.slice(0, 256);
    if (names.split(/\s+/).some((name) => MAIN_CONTENT_NAME_RE.test(name))) return false;
    const hay = chromeNames(el).replace(SKIP_DESTINATION_RE, " ").replace(TAXONOMY_TERM_RE, "$1");
    if (CHROME_TOKEN_RE.test(hay) && !holdsMostOfPage(el, page)) return true;
    if (REPLY_FORM_TOKEN_RE.test(hay) && isReplyForm(el)) return true;
    if (mediaWikiFurniture(el, cls, id) !== null) return true;
  }
  if (referenceList(el) !== null) return true;
  if ((cls || id) && siteNotices(el)) return true;

  return false;
}

/**
 * The reference list of a paper served as a web page, by the names its publishing platforms
 * give it: LaTeXML's `ltx_bibliography` (arXiv's HTML papers), JATS' `ref-list` (PubMed
 * Central, and HighWire's bioRxiv and medRxiv), Springer Nature's `c-article-references`,
 * Atypon's `article-section__references` (Wiley), Elsevier's `bibliography` section on
 * ScienceDirect, and the `csl-bib-body` of every CSL processor (Pandoc, Quarto, Zotero's
 * exports); and the DPUB-ARIA role, `doc-bibliography`, where a page declares it. One
 * punctuated citation after another reads to the walk as a list of sentences, and PubMed
 * Central's and Wiley's lists merged into units of their own. Whole class tokens only.
 */
export const REFERENCE_LIST_RE =
  /(?:^|\s)(ref-list|c-article-references|article-section__references|(?:[\w-]+[_-])?bibliography|csl-bib-body)(?:\s|$)/;

/** The name that makes this element a reference list, or null (see above). */
export function referenceList(el: Element): string | null {
  if (attr(el, "role") === "doc-bibliography") return 'role="doc-bibliography"';
  const cls = attr(el, "class");
  return cls ? (REFERENCE_LIST_RE.exec(cls)?.[1] ?? null) : null;
}

/**
 * What MediaWiki writes around an article's prose that is not the article: the hatnotes
 * ("For other uses, see …"), the Notes and References lists, a bibliography set in
 * `{{refbegin}}`, and the citations its CS1/CS2 templates write into Further reading lists.
 * Class names of the read view (en.wikipedia.org serves Parsoid HTML; older wikis and
 * Fandom the legacy parser's), and the choice of what to skip follows Wikimedia's own
 * plain-text extractor, mwparserfromhtml (https://gitlab.wikimedia.org/repos/research/html-dumps,
 * MIT, © Wikimedia Foundation), which leaves out notes, references and citations. A hatnote
 * that ends in a full stop was read as the first line of the section under it, and a list of
 * references or sources merged into units of its own. Only inside a wiki's content box: a
 * `references` class means something else on other pages. Infoboxes, message boxes and
 * sidebars are not listed — the walk already reads none of them: their short cells never
 * merge with anything.
 */
export const MEDIAWIKI_FURNITURE_RE = /(?:^|\s)(hatnote|references|mw-references-wrap|refbegin)(?:\s|$)/;
const CITATION_RE = /(?:^|\s)citation(?:\s|$)/;
const CS_CITATION_RE = /(?:^|\s)cs[12](?:\s|$)/;

/** The MediaWiki class or id that makes this element furniture, or null (see above). */
export function mediaWikiFurniture(el: Element, cls = attr(el, "class"), id = attr(el, "id")): string | null {
  // Fundraising and other notices arrive asynchronously, outside the article.
  if (id === "siteNotice" && closest(el, ".mediawiki")) return id;
  if (!cls) return null;
  const hit =
    MEDIAWIKI_FURNITURE_RE.exec(cls)?.[1] ??
    (tagOf(el) === "CITE" && CITATION_RE.test(cls) && CS_CITATION_RE.test(cls) ? "citation" : null);
  return hit !== null && closest(el, ".mw-parser-output") !== null ? hit : null;
}
