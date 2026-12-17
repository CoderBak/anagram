// lib/access/worker.ts — the service worker's half of optional site access.
//
// Nothing is declared in the manifest any more: the content script (and its page-world
// companion) is registered at runtime, and its `matches` are exactly the origins the user
// has granted. Four things follow, and they are the whole module.
//
//  1. The registration FOLLOWS the grant. It is re-asserted whenever a grant changes, on
//     every install/update (an update wipes dynamic registrations) and on browser start,
//     and once when the worker wakes — an MV3 worker can be evicted between the grant and
//     the registerContentScripts call it was in the middle of, and nothing else would put
//     that right until the next restart.
//  2. A grant takes effect AT ONCE: the already-open tabs of the newly granted origins are
//     injected into, so nobody has to reload a page to see what they just asked for.
//  3. A removal takes effect at once too. The browser leaves an already-injected content
//     script running until the tab navigates, so every tab we can no longer see is told to
//     tear itself down — chips, marks, ball, observers, pending work.
//  4. `ensureInjected` is the way in for the one-off actions that have no grant behind
//     them at all, only `activeTab`: the context menus, the keyboard commands, the popup.
//
// The content script is safe to inject twice (entrypoints/content.ts guards on a flag in
// its isolated world), so every path here may overlap with any other.
import { browser } from "#imports";
import { ACTIONS } from "../messaging/protocol";
import type { PingReply } from "../messaging/protocol";
import { documentTarget } from "../messaging/tabControl";
import { browsingOrigins, matcher, matchesAny } from "./patterns";
import { pageAddress, type AccessSender } from "./messages";
import { createLogger } from "../log";
import { documentAuthority } from "./authority";
import { readerSitesFor } from "../surfaces/frames";

const log = createLogger("access");

/** Registration for the top bootstrap, and the full reader it requests when needed. */
const SCRIPT_ID = "anagram-content";
const BOOTSTRAP = "/content-scripts/top.js";
const CONTENT_SCRIPT = "/content-scripts/content.js";
/** Its page-world companion (entrypoints/shadow.content.ts), on the same sites: it only
 *  tells the content script when the page attaches a shadow root. */
const SHADOW_SCRIPT_ID = "anagram-shadow";
const SHADOW_SCRIPT = "/content-scripts/shadow.js";
/** The isolated script that hears the page-world one's first word, the name of its event
 *  (entrypoints/shadowPort.content.ts). It has to run first: scripts of one moment run in
 *  the order they were registered, in Chrome and in Firefox, and its id sorts first too. */
const SHADOW_PORT_ID = "anagram-port";
const SHADOW_PORT = "/content-scripts/shadowPort.js";
/** The stub every frame below a page's top runs instead (entrypoints/frame.content.ts): it
 *  asks for the content script (readFrame) only where the frame could hold something to read. */
const FRAME_SCRIPT_ID = "anagram-frame";
const FRAME_SCRIPT = "/content-scripts/frame.js";

/** How long `ensureInjected` waits for a freshly injected script to start listening.
 *  executeScript resolves when the file has been evaluated, which is before the async
 *  main() has read its settings and added its message listener. */
const PING_TRIES = 15;
const PING_GAP_MS = 100;

/** Serialises every sync: two events in the same tick would otherwise both register. */
let chain: Promise<void> = Promise.resolve();

/** The registration the granted origins ask for, as one idempotent step. */
export function syncRegistration(): Promise<void> {
  chain = chain.then(syncNow, syncNow);
  return chain;
}

async function grantedMatches(): Promise<string[]> {
  const granted = await browser.permissions.getAll();
  return browsingOrigins(granted.origins);
}

type Registration = Parameters<typeof browser.scripting.registerContentScripts>[0][number];

/**
 * Granted top documents and child frames start with separate lightweight reading-surface
 * checks. The worker injects the full reader in the document that asked. We also cover frames of a
 * granted page that have no address of their own — about:blank and srcdoc frames, blob:
 * documents — by the origin they take from it, which the browser reports on their messages
 * (lib/access/messages.ts): an EPUB reader shows every chapter in a srcdoc frame. Chrome 119+
 * and Firefox both do.
 */
function registrations(matches: string[]): Registration[][] {
  return [
    // The same options the manifest declaration carried before this was dynamic.
    [
      {
        id: SCRIPT_ID,
        matches,
        js: [BOOTSTRAP],
        allFrames: false,
        matchOriginAsFallback: true,
        runAt: "document_end",
        persistAcrossSessions: true,
      },
    ],
    [
      {
        id: FRAME_SCRIPT_ID,
        matches,
        js: [FRAME_SCRIPT],
        allFrames: true,
        matchOriginAsFallback: true,
        runAt: "document_end",
        persistAcrossSessions: true,
      },
    ],
    // Before the page's own scripts, so that no attachShadow() goes unannounced: the
    // isolated listener, then the page-world script it listens to, always registered
    // together and in this order.
    [
      {
        id: SHADOW_PORT_ID,
        matches,
        js: [SHADOW_PORT],
        allFrames: true,
        matchOriginAsFallback: true,
        runAt: "document_start",
        persistAcrossSessions: true,
      },
      {
        id: SHADOW_SCRIPT_ID,
        matches,
        js: [SHADOW_SCRIPT],
        allFrames: true,
        matchOriginAsFallback: true,
        runAt: "document_start",
        world: "MAIN",
        persistAcrossSessions: true,
      },
    ],
  ];
}

/** Would `script` replace what is registered under its id? */
function differs(current: Registration, script: Registration): boolean {
  return (
    !sameMatches(current.matches ?? [], script.matches ?? []) ||
    (current.allFrames ?? false) !== (script.allFrames ?? false) ||
    (current.matchOriginAsFallback ?? false) !== (script.matchOriginAsFallback ?? false)
  );
}

/** Register `group`, or bring the ones under its ids up to date. Scripts of one group run in
 *  the order given, so a group any of whose scripts is missing is registered anew, whole. A
 *  browser that does not know `matchOriginAsFallback` (Chrome before 119) refuses the whole
 *  call: it gets them without. */
async function ensureGroup(group: Registration[], registered: Registration[]): Promise<void> {
  const ids = group.map((s) => s.id);
  const put = async (scripts: Registration[], known: Registration[]): Promise<void> => {
    const current = scripts.map((s) => known.find((r) => r.id === s.id));
    if (current.every(Boolean)) {
      const stale = scripts.filter((s, i) => differs(current[i]!, s));
      if (stale.length > 0) await browser.scripting.updateContentScripts(stale);
      return;
    }
    const present = known.filter((r) => ids.includes(r.id)).map((r) => r.id);
    if (present.length > 0) await browser.scripting.unregisterContentScripts({ ids: present });
    // One call each: Chrome runs the scripts of one call by id, and scripts of separate
    // calls in the order they came (a restart keeps it). The ids sort in this order too.
    for (const script of scripts) await browser.scripting.registerContentScripts([script]);
  };
  // After a failure, from what the browser says is registered now.
  const again = async (scripts: Registration[]): Promise<void> =>
    put(scripts, await browser.scripting.getRegisteredContentScripts({ ids }).catch(() => []));
  const plain = group.map(({ matchOriginAsFallback: _, ...s }) => s);
  try {
    await put(group, registered);
  } catch {
    try {
      // A registration that survived a restart but was not reported, or one a race put there.
      await again(group);
    } catch {
      try {
        await again(plain);
      } catch (e) {
        // Nothing of a group stays half-registered.
        await browser.scripting.unregisterContentScripts({ ids }).catch(() => undefined);
        throw e;
      }
    }
  }
}

async function syncNow(): Promise<void> {
  try {
    const matches = await grantedMatches();
    const registered = await browser.scripting
      .getRegisteredContentScripts({ ids: [SCRIPT_ID, FRAME_SCRIPT_ID, SHADOW_PORT_ID, SHADOW_SCRIPT_ID] })
      .catch(() => []);
    if (matches.length === 0) {
      if (registered.length > 0) await browser.scripting.unregisterContentScripts({ ids: registered.map((s) => s.id) });
      log.log("no site access — content script unregistered");
      return;
    }
    // One group at a time: a browser that refuses the page-world companion still gets the
    // content script, which reads everything but a shadow root attached after its walk; one
    // that refuses the frames' stub still reads every page's top frame.
    for (const group of registrations(matches)) {
      try {
        await ensureGroup(group, registered);
      } catch (e) {
        if (group[0]!.id === SCRIPT_ID) throw e;
        log.log("script not registered", group[0]!.id, e);
      }
    }
    log.log("registered on", matches.join(" "));
  } catch (e) {
    // Nothing else can be done here: the next event re-asserts, and every one-off action
    // still works through ensureInjected.
    log.log("registration failed", e);
  }
}

function sameMatches(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.toSorted().join(" ") === b.toSorted().join(" ");
}

/**
 * Inject into the already-open tabs of just-granted origins, frames and all, so a grant
 * shows on the pages the user can see without them reloading anything. A tab that already
 * holds a script — one put there for a single action before the grant — refuses the second
 * injection (it would draw everything twice); the message is for that case, and is what
 * turns a one-off page into an ordinary one. On an extension update, reapply
 * just the bootstrap for existing grants. It will ask for a new reader when
 * the document is visible, using the same checks as a fresh navigation.
 */
async function injectGranted(added?: string[]): Promise<void> {
  // Safari also announces an activeTab click through permissions.onAdded.
  // Only lasting grants appear in getAll(). Recheck after registration so
  // a site withdrawn in the meantime cannot start an automatic scan either.
  const granted = new Set(await grantedMatches().catch(() => []));
  const origins = added?.filter(origin => granted.has(origin)) ?? [...granted];
  if (origins.length === 0) return;
  const allowed = matcher([...granted]);
  // A book's frame is never a tab's own address: the reader's site is (lib/surfaces/frames.ts).
  const tabs = await browser.tabs.query({ url: [...origins, ...readerSitesFor(origins)] }).catch(() => []);
  await Promise.all(
    tabs.map(async ({ id: tabId, discarded }) => {
      if (tabId == null || discarded) return;
      const injected = await browser.scripting
        .executeScript({ target: { tabId, allFrames: true }, files: [added ? CONTENT_SCRIPT : BOOTSTRAP] })
        .catch(() => []);
      if (!added) return;
      // The tab may still contain scripts on withdrawn sites. Wake only
      // the documents the browser let us inject into this time.
      if (injected.length) documentAuthority.injected(tabId);
      let permitted: Set<number> | undefined;
      for (const frame of injected) {
        // WebKit reports an error both for a refused frame and when a
        // running script returns a Promise it can't serialize. Check the
        // actual grant instead of interpreting a browser's error text.
        if ("error" in frame && frame.error) {
          if (!permitted) {
            const current = await browser.webNavigation.getAllFrames({ tabId }).catch(() => null);
            permitted = new Set(current?.filter(f => allowed(f.url)).map(f => f.frameId));
          }
          if (!permitted.has(frame.frameId)) continue;
        }
        void browser.tabs.sendMessage(tabId, { action: ACTIONS.ACCESS_GRANTED }, documentTarget(frame)).catch(() => undefined);
      }
    }),
  );
  // Another site can host a frame from the newly granted site, such as
  // a comment thread. A previously withdrawn frame needs the grant message
  // too, since it ignores a second copy of the script.
  const skip = new Set(tabs.map(tab => tab.id));
  const matches = matcher(origins);
  const all = await browser.tabs.query({}).catch(() => []);
  for (const tab of all) {
    if (tab.id == null || tab.discarded || skip.has(tab.id)) continue;
    await updateEmbedded(tab.id, matches, added ? ACTIONS.ACCESS_GRANTED : "restore");
  }
}

/** Limit a change of access to the affected documents inside another page. */
async function updateEmbedded(tabId: number, matches: (url: string) => boolean,
  action: typeof ACTIONS.ACCESS_GRANTED | typeof ACTIONS.TEARDOWN | "restore"): Promise<void> {
  const frames = await browser.webNavigation.getAllFrames({ tabId }).catch(() => null);
  for (const frame of frames ?? []) {
    if (frame.frameId === 0 || !matches(frame.url)) continue;
    if (action === "restore") {
      await injectDocument(tabId, frame, BOOTSTRAP);
      continue;
    }
    if (action === ACTIONS.ACCESS_GRANTED && !await injectDocument(tabId, frame)) continue;
    await browser.tabs.sendMessage(tabId, { action }, documentTarget(frame)).catch(() => undefined);
  }
}

/**
 * Stop every tab this extension may no longer read. A tab whose URL we cannot see is one
 * we have no permission for — that is the same test — so the pass is written the safe way
 * round: anything not covered by what is still granted is told to stop.
 */
async function stopWithdrawnTabs(removed: string[]): Promise<void> {
  // When a fresh list is temporarily unavailable, use the withdrawal event
  // for visible URLs. Unrelated sites must not lose their results.
  const remaining = await grantedMatches().catch(() => null);
  const gone = matcher(removed);
  const keep = remaining && matcher(remaining);
  const tabs = await browser.tabs.query({}).catch(() => []);
  const parents: number[] = [];
  for (const tab of tabs) {
    if (tab.id == null || tab.discarded || !documentAuthority.mayHaveReader(tab.id)) continue;
    if (documentAuthority.hasOnce(tab.id) || (tab.url && (keep ? keep(tab.url) : !gone(tab.url)))) {
      parents.push(tab.id);
    } else {
      void browser.tabs.sendMessage(tab.id, { action: ACTIONS.TEARDOWN }).catch(() => undefined);
    }
  }
  // A sleeping MV3 worker has forgotten the ports of already marked frames.
  // A grant for their parent must not keep the withdrawn frames running.
  for (const tabId of parents) {
    await updateEmbedded(tabId, url => gone(url) && !keep?.(url), ACTIONS.TEARDOWN);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Runs in the page's isolated world, ahead of the script itself — see ON_DEMAND in
 * entrypoints/content.ts. Injected as a function, so it carries no bundled code.
 *
 * A page that already holds a running script is left alone: the probe can miss one that
 * has not added its message listener yet (its main() is still reading the settings), and
 * marking THAT page would quietly stop an ordinary run on a site the user has granted. So is
 * a frame whose stub runs (entrypoints/frame.content.ts): it is a granted frame, waiting for
 * text before it asks for the script.
 */
function markOnDemand(): {session:string;url:string} {
  const world = window as unknown as Record<string, unknown>;
  if (world.__anagramContentScript !== true && world.__anagramFrame !== true) world.__anagramOnDemand = true;
  if (typeof world.__anagramDocumentSession !== "string") world.__anagramDocumentSession = crypto.randomUUID();
  return {session:world.__anagramDocumentSession as string,url:location.href};
}

/**
 * Put the content script in the frame whose stub asked for it (entrypoints/frame.content.ts):
 * a granted top document with reading surfaces, or a large enough child with text. Into that document only —
 * the frame may have gone on to another since — and only while its address is granted.
 */
export async function readFrame(sender: AccessSender): Promise<boolean> {
  const tabId = sender.tab?.id;
  const frameId = sender.frameId;
  const address = pageAddress(sender);
  if (tabId === undefined || frameId === undefined || !address) return false;
  if (!matchesAny(await grantedMatches().catch(() => []), address)) return false;
  return injectDocument(tabId, { frameId, documentId: sender.documentId });
}

function injectDocument(
  tabId: number,
  { frameId, documentId }: { frameId: number; documentId?: string },
  file: typeof CONTENT_SCRIPT | typeof BOOTSTRAP = CONTENT_SCRIPT,
): Promise<boolean> {
  // Firefox names no documents: there, the frame.
  const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] };
  return browser.scripting.executeScript({ target, files: [file] }).then(() => {
    if (file === CONTENT_SCRIPT) documentAuthority.injected(tabId);
    return true;
  }, () => false);
}

/** A page in the back/forward cache can miss both grant and withdrawal messages. */
export async function restoredAccess(sender: AccessSender): Promise<boolean> {
  const address = pageAddress(sender);
  if (sender.tab?.id === undefined || !address) return false;
  documentAuthority.injected(sender.tab.id);
  return matchesAny(await grantedMatches(), address);
}

/** Ask the listener that will receive the action. */
async function ping(tabId: number, target: ReturnType<typeof documentTarget>): Promise<boolean> {
  try {
    const reply = (await browser.tabs.sendMessage(tabId, { action: ACTIONS.PING }, target)) as
      | PingReply
      | undefined;
    return reply?.ok === true;
  } catch {
    return false;
  }
}

/**
 * Make sure the content script is running in this tab, and say whether it is.
 *
 * Every worker path that talks to a tab's content script goes through here: with a grant
 * the script is already there and this is one message; with none, the action the user just
 * performed — a context-menu click, a keyboard command, opening the popup — has given the
 * extension `activeTab`, which is enough to inject into that one tab and no other. The
 * injected script is an ordinary run: it reads the settings and the site rules like any
 * other page, and it is gone when the tab navigates.
 *
 * A caller that has something to say should say it whether this returns true or false: a
 * page nobody may inject into (an extension page of our own, a browser page) can still be
 * listening on its own account.
 */
export async function ensureInjected(tabId: number): Promise<boolean> {
  return (await prepareInjection(tabId)) !== null;
}

/**
 * A small editor in a frame may have only the lightweight bootstrap. Its
 * parent answering a ping says nothing about the editor. Keep the whole
 * operation in the selected frame, including the one-time access grant.
 */
export async function requestSelection(tabId: number, frameId: number): Promise<boolean> {
  const target = await prepareInjection(tabId, frameId);
  if (!target) return false;
  await browser.tabs.sendMessage(tabId, { action: ACTIONS.ANALYZE_SELECTION }, target);
  return true;
}

async function prepareInjection(tabId: number, frameId?: number): Promise<ReturnType<typeof documentTarget> | null> {
  const scope = frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
  // The flag first, in the same isolated world the content script will read it from: a
  // script that arrives this way analyzes nothing until the action asks it to, exactly as
  // it behaves on a site the user has switched off.
  const identities = await browser.scripting
    .executeScript({ target: scope, func: markOnDemand })
    .catch(() => frameId === undefined
      ? browser.scripting.executeScript({ target: { tabId }, func: markOnDemand }).catch(() => [])
      : []);
  const selected = frameId === undefined ? undefined : identities.find((item) => item.frameId === frameId);
  if (frameId !== undefined && !selected?.result) return null;
  const target = selected ? documentTarget(selected) : { frameId: 0 };
  const matches = await grantedMatches().catch(()=>[]);
  for (const identity of identities) {
    const value=identity.result;
    if (value && !matchesAny(matches,value.url)) documentAuthority.grantOnce({tabId,frameId:identity.frameId,
      documentId:identity.documentId,session:value.session,url:value.url});
  }
  if (await ping(tabId, target)) { documentAuthority.injected(tabId); return target; }
  const injected = await browser.scripting
    .executeScript({
      target: selected?.documentId ? { tabId, documentIds: [selected.documentId] } : scope,
      files: [CONTENT_SCRIPT],
    })
    // activeTab covers the frames of the tab it was granted for, but a page that refuses
    // an all-frames injection is still worth the top frame on its own.
    .catch(() => frameId === undefined
      ? browser.scripting.executeScript({ target: { tabId }, files: [CONTENT_SCRIPT] }).catch(() => null)
      : null);
  if (injected === null) return null;
  documentAuthority.injected(tabId);
  for (let i = 0; i < PING_TRIES; i++) {
    if (await ping(tabId, target)) return target;
    await sleep(PING_GAP_MS);
  }
  return null;
}

/**
 * Wire the worker to the grants. Called synchronously from the background entry, because
 * MV3 wakes a worker by re-running it and a listener added later would miss the event
 * that woke it.
 */
/** How long a document that a new one replaced in its tab keeps its session: long enough for
 *  what it says as it goes to arrive. */
const LEAVING_MS = 2000;

export function installAccess(): void {
  browser.permissions.onAdded.addListener((added) => {
    const origins = browsingOrigins(added.origins);
    if (!origins.length) return;
    documentAuthority.grantsAdded();
    void syncRegistration().then(() => injectGranted(origins));
  });
  browser.permissions.onRemoved.addListener((removed) => {
    // Abort affected documents synchronously; registration changes can await the browser.
    const origins = browsingOrigins(removed.origins);
    if (!origins.length) return;
    documentAuthority.revoke(origins);
    void syncRegistration().then(() => stopWithdrawnTabs(origins));
  });
  // An update wipes dynamic registrations; a browser restart brings back the persisted
  // one, which is re-asserted anyway in case a grant changed while the browser was shut.
  browser.runtime.onInstalled.addListener(({ reason }) => {
    void syncRegistration().then(() => reason === "update" ? injectGranted() : undefined);
  });
  browser.runtime.onStartup?.addListener(() => void syncRegistration());
  browser.tabs.onRemoved.addListener((tabId) => documentAuthority.forget(tabId));
  // A new document in the tab ends the sessions of the old one: when it commits, not when a
  // tab reports "loading", which Chrome also reports for a single-page site's route change
  // (history.pushState) — the same document, whose session, and whatever it had in flight
  // (a batch, the reading log's last message of a visit), must not be cut off.
  browser.webNavigation.onCommitted.addListener(({tabId,frameId}) => { if(frameId === 0) documentAuthority.forget(tabId, LEAVING_MS); });
  documentAuthority.install();
  // And once per worker life: the grant may have landed while this worker was evicted.
  void syncRegistration();
}
