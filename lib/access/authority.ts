// Authorization follows browser-provided sender identity and a live document port.
import { browser } from "#imports";
import { onPortDisconnect } from "../messaging/port";
import { documentTarget } from "../messaging/tabControl";
import { IS_FIREFOX } from "../surface";
import * as v from "valibot";
import { ACTIONS } from "../messaging/protocol";
import { callerRole, ONE_PAGE_SESSION, pageAddress, ScoringViewUpdate, SESSION_HANDSHAKE_MS, SESSION_PORT, SessionSchema, type AccessSender } from "./messages";
import { matcher, matchesAny } from "./patterns";

interface Identity {tabId:number;frameId:number;url:string;origin:string;documentId?:string;session:string}
export interface DocumentAccess extends Identity { documentKey:string; signal:AbortSignal; scoringSignal(view?: number): AbortSignal }
interface Live extends DocumentAccess {key:string;controller:AbortController;port:ReturnType<typeof browser.runtime.connect>;revoked?:boolean}
/** A message a document sent on its session port after the handshake (the reading log's last
 *  message of a visit, posted as the page goes): ordered before the port's disconnect, as a
 *  runtime message is not. */
export type PortMessageHandler = (record:DocumentAccess, sender:AccessSender, value:unknown) => void;
const frameKey = (tabId:number,frameId:number) => `${tabId}:${frameId}`;
const keyOf = (sender: AccessSender, session: string) => sender.tab?.id === undefined
  ? `page:${session}` : frameKey(sender.tab.id, sender.frameId ?? 0);
/** The most documents of one tab served at once: a page with more frames than this has the
 *  rest of them unread, and no tab can take the other tabs' places. */
const PER_TAB_SESSIONS = 128;

/** Port updates and runtime requests can arrive in either order. Only a newer view can
 * retire automatic scoring, and the document's authorization still bounds every view. */
function scoringLifetime(document: AbortSignal): DocumentAccess["scoringSignal"] {
  let view = 0;
  let controller = new AbortController();
  let signal = AbortSignal.any([document, controller.signal]);
  return requested => {
    if (requested === undefined) return document;
    if (requested < view) return AbortSignal.abort();
    if (requested > view) {
      view = requested;
      controller.abort();
      controller = new AbortController();
      signal = AbortSignal.any([document, controller.signal]);
    }
    return signal;
  };
}
/** What a sender is checked against: the page a content script speaks for (for a srcdoc or
 *  about:blank frame, the origin it took from its page), an extension page's own URL. */
const addressOf = (sender: AccessSender): string | undefined => pageAddress(sender) ?? sender.url;
function sameDocument(identity: Identity, sender: AccessSender, session: string): boolean {
  const address = addressOf(sender);
  if (identity.tabId !== (sender.tab?.id ?? -1) || identity.frameId !== (sender.frameId ?? 0) || identity.session !== session || !address) return false;
  if (identity.documentId !== undefined && identity.documentId !== sender.documentId) return false;
  try { return new URL(address).origin === identity.origin; } catch { return false; }
}
export function createDocumentAuthority(persistentBackground = IS_FIREFOX) {
  // Firefox's persistent MV2 page sees each injection. Sending to unrelated
  // tabs in Firefox can report an exception even with a rejection handler.
  // An MV3 worker can wake with no record of already injected documents.
  const readers = persistentBackground ? new Set<number>() : null;
  const live = new Map<string,Live>();
  const once = new Map<string,Identity>();
  const checking = new Map<string, Promise<Identity | undefined>>();
  let onPortMessage: PortMessageHandler | null = null;
  const retire = (record: Live, reason: "closed" | "revoked" | "replaced" = "replaced") => {
    if(record.signal.aborted)return;
    record.revoked = reason === "revoked";
    checking.delete(record.key);
    record.controller.abort();
    if (live.get(record.key) === record) live.delete(record.key);
    if (once.get(frameKey(record.tabId,record.frameId))?.session === record.session) once.delete(frameKey(record.tabId,record.frameId));
    // Firefox reports a second disconnect as an error when either the
    // port or its tab has already closed. Only initiate one for a live peer.
    if (reason !== "closed") {
      try { record.port.disconnect(); } catch { /* already closed */ }
    }
    if (record.revoked && record.tabId >= 0) {
      void browser.tabs.sendMessage(record.tabId, { action: ACTIONS.TEARDOWN }, documentTarget(record)).catch(() => undefined);
    }
  };
  // The granted origins, read and compiled once and kept until a grant changes: every
  // content message is checked against them. A withdrawal during the read must also
  // take effect for a reconnect, which has no live record for revoke() to abort.
  let grants:Promise<(url:string)=>boolean> | undefined;
  const readGrants = async () => {
    // A transient browser API failure during startup is not a withdrawal.
    const all = await browser.permissions.getAll().catch(() => browser.permissions.getAll());
    return matcher(all.origins ?? []);
  };
  // A one-page run can outlive an MV3 worker too. Chrome must still let us run
  // in that exact document's isolated world. Never fall back to a frame ID,
  // which the next document could inherit. Share one check across a burst.
  async function recoverOnce(sender: AccessSender, session: string): Promise<boolean> {
    const {documentId, frameId} = sender, tabId = sender.tab?.id;
    if (persistentBackground || !documentId || tabId === undefined || frameId === undefined) return false;
    const key = frameKey(tabId, frameId);
    let pending = checking.get(key);
    if (!pending) {
      const verify = async (): Promise<Identity | undefined> => {
        const [proof] = await browser.scripting.executeScript({
          target: {tabId, documentIds: [documentId]},
          func: (name: string) => (globalThis as Record<string, unknown>)[name],
          args: [ONE_PAGE_SESSION],
        });
        if (proof?.documentId !== documentId || proof.frameId !== frameId || proof.result !== session) return;
        const url = addressOf(sender)!;
        return {tabId, frameId, documentId, session, url, origin: new URL(url).origin};
      };
      pending = verify().catch(() => undefined);
      checking.set(key, pending);
    }
    const proof = await pending;
    if (checking.get(key) === pending) {
      checking.delete(key);
      const active = live.get(key);
      if (proof && !once.has(key) && (!active || sameDocument(active, sender, session))) once.set(key, proof);
    }
    const current = once.get(key);
    return !!current && sameDocument(current, sender, session);
  }
  const hasAccess = async (sender: AccessSender, session: string, recover = false) => {
    const role = callerRole(sender, browser.runtime.id, browser.runtime.getURL("/"));
    if (role === "paste" || role === "reader") return true;
    if (role !== "content") return false;
    const one = once.get(keyOf(sender, session));
    if (one && sameDocument(one, sender, session)) return true;
    const read = grants ??= readGrants();
    try {
      const matches = await read;
      if (read !== grants) return false;
      if (matches(addressOf(sender)!)) return true;
    } catch (error) {
      if (grants === read) grants = undefined;
      throw error; // the dispatcher reports a temporary failure, not a denial
    }
    return recover && !one && recoverOnce(sender, session);
  };
  return {
    injected(tabId: number) { readers?.add(tabId); },
    mayHaveReader(tabId: number) { return readers?.has(tabId) ?? true; },
    install() {
      browser.runtime.onConnect.addListener((port) => {
        if (port.name !== SESSION_PORT) return;
        const sender = port.sender;
        const role = sender ? callerRole(sender,browser.runtime.id,browser.runtime.getURL("/")) : null;
        if (!sender || !["content","reader","paste"].includes(role ?? "") || (role !== "paste" && (!Number.isInteger(sender.tab?.id) || !Number.isInteger(sender.frameId)))) {port.disconnect();return;}
        let record:Live | undefined;
        const timer=setTimeout(()=>{if(!record)port.disconnect();},SESSION_HANDSHAKE_MS);
        onPortDisconnect(port, ()=>{clearTimeout(timer);if(record)retire(record, "closed");});
        port.onMessage.addListener((value) => {
          if (record) {
            if (value && typeof value === "object" && "scoringView" in value) {
              const update = v.safeParse(ScoringViewUpdate, value);
              if (update.success && update.output.session === record.session) record.scoringSignal(update.output.scoringView);
            } else onPortMessage?.(record, sender, value);
            return;
          }
          const parsed=v.safeParse(v.strictObject({session:SessionSchema}),value);
          // No tab may take every document's place: a page of a thousand tiny frames would
          // otherwise leave every other tab with none (PER_TAB_SESSIONS).
          const tabId=sender.tab?.id;
          const ofTab=tabId === undefined ? 0 : [...live.values()].filter((r)=>r.tabId===tabId && r.key!==frameKey(tabId,sender.frameId ?? 0)).length;
          if (!parsed.success || live.size >= 1024 || ofTab >= PER_TAB_SESSIONS) {port.disconnect();return;}
          clearTimeout(timer);
          const key=keyOf(sender, parsed.output.session);
          const old=live.get(key); if(old)retire(old);
          const controller=new AbortController();
          const address=addressOf(sender)!;
          record={key,tabId:sender.tab?.id ?? -1,frameId:sender.frameId ?? 0,url:address,origin:new URL(address).origin,
            documentId:sender.documentId,session:parsed.output.session,documentKey:crypto.randomUUID(),controller,signal:controller.signal,
            scoringSignal:scoringLifetime(controller.signal),port};
          if (role === "content") readers?.add(record.tabId);
          live.set(key,record); port.postMessage({session:record.session});
        });
      });
    },
    grantOnce(identity: Omit<Identity,"origin">) {
      if (!Number.isInteger(identity.tabId) || !Number.isInteger(identity.frameId) || !v.safeParse(SessionSchema,identity.session).success) return;
      try {
        const parsed=new URL(identity.url); if (!["http:","https:"].includes(parsed.protocol)) return;
        once.set(frameKey(identity.tabId,identity.frameId),{...identity,origin:parsed.origin});
      } catch { /* injection did not identify a document */ }
    },
    hasOnce(tabId:number):boolean {return [...once.values()].some((r)=>r.tabId===tabId);},
    /** Where a session port's later messages go (the background's handler). */
    setPortHandler(handler:PortMessageHandler|null) {onPortMessage=handler;},
    /**
     * Whether a message that came on `record`'s port may be acted on: the document was allowed
     * when it sent it. It may have closed its port since — the page went, which is when such a
     * message is sent — but not had its access withdrawn (a revoked record says no).
     */
    async allowsPort(record:DocumentAccess, sender:AccessSender):Promise<boolean> {
      const live=record as Live;
      if (live.revoked || !sameDocument(record,sender,record.session)) return false;
      return hasAccess(sender, record.session);
    },
    /** A restarted worker can lose a port while the offscreen engine still holds its end.
     * Never replace a live document or recover a one-off grant from a page's word alone. */
    async canReconnect(sender: AccessSender, session: string | undefined): Promise<boolean> {
      if (!session || live.has(keyOf(sender, session))) return false;
      if (!await hasAccess(sender, session, true)) return false;
      const current = live.get(keyOf(sender, session));
      return !current || sameDocument(current, sender, session);
    },
    async authorize(sender:AccessSender,session:string|undefined):Promise<DocumentAccess|null> {
      if (!session) return null;
      const key=keyOf(sender,session),record=live.get(key);
      if (!record || !sameDocument(record,sender,session) || record.signal.aborted) return null;
      if (!await hasAccess(sender, session, true) || record.signal.aborted || live.get(key)!==record) return null;
      return record;
    },
    /** A site was granted: read the grants again. A withdrawal comes through revoke(). */
    grantsAdded() {grants=undefined;},
    revoke(origins:readonly string[]) {
      grants=undefined;
      checking.clear();
      for(const [key,identity] of once) if(matchesAny(origins,identity.url))once.delete(key);
      for(const record of [...live.values()]) if(matchesAny(origins,record.url))retire(record,"revoked");
    },
    /** The tab closed, or a new document committed in it (`graceMs`): its one-off grants end
     *  at once; its documents' sessions after `graceMs`, so the document that is leaving can
     *  still say its last on its port as it goes (the browser commits the next page before the
     *  old one's pagehide). A session the next document opened meanwhile is its own. */
    forget(tabId:number, graceMs=0) {
      readers?.delete(tabId);
      for (const key of checking.keys()) if (key.startsWith(`${tabId}:`)) checking.delete(key);
      for(const [key,identity] of once)if(identity.tabId===tabId)once.delete(key);
      const leaving=[...live.values()].filter((record)=>record.tabId===tabId);
      if (graceMs <= 0) { for(const record of leaving) retire(record, "closed"); return; }
      setTimeout(()=>{ for(const record of leaving) retire(record); },graceMs);
    },
  };
}
export const documentAuthority = createDocumentAuthority();
