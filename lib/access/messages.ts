// Validate worker messages before authorization, hashing, cache access or queueing.
import * as v from "valibot";
import { validRelease, type DetectorRelease } from "../detectorReleases";
import { safePdfSource } from "../pdf/source";
import { isCommentOrigin } from "./commentFrames";
import { sitePattern } from "./patterns";
import { CONTRACT_LIMITS, CONTRACT_VERSION } from "../contract";
import { ACTIONS } from "../messaging/protocol";
import { UI_EVENTS } from "../stats/model";
import { STATS_LIMITS, StatsWireSchema } from "../stats/wire";

export interface AccessSender {
  id?: string; url?: string; origin?: string; documentId?: string; frameId?: number; documentLifecycle?: string;
  tab?: { id?: number; url?: string; incognito?: boolean };
}
export type CallerRole = "content" | "reader" | "popup" | "options" | "onboarding" | "paste" | "stats";
export const SESSION_PORT = "anagram-document";
/** Only a request rejected before dispatch can be replayed after a new handshake. */
export const SESSION_REQUIRED = "session_required";
/** How long a document's session port has to say its session, on both sides of it: the
 *  document gives up on it, and the worker closes it, after this. */
export const SESSION_HANDSHAKE_MS = 2000;
export const SESSION_KEY = "__anagramDocumentSession";
export const ONE_PAGE_SESSION = "__anagramOnePageSession";
export const SessionSchema = v.pipe(v.string(), v.regex(/^[a-f0-9-]{36}$/));
const viewNumber = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const ScoringViewUpdate = v.strictObject({session: SessionSchema, scoringView: viewNumber});
const session = v.optional(SessionSchema);
const tabId = v.pipe(v.number(), v.integer(), v.minValue(0));
const url = v.pipe(v.string(), v.maxLength(8192), v.check((s) => {
  try { return ["http:", "https:"].includes(new URL(s).protocol); } catch { return false; }
}));
const pdfUrl = v.pipe(v.string(), v.check((s) => safePdfSource(s) !== null));
/** A comment provider's pattern (lib/access/commentFrames.ts), and nothing else: the page
 *  may not ask the worker what else is granted. */
const commentOrigin = v.pipe(v.string(), v.check(isCommentOrigin));
const { blocks: MOST_BLOCKS, text_chars: MOST_TEXT, token_texts: MOST_TOKEN_TEXTS, token_chars: MOST_CHARS, id_chars: MOST_ID } = CONTRACT_LIMITS;
const Block = v.strictObject({id:v.pipe(v.string(),v.minLength(1),v.maxLength(MOST_ID)),text:v.pipe(v.string(),v.maxLength(CONTRACT_LIMITS.fitted_text_chars)),fitted:v.optional(v.literal(true))});
export const ScoreRequestSchema = v.pipe(v.strictObject({
  v:v.literal(CONTRACT_VERSION), session:v.pipe(v.string(),v.minLength(1),v.maxLength(64)),
  priority:v.picklist(["viewport","near","background"]),
  blocks:v.pipe(v.array(Block),v.minLength(1),v.maxLength(MOST_BLOCKS)),
}),v.check((r) => r.blocks.every(b=>b.fitted || b.text.length<=MOST_TEXT) && new Set(r.blocks.map((b)=>b.id)).size === r.blocks.length, "duplicate block IDs"),
  v.check((r) => r.blocks.reduce((n,b)=>n+b.text.length,0) <= MOST_CHARS,"request too large"),
  v.check((r) => new TextEncoder().encode(JSON.stringify(r)).byteLength <= 900_000,"encoded request too large"));
const TokenTexts = v.pipe(v.array(v.pipe(v.string(),v.maxLength(MOST_TEXT))),v.minLength(1),v.maxLength(MOST_TOKEN_TEXTS),
  v.check((texts) => texts.reduce((n,t)=>n+t.length,0) <= MOST_CHARS,"request too large"));
const schema = v.variant("action",[
  v.strictObject({action:v.literal(ACTIONS.SCORE_BATCH),session,scoringView:v.optional(viewNumber),req:ScoreRequestSchema}),
  v.strictObject({action:v.literal(ACTIONS.COUNT_TOKENS),session,scoringView:v.optional(viewNumber),texts:TokenTexts}),
  v.strictObject({action:v.literal(ACTIONS.ANALYZE_TAB),tabId}),
  v.strictObject({action:v.literal(ACTIONS.ENABLE_SITE),pattern:v.pipe(url,v.check(p => sitePattern(p) === p))}),
  v.strictObject({action:v.literal(ACTIONS.OPEN_PDF_READER),session,tabId:v.optional(tabId),url:v.optional(pdfUrl)}),
  v.strictObject({action:v.literal(ACTIONS.GET_PDF_STATUS),tabId}),
  v.strictObject({action:v.literal(ACTIONS.PDF_TAB_OPENED),session,url,contentType:v.literal("application/pdf"),protocol:v.picklist(["http:","https:"]),navigationType:v.picklist(["navigate","reload","back_forward","prerender"])}),
  v.strictObject({action:v.literal(ACTIONS.PDF_PASS_ONCE),session,url:pdfUrl}),
  v.strictObject({action:v.literal(ACTIONS.PDF_REOPEN),session,url:pdfUrl}),
  v.strictObject({action:v.literal(ACTIONS.CLEAR_CACHE)}),
  v.strictObject({action:v.literal(ACTIONS.SET_CACHE_MODE),mode:v.picklist(["persistent","session"])}),
  v.strictObject({action:v.literal(ACTIONS.GET_CACHE_COUNT)}),
  v.strictObject({action:v.literal(ACTIONS.UPDATE_BADGE),session,flagged:v.pipe(v.number(),v.integer(),v.minValue(0),v.maxValue(1_000_000))}),
  v.strictObject({action:v.literal(ACTIONS.GET_TOP_HOST),session}),
  v.strictObject({action:v.literal(ACTIONS.READ_FRAME)}),
  v.strictObject({action:v.literal(ACTIONS.RESTORED_ACCESS)}),
  v.strictObject({action:v.literal(ACTIONS.GET_BACKEND_STATUS),session,probe:v.optional(v.boolean())}),
  v.strictObject({action:v.literal(ACTIONS.COMMENT_ACCESS),session,origins:v.pipe(v.array(commentOrigin),v.maxLength(8))}),
  v.strictObject({action:v.literal(ACTIONS.GET_ENGINE)}),
  v.strictObject({action:v.literal(ACTIONS.SET_ENGINE),engine:v.picklist(["native","inbrowser"]),setup:v.optional(v.picklist(["now","auto"])),tier:v.optional(v.picklist(["fp32","fp16"])),fallback:v.optional(v.boolean()),release:v.optional(v.custom<DetectorRelease>(validRelease))}),
  v.strictObject({action:v.literal(ACTIONS.DELETE_INBROWSER_MODEL)}),
  v.strictObject({action:v.literal(ACTIONS.STATS_RECORD),session,wire:StatsWireSchema}),
  v.strictObject({action:v.literal(ACTIONS.STATS_UI),kind:v.picklist(UI_EVENTS),tabId:v.optional(tabId)}),
]);
export type WorkerMessage = v.InferOutput<typeof schema>;
export function parseWorkerMessage(value: unknown): WorkerMessage | null {
  // Reject excessive fan-out before the schema traverses any block values.
  const raw=value as {action?:unknown;req?:{blocks?:unknown}}|null;
  if(raw?.action === ACTIONS.SCORE_BATCH && Array.isArray(raw.req?.blocks) && raw.req.blocks.length>MOST_BLOCKS)return null;
  if(raw?.action === ACTIONS.COUNT_TOKENS && Array.isArray((raw as {texts?:unknown}).texts) && (raw as {texts:unknown[]}).texts.length>MOST_TOKEN_TEXTS)return null;
  if(raw?.action === ACTIONS.STATS_RECORD){
    const wire=(raw as {wire?:Record<string,unknown>}).wire;
    if(Array.isArray(wire?.units) && wire.units.length>STATS_LIMITS.units)return null;
    if(Array.isArray(wire?.reads) && wire.reads.length>STATS_LIMITS.reads)return null;
  }
  const result = v.safeParse(schema,value,{abortEarly:true,abortPipeEarly:true}); return result.success ? result.output : null;
}
/** Schemes of the documents that take their origin from the page that made them. */
const ORIGINLESS = new Set(["about:", "blob:"]);

/**
 * The http(s) address a content script's document speaks for, or null. That is its own URL,
 * or — for an about:blank or srcdoc frame, or a blob: document, which the content script
 * reaches by the origin it took from its page (matchOriginAsFallback, lib/access/worker.ts)
 * — that origin, as the browser reports it on the sender (MessageSender.origin).
 * An opaque origin (a sandboxed frame, a data: URL) speaks for no site at all.
 */
export function pageAddress(sender: AccessSender): string | null {
  if (!sender.url) return null;
  let parsed: URL;
  try { parsed = new URL(sender.url); } catch { return null; }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return !sender.origin || sender.origin === parsed.origin ? sender.url : null;
  }
  if (!ORIGINLESS.has(parsed.protocol) || !sender.origin) return null;
  try {
    const origin = new URL(sender.origin);
    const web = origin.protocol === "http:" || origin.protocol === "https:";
    return web && origin.origin === sender.origin ? `${origin.origin}/` : null;
  } catch {
    return null; // "null": an opaque origin
  }
}

export function callerRole(sender: AccessSender, extensionId: string, root: string): CallerRole | null {
  if (sender.id !== extensionId || !sender.url || (sender.documentLifecycle && sender.documentLifecycle !== "active")) return null;
  let parsed: URL;
  try { parsed = new URL(sender.url); } catch { return null; }
  if (sender.url.startsWith(root)) {
    if (sender.frameId !== undefined && sender.frameId !== 0) return null;
    const pages: Record<string,CallerRole> = {"/reader.html":"reader","/popup.html":"popup","/options.html":"options","/onboarding.html":"onboarding","/paste.html":"paste","/stats.html":"stats"};
    return pages[parsed.pathname] ?? null;
  }
  if (pageAddress(sender) === null || !Number.isInteger(sender.tab?.id) || !Number.isInteger(sender.frameId) || sender.frameId! < 0) return null;
  return "content";
}
export function permitsMessage(role: CallerRole, msg: WorkerMessage, sender: AccessSender): boolean {
  switch (msg.action) {
    case ACTIONS.CLEAR_CACHE: case ACTIONS.GET_CACHE_COUNT: case ACTIONS.SET_CACHE_MODE: return role === "options";
    case ACTIONS.ANALYZE_TAB: case ACTIONS.GET_PDF_STATUS: case ACTIONS.ENABLE_SITE: return role === "popup";
    case ACTIONS.OPEN_PDF_READER:
      return role === "popup" ? msg.tabId !== undefined && !!msg.url : role === "content" && sender.frameId === 0 && msg.tabId === undefined && msg.url === undefined;
    case ACTIONS.PDF_TAB_OPENED: return role === "content" && sender.frameId === 0 && msg.url === sender.url && new URL(msg.url).protocol === msg.protocol;
    case ACTIONS.PDF_PASS_ONCE: case ACTIONS.PDF_REOPEN: return role === "reader" && Number.isInteger(sender.tab?.id);
    case ACTIONS.SCORE_BATCH: case ACTIONS.COUNT_TOKENS: return role === "content" || role === "reader" || role === "paste";
    case ACTIONS.GET_TOP_HOST: return role === "content";
    // A frame's stub, which has no session yet: the reader it asks for opens one.
    case ACTIONS.READ_FRAME: case ACTIONS.RESTORED_ACCESS: return role === "content";
    case ACTIONS.UPDATE_BADGE: return (role === "content" || role === "reader") && sender.frameId === 0;
    case ACTIONS.GET_BACKEND_STATUS: return true;
    case ACTIONS.COMMENT_ACCESS: return role === "content" && sender.frameId === 0;
    // The panel's Set up: from the page it is drawn on, the top frame's, or the reader.
    // The engine is chosen on the setup page and in Settings, and the popup offers the
    // in-browser one when the local one keeps crashing.
    case ACTIONS.GET_ENGINE: case ACTIONS.SET_ENGINE: return role === "onboarding" || role === "options" || role === "popup";
    case ACTIONS.DELETE_INBROWSER_MODEL: return role === "options";
    // What was read, from a page or the PDF reader; never from Analyze text, whose text is the
    // reader's own (lib/stats/worker.ts).
    case ACTIONS.STATS_RECORD: return role === "content" || role === "reader";
    // How the reader used Anagram's own pages, for the statistics where they keep it.
    case ACTIONS.STATS_UI: return role === "popup" || role === "reader" || role === "stats" || role === "options";
  }
}
