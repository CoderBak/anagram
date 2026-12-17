// A document nonce plus a live port binds messages on browsers without documentId.
import { browser } from "#imports";
import { onPortDisconnect } from "../messaging/port";
import { SESSION_HANDSHAKE_MS, SESSION_KEY, SESSION_PORT, SESSION_REQUIRED } from "./messages";

interface Connection {
  readonly promise: Promise<string>;
  reconnect(previous: Promise<string>): void;
  signal: AbortSignal;
  close(cancelled?: boolean): void;
  /** Post on the port now, if it is up (handshake done, not closed). */
  post(message: object): boolean;
}
let connected: Connection | undefined;
let scoringView = 0;

/** Release the previous view's engine work even when the new conversation has no text yet. */
export function advanceScoringView(): void {
  postDocumentMessage({ scoringView: ++scoringView });
}

export function sendScoringMessage(message: object, signal?: AbortSignal): Promise<unknown> {
  // Page scans and selection cards end with the current view. Pasted text has its own lifetime.
  return sendDocumentMessage(signal ? { ...message, scoringView } : message, signal);
}
/** What the document says as it goes, said on its port before the port closes. */
const lastWords = new Set<() => void>();

/** Run `fn` as the document goes (pagehide), before its session's port closes: what it posts on
 *  the port then (postDocumentMessage) reaches the worker. Returns the way to stop. */
export function beforeDocumentLeaves(fn: () => void): () => void {
  lastWords.add(fn);
  return () => { lastWords.delete(fn); };
}

export function documentSessionId(): string {
  const world = globalThis as unknown as Record<string, unknown>;
  if (typeof world[SESSION_KEY] !== "string") world[SESSION_KEY] = crypto.randomUUID();
  return world[SESSION_KEY] as string;
}

function connection(): Connection {
  if (connected) return connected;
  const session = documentSessionId();
  const controller = new AbortController();
  let handshake = Promise.withResolvers<string>();
  let port: ReturnType<typeof browser.runtime.connect> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const onPageHide = () => {
    for (const fn of [...lastWords]) { try { fn(); } catch { /* the rest still go */ } }
    if (connected === record) cancelDocumentSession();
    else record.close(true);
  };
  const record: Connection = {
    signal: controller.signal,
    get promise() { return handshake.promise; },
    reconnect(previous) {
      // A burst of scores and toolbar updates may all have reached the new worker
      // before the first rejection came back. They share one replacement port.
      if (handshake.promise !== previous || controller.signal.aborted) return;
      const old = port;
      port = undefined;
      try { old?.disconnect(); } catch { /* the worker has already gone */ }
      settled = false;
      handshake = Promise.withResolvers<string>();
      open();
    },
    post(message) {
      if (!settled || controller.signal.aborted || !port) return false;
      try { port.postMessage({ ...message, session }); return true; } catch { return false; }
    },
    close(cancelled = false) {
      if (record.signal.aborted) return;
      const error = new Error(cancelled ? "Document session cancelled" : "Document connection unavailable");
      // A delayed disconnect from an old port must not discard a replacement.
      if (connected === record) connected = undefined;
      clearTimeout(timer);
      if (typeof window !== "undefined") window.removeEventListener("pagehide", onPageHide);
      controller.abort(error);
      if (!settled) { settled = true; handshake.reject(error); }
      try { port?.disconnect(); } catch { /* already disconnected */ }
    },
  };
  function open(): void {
    try {
      const active = browser.runtime.connect({ name: SESSION_PORT });
      port = active;
      timer = setTimeout(() => record.close(), SESSION_HANDSHAKE_MS);
      onPortDisconnect(active, () => {
        if (port !== active) return;
        port = undefined;
        record.close();
      });
      active.onMessage.addListener((message) => {
        if (port !== active || settled || record.signal.aborted || message?.session !== session) return;
        settled = true;
        clearTimeout(timer);
        handshake.resolve(session);
      });
      active.postMessage({ session });
    } catch { record.close(); }
  }
  connected = record;
  if (typeof window !== "undefined") window.addEventListener("pagehide", onPageHide, { once: true });
  open();
  return record;
}

export function connectDocument(): Promise<string> {
  return connection().promise;
}

/** Cancel this document's queued/in-flight requests; the next request gets a fresh port. */
export function cancelDocumentSession(): void {
  (globalThis as unknown as Record<string, unknown>)[SESSION_KEY] = crypto.randomUUID();
  connected?.close(true);
}

/**
 * Post `message` on this document's session port, now, and tell whether it went: for what a
 * page says as it goes (the reading log's last message of a visit). A port's messages reach the
 * worker before its disconnect does; a runtime message sent from `pagehide` can arrive after the
 * session's port has closed, and be refused. No reply comes back.
 */
export function postDocumentMessage(message: object): boolean {
  return connected?.post(message) ?? false;
}

function needsHandshake(reply: unknown): boolean {
  return typeof reply === "object" && reply !== null && "ok" in reply && reply.ok === false &&
    "error" in reply && reply.error === SESSION_REQUIRED;
}

export async function sendDocumentMessage(message: object, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const current = connection();
  const lifetime = signal ? AbortSignal.any([current.signal, signal]) : current.signal;
  for (let attempt = 0; ; attempt++) {
    const ready = current.promise;
    const session = await ready;
    lifetime.throwIfAborted();
    const reply = await sendOnce({ ...message, session }, lifetime);
    if (attempt || !needsHandshake(reply)) return reply;
    lifetime.throwIfAborted();
    current.reconnect(ready);
  }
}

function sendOnce(message: object, lifetime: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const stopped = () => reject(lifetime.reason);
    lifetime.addEventListener("abort", stopped, { once: true });
    const cleanup = () => lifetime.removeEventListener("abort", stopped);
    try {
      Promise.resolve(browser.runtime.sendMessage(message)).then(
        (reply) => { cleanup(); if (!lifetime.aborted) resolve(reply); },
        (error: unknown) => { cleanup(); reject(lifetime.aborted ? lifetime.reason : error); },
      );
    } catch (error) { cleanup(); reject(error); }
  });
}
