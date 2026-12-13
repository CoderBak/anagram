import { browser } from "#imports";
import { onPortDisconnect } from "../messaging/port";
import { digest128 } from "../hash";
import { safePdfSource, samePdfSource, looksLikePdfUrl } from "./source";
import { hasPdfSourceAccess } from "./sourceAccess";
import type { ClaimedPdf, HandoffFailure } from "./handoff";

export const SOURCE_CLAIM_PORT = "anagram-pdf-source-claim";
export const SOURCE_LOADER_PORT = "anagram-pdf-source-loader";
export const LOADER_PAGE = "/pdf-loader.html";
export const SOURCE_CAP = 50 * 1024 * 1024;
export const SOURCE_TIMEOUT = 45_000;
const SOURCE_TICKET = /^s-[a-f0-9]{32}$/;
const LOADER_TICKET = /^[a-f0-9]{32}$/;
const FAILURES: readonly HandoffFailure[] = ["large", "type", "read"];
export type PdfOpenResult = {ok: true} | {ok: false; error: "busy" | "forbidden" | "read"};
/** The address that holds a refreshed reader's document, or why there is none. */
export type PdfReopenResult = {ok: true; reader: string} | {ok: false; error: "busy" | "forbidden"};
type Port = ReturnType<typeof browser.runtime.connect>;
function ticket(): string { return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join(""); }
function post(port: Port, value: unknown): boolean { try { port.postMessage(value); return true; } catch { return false; } }
function disconnect(port?: Port): void { try { port?.disconnect(); } catch {} }
function page(value: string | undefined, path: "/reader.html" | typeof LOADER_PAGE): boolean {
  return !!value && value.split(/[?#]/)[0] === browser.runtime.getURL(path);
}
/** How far into the file the `%PDF-` header may sit. pdf.js itself looks this far. */
export const PDF_HEADER_BYTES = 1024;

/**
 * Is this the start of a PDF? The content type is not evidence: a login page, an error
 * page and a redirect landing page are all served as whatever the server felt like, and
 * handing one of those to pdf.js is how a reader ends up looking at "could not be read"
 * instead of at the sign-in form that is really in the way.
 */
export function hasPdfMagic(head: Uint8Array): boolean {
  return new TextDecoder("iso-8859-1").decode(head.subarray(0, PDF_HEADER_BYTES)).includes("%PDF-");
}
interface Transfer {
  tabId: number; source: string; reader: string; navigating: boolean; loadingSeen: boolean; complete: boolean;
  documentId?: string; owner?: Port; loader?: Port; loaderTicket?: string; proof?: string; claiming?: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/** A source address is disclosed only to an iframe of the same live reader document. */
export function createSourceBroker(readerUrl: (source: string) => string) {
  const held = new Map<string, Transfer>();
  // Reload can destroy the transfer and suspend the worker before the reader
  // has any bytes. Keep one fingerprint per tab in browser-session memory.
  const pendingKey = (tabId: number) => `pdfPendingReader:${tabId}`;
  const clearPending = (tabId: number) => {
    void browser.storage.session?.remove(pendingKey(tabId)).catch(() => {});
  };
  function issueReader(tabId: number, source: string, key: string): string {
    const reader = `${readerUrl(source)}&ticket=${key}`;
    void browser.storage.session?.set({ [pendingKey(tabId)]: digest128(reader) }).catch(() => {});
    return reader;
  }
  let accessVersion = 0;
  const epochs = new Map<number, number>();
  const drop = (key: string) => {
    const transfer = held.get(key); if (!transfer) return;
    held.delete(key); clearTimeout(transfer.timer);
    disconnect(transfer.loader); disconnect(transfer.owner);
  };
  const forget = (tabId: number) => {
    epochs.delete(tabId);
    for (const [key, transfer] of held) if (transfer.tabId === tabId) drop(key);
  };
  const currentReader = async (entry: Transfer): Promise<boolean> => {
    try {
      const tab = await browser.tabs.get(entry.tabId);
      if ((tab.url && tab.url !== entry.reader) || (tab.pendingUrl && tab.pendingUrl !== entry.reader)) return false;
      // Chromium hides extension-page URL/frame data without broad tabs access. The
      // browser-authenticated owner port remains the document identity in that case.
      const frame = await browser.webNavigation.getFrame({tabId: entry.tabId, frameId: 0}).catch(() => null);
      if (frame && frame.url !== entry.reader) return false;
      const actual = (frame as {documentId?: string} | null)?.documentId;
      return !actual || !entry.owner?.sender?.documentId || actual === entry.owner.sender.documentId;
    } catch { return false; }
  };
  return {
    issueReader,
    forget(tabId: number) {
      forget(tabId);
      clearPending(tabId);
    },
    serve() {
      // Replacing the ticket URL commits the snapshot (or a terminal error).
      // A later visit to a copied ticket must not revive the spent transfer.
      const clearCompleted = (tabId: number, url: string) => {
        if (page(url, "/reader.html") && !new URL(url).searchParams.has("ticket")) clearPending(tabId);
      };
      const history = browser.webNavigation.onHistoryStateUpdated;
      history?.addListener(({tabId, frameId, url}) => {
        if (frameId === 0) clearCompleted(tabId, url);
      }, {url: [{urlPrefix: browser.runtime.getURL("/reader.html")}]});
      browser.tabs.onUpdated.addListener((tabId, change) => {
        // Safari reports top-level URL changes without a history-state event.
        if (!history && change.url) clearCompleted(tabId, change.url);
        if (change.status === "loading") epochs.set(tabId, (epochs.get(tabId) ?? 0) + 1);
        for (const [key, entry] of held) if (entry.tabId === tabId && !entry.owner) {
          // Firefox delivers a tab's updates apart from its navigation events, and an open
          // that follows a PDF's commit can hear that PDF's own "loading" and "complete"
          // after it: updates of the document the reader replaces are no load of the reader.
          // (A new navigation to it is told by onBeforeNavigate, below.)
          if (change.url && samePdfSource(change.url, entry.source)) continue;
          // Chrome can emit multiple loading events for one extension navigation and
          // hides its frame metadata. Only a load after completion proves a new load;
          // before the first claim/commit, those events cannot identify a document.
          if (change.status === "loading") {
            if (entry.complete || (change.url && change.url !== entry.reader)) drop(key);
            else entry.loadingSeen = true;
          } else if (change.status === "complete" && entry.loadingSeen) entry.complete = true;
        }
      });
      browser.webNavigation.onBeforeNavigate.addListener((details) => {
        if (details.frameId !== 0) return;
        epochs.set(details.tabId, (epochs.get(details.tabId) ?? 0) + 1);
        for (const [key, entry] of held) if (entry.tabId === details.tabId) {
          if (!entry.navigating || details.url !== entry.reader) drop(key);
        }
      });
      browser.webNavigation.onCommitted.addListener((details) => {
        if (details.frameId !== 0) return;
        for (const [key, entry] of held) if (entry.tabId === details.tabId) {
          const documentId = (details as {documentId?: string}).documentId;
          if (details.url !== entry.reader || (entry.documentId && documentId && entry.documentId !== documentId)) drop(key);
          else { entry.navigating = false; entry.documentId ??= documentId; }
        }
      });
      browser.permissions.onRemoved.addListener(() => {
        accessVersion++;
        for (const [key, entry] of held) void hasPdfSourceAccess(entry.source).then((allowed) => { if (!allowed) drop(key); });
      });
      browser.runtime.onConnect.addListener((port) => {
        if (port.name !== SOURCE_CLAIM_PORT && port.name !== SOURCE_LOADER_PORT) return;
        const sender = port.sender;
        if (sender?.id !== browser.runtime.id || !Number.isInteger(sender.tab?.id) ||
            (sender.documentLifecycle && sender.documentLifecycle !== "active")) { disconnect(port); return; }
        const claim = port.name === SOURCE_CLAIM_PORT;
        if (!page(sender.url, claim ? "/reader.html" : LOADER_PAGE) ||
            (claim ? sender.frameId !== 0 : !sender.frameId || sender.frameId < 1)) { disconnect(port); return; }
        let used = false;
        const idle = setTimeout(() => disconnect(port), 5000);
        onPortDisconnect(port, () => clearTimeout(idle));
        port.onMessage.addListener((message) => {
          if (used) { disconnect(port); return; }
          used = true; clearTimeout(idle);
          void (async () => {
            if (!message || Object.keys(message).length !== (claim ? 1 : 2) || typeof message.ticket !== "string") { disconnect(port); return; }
            const key = message.ticket as string;
            if (new URL(sender.url!).searchParams.get("ticket") !== key) { disconnect(port); return; }
            if (claim) {
              const entry = held.get(key);
              if (!SOURCE_TICKET.test(key) || !entry || entry.claiming || entry.owner || entry.tabId !== sender.tab!.id || entry.reader !== sender.url || (entry.documentId && sender.documentId && entry.documentId !== sender.documentId)) { disconnect(port); return; }
              entry.claiming = true; entry.owner = port; entry.navigating = false; entry.documentId ??= sender.documentId;
              onPortDisconnect(port, () => drop(key));
              if (!await currentReader(entry) || !await hasPdfSourceAccess(entry.source) || held.get(key) !== entry) { drop(key); return; }
              entry.loaderTicket = ticket(); entry.proof = ticket();
              if (!post(port, {load: entry.loaderTicket, proof: entry.proof})) drop(key);
            } else {
              const found = [...held].find(([, entry]) => entry.loaderTicket === key);
              if (!LOADER_TICKET.test(key) || !found) { disconnect(port); return; }
              const [sourceKey, entry] = found;
              if (!entry.owner || entry.loader || typeof message.proof !== "string" || message.proof !== entry.proof || entry.tabId !== sender.tab!.id || sender.url !== `${browser.runtime.getURL(LOADER_PAGE)}?ticket=${key}`) { disconnect(port); return; }
              entry.loader = port;
              onPortDisconnect(port, () => drop(sourceKey));
              const frame = await browser.webNavigation.getFrame({tabId: entry.tabId, frameId: sender.frameId!}).catch(() => null);
              const documentId = (frame as {documentId?: string} | null)?.documentId;
              if ((frame && (frame.parentFrameId !== 0 || frame.url !== sender.url)) ||
                  (documentId && sender.documentId && documentId !== sender.documentId) ||
                  !await currentReader(entry) || !await hasPdfSourceAccess(entry.source) || held.get(sourceKey) !== entry) { drop(sourceKey); return; }
              if (!post(port, {source: entry.source, cap: SOURCE_CAP})) drop(sourceKey);
            }
          })().catch(() => disconnect(port));
        });
      });
    },
    async open(tabId: number, source: string): Promise<PdfOpenResult> {
      const url = safePdfSource(source);
      if (!url || (url.protocol === "file:" && !looksLikePdfUrl(source))) return {ok: false, error: "forbidden"};
      const epoch = epochs.get(tabId) ?? 0, accessEpoch = accessVersion;
      if (!await hasPdfSourceAccess(source)) return {ok: false, error: "forbidden"};
      let tab;
      try { tab = await browser.tabs.get(tabId); } catch { return {ok: false, error: "read"}; }
      if (accessVersion !== accessEpoch || (epochs.get(tabId) ?? 0) !== epoch || !samePdfSource(tab.url, source) || (tab.pendingUrl && !samePdfSource(tab.pendingUrl, source))) return {ok: false, error: "forbidden"};
      forget(tabId);
      // One private source read at a time, capped at 50 MiB (separate from the byte relay budget).
      if (held.size >= 1) return {ok: false, error: "busy"};
      const key = `s-${ticket()}`, reader = issueReader(tabId, source, key);
      const entry: Transfer = {tabId, source, reader, navigating: true, loadingSeen: false, complete: false, timer: setTimeout(() => drop(key), SOURCE_TIMEOUT)};
      held.set(key, entry);
      try { await browser.tabs.update(tabId, {url: reader}); return {ok: true}; } catch { drop(key); return {ok: false, error: "read"}; }
    },
    /**
     * A reader of `source` was refreshed and holds nothing: the same private read again, for
     * that reader. The worker has checked that the asking document is the tab's reader and
     * that its address names `source`; the reader moves itself to the address returned, so
     * a refresh leaves no extra entry in the tab's history.
     */
    async reopen(tabId: number, source: string, interruptedReader?: string): Promise<PdfReopenResult> {
      if (interruptedReader) {
        const key = pendingKey(tabId);
        const issued = await browser.storage.session?.get(key).catch(() => undefined);
        if (issued?.[key] !== digest128(interruptedReader)) return {ok: false, error: "forbidden"};
      }
      const url = safePdfSource(source);
      if (!url || (url.protocol === "file:" && !looksLikePdfUrl(source))) return {ok: false, error: "forbidden"};
      if (!await hasPdfSourceAccess(source)) return {ok: false, error: "forbidden"};
      forget(tabId);
      if (held.size >= 1) return {ok: false, error: "busy"};
      const key = `s-${ticket()}`, reader = issueReader(tabId, source, key);
      held.set(key, {tabId, source, reader, navigating: true, loadingSeen: false, complete: false, timer: setTimeout(() => drop(key), SOURCE_TIMEOUT)});
      return {ok: true, reader};
    },
  };
}

/** Reader-side private iframe. `src` query parameters never enter this protocol. */
export async function claimSourceBytes(key: string, signal?: AbortSignal): Promise<ClaimedPdf> {
  if (!SOURCE_TICKET.test(key) || signal?.aborted) return {failure: "read"};
  let port: Port;
  try { port = browser.runtime.connect({name: SOURCE_CLAIM_PORT}); } catch { return {failure: "read"}; }
  return new Promise((resolve) => {
    let iframe: HTMLIFrameElement | undefined, loaderTicket: string | undefined, parentProof: string | undefined, done = false;
    const finish = (result: ClaimedPdf) => {
      if (done) return; done = true; clearTimeout(timer);
      signal?.removeEventListener("abort", abort); window.removeEventListener("message", receive);
      iframe?.remove(); disconnect(port); resolve(result);
    };
    const abort = () => finish({failure: "read"});
    const timer = setTimeout(abort, SOURCE_TIMEOUT);
    const receive = (event: MessageEvent) => {
      if (!iframe || event.source !== iframe.contentWindow || event.origin !== location.origin || event.data?.ticket !== loaderTicket) return;
      if (event.data?.kind === "anagram-pdf-loader-ready") {
        const target = location.origin === "null" ? "*" : location.origin;
        iframe.contentWindow!.postMessage({kind: "anagram-pdf-loader-authorize", ticket: loaderTicket, proof: parentProof}, target);
        return;
      }
      if (event.data?.kind !== "anagram-pdf-loaded") return;
      // A loader with nothing says why, so the reader can say "too large" or "not a PDF".
      const {bytes: buffer, error, name} = event.data;
      if (buffer === undefined) { finish({failure: FAILURES.includes(error) ? error : "read"}); return; }
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 1 || buffer.byteLength > SOURCE_CAP) { abort(); return; }
      // The file name the response gave it, which the reader saves it under (a name only).
      const named = typeof name === "string" && name.length > 0 && name.length <= 255 ? {name} : {};
      const bytes = new Uint8Array(buffer); finish(hasPdfMagic(bytes) ? {bytes, ...named} : {failure: "type"});
    };
    signal?.addEventListener("abort", abort, {once: true}); window.addEventListener("message", receive);
    onPortDisconnect(port, abort);
    port.onMessage.addListener((value) => {
      if (done || iframe || !value || Object.keys(value).length !== 2 || typeof value.load !== "string" || !LOADER_TICKET.test(value.load) || typeof value.proof !== "string" || !LOADER_TICKET.test(value.proof)) { abort(); return; }
      loaderTicket = value.load; parentProof = value.proof;
      iframe = document.createElement("iframe"); iframe.hidden = true;
      iframe.src = `${browser.runtime.getURL(LOADER_PAGE)}?ticket=${loaderTicket}`;
      document.body.append(iframe);
    });
    if (!post(port, {ticket: key})) abort();
  });
}
