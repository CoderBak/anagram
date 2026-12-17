// test/node/accessWorker.test.ts — the worker's half of optional site access.
//
// The browser suites exercise preapproved hosts and the real toolbar. Simulate the
// browser APIs here for rejected calls, concurrent events and browser differences.
import { describe, expect, it, beforeEach, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { ACTIONS } from "../../lib/messaging/protocol";
import { ALL_SITES, matchesAny } from "../../lib/access/patterns";
import { ensureInjected, installAccess, readFrame, requestSelection, restoredAccess, syncRegistration } from "../../lib/access/worker";
import { documentAuthority } from "../../lib/access/authority";

const SCRIPT = "/content-scripts/content.js";
const SHADOW_SCRIPT = "/content-scripts/shadow.js";
const SHADOW_PORT = "/content-scripts/shadowPort.js";
const FRAME_SCRIPT = "/content-scripts/frame.js";

interface Listener<A extends unknown[]> {
  addListener(fn: (...args: A) => void): void;
  emit(...args: A): void;
}

function event<A extends unknown[]>(): Listener<A> {
  const fns: ((...args: A) => void)[] = [];
  return {
    addListener: (fn) => void fns.push(fn),
    emit: (...args) => fns.forEach((fn) => fn(...args)),
  };
}

/** A tab as the fake browser knows it. `url` is undefined where we may not read it —
 *  which is exactly how a real tab looks once its site has been withdrawn. */
interface Tab {
  id: number;
  url?: string;
  /** Is a content script listening in it? */
  script?: boolean;
  /** Refuse an injection, the way a browser page does. */
  closed?: boolean;
  discarded?: boolean;
  /** The addresses of its subframes, as webNavigation reports them. */
  frames?: string[];
  /** Firefox reports frame numbers without document IDs. */
  noDocumentId?: boolean;
  /** WebKit can run a script but fail to serialize its result. */
  resultError?: boolean;
}

/** Everything the module touches, recorded. `origins` starts empty because the
 *  extension requires no host permission of its own: what the browser reports granted is
 *  what the user granted. */
function environment(tabs: Tab[] = [], origins: string[] = [], opts: { refuseMainWorld?: boolean; refuseFallback?: boolean } = {}) {
  const registered: { id: string; matches: string[]; js: string[]; world?: string; allFrames?: boolean; matchOriginAsFallback?: boolean }[] = [];
  const calls = {
    /** The content script's matches, per register / update call. Its page-world companion
     *  follows it, and is checked on its own below. */
    register: [] as string[][],
    update: [] as string[][],
    unregister: 0,
    injected: [] as { tabId: number; allFrames: boolean; func: boolean; documentIds?: string[]; frameIds?: number[] }[],
    sent: [] as { tabId: number; action: string; frameId?: number; documentId?: string }[],
  };
  const onAdded = event<[{ origins?: string[] }]>();
  const onRemoved = event<[{ origins?: string[] }]>();
  const onInstalled = event<[{ reason: string }]>();
  const onStartup = event<[]>();
  const onTabRemoved = event<[number]>();
  const onTabUpdated = event<[number,{status?:string}]>();

  const permissions = {
    getAll: async () => ({ permissions: [], origins: [...origins] }),
    onAdded,
    onRemoved,
  };
  const scripting = {
    getRegisteredContentScripts: async ({ ids }: { ids: string[] }) =>
      registered.filter((s) => ids.includes(s.id)),
    registerContentScripts: async (scripts: typeof registered) => {
      for (const script of scripts) {
        if (opts.refuseMainWorld && script.world === "MAIN") throw new Error("Unexpected property \"world\"");
        if (opts.refuseFallback && "matchOriginAsFallback" in script) throw new Error("Unexpected property \"matchOriginAsFallback\"");
        if (registered.some((s) => s.id === script.id)) throw new Error("Duplicate script ID");
        if (script.id === "anagram-content") calls.register.push(script.matches);
        registered.push({ ...script });
      }
    },
    updateContentScripts: async (scripts: typeof registered) => {
      for (const script of scripts) {
        if (opts.refuseMainWorld && script.world === "MAIN") throw new Error("Unexpected property \"world\"");
        if (opts.refuseFallback && "matchOriginAsFallback" in script) throw new Error("Unexpected property \"matchOriginAsFallback\"");
        const found = registered.find((s) => s.id === script.id);
        if (!found) throw new Error("No script with ID");
        Object.assign(found, script);
        if (script.id === "anagram-content") calls.update.push(script.matches);
      }
    },
    unregisterContentScripts: async ({ ids }: { ids: string[] }) => {
      calls.unregister += 1;
      for (let i = registered.length - 1; i >= 0; i--) {
        if (ids.includes(registered[i]!.id)) registered.splice(i, 1);
      }
    },
    executeScript: async ({
      target,
      files,
    }: {
      target: { tabId: number; allFrames?: boolean; documentIds?: string[]; frameIds?: number[] };
      files?: string[];
      func?: () => void;
    }) => {
      const tab = tabs.find((t) => t.id === target.tabId);
      if (!tab || tab.closed) throw new Error("Cannot access contents of the page");
      calls.injected.push({
        tabId: target.tabId,
        allFrames: target.allFrames === true,
        func: files === undefined,
        ...(target.documentIds ? { documentIds: target.documentIds } : {}),
        ...(target.frameIds ? { frameIds: target.frameIds } : {}),
      });
      if (files) tab.script = true;
      if (target.allFrames && tab.resultError) {
        return [tab.url, ...(tab.frames ?? [])].map((_, frameId) => ({
          frameId, documentId: `doc-${tab.id}-${frameId}`, error: "script error", result: null,
        }));
      }
      const frameId = target.frameIds?.[0] ?? 0;
      const url = (frameId ? tab.frames?.[frameId - 1] : tab.url) ?? "https://one-shot.test/";
      return [{
        frameId, documentId: tab.noDocumentId ? undefined : `doc-${tab.id}-${frameId}`,
        result: files ? null : {session: crypto.randomUUID(), url},
      }];
    },
  };
  const tabsApi = {
    query: async (info: { url?: string[] }) => {
      const selected = info.url ? tabs.filter((t) => matchesAny(info.url!, t.url)) : tabs;
      return selected.map(({ id, url, discarded }) => ({ id, url, discarded }));
    },
    sendMessage: async (tabId: number, message: { action: string }, target?: {frameId?: number; documentId?: string}) => {
      calls.sent.push({ tabId, action: message.action, ...target });
      const tab = tabs.find((t) => t.id === tabId);
      if (!tab?.script) throw new Error("Could not establish connection");
      return message.action === ACTIONS.PING ? { ok: true } : undefined;
    },
    onRemoved: onTabRemoved,
    onUpdated: onTabUpdated,
  };

  const webNavigation = {
    onCommitted: event<[{ tabId: number; frameId: number }]>(),
    getAllFrames: async ({ tabId }: { tabId: number }) => {
      const tab = tabs.find((t) => t.id === tabId);
      if (!tab) throw new Error("No tab with id");
      return [{ frameId: 0, url: tab.url ?? "" }, ...(tab.frames ?? []).map((url, i) => ({ frameId: i + 1, url }))];
    },
  };

  Object.assign(fakeBrowser as unknown as Record<string, unknown>, {
    permissions,
    scripting,
    tabs: tabsApi,
    webNavigation,
  });
  Object.assign((fakeBrowser as unknown as { runtime: Record<string, unknown> }).runtime, {
    onInstalled,
    onStartup,
    onConnect: event<[unknown]>(),
  });

  return {
    calls,
    registered,
    tabs,
    events: { onAdded, onRemoved, onInstalled, onStartup, onTabUpdated, onCommitted: webNavigation.onCommitted },
    /** What the browser reports as granted from now on. */
    grant(...added: string[]) {
      origins = [...new Set([...origins, ...added])];
    },
    withdraw(...gone: string[]) {
      origins = origins.filter((o) => !gone.includes(o));
    },
  };
}

/** Let every promise the module chained settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => fakeBrowser.reset());

describe("the registration follows the grant", () => {
  it("registers nothing at all while no site is granted", async () => {
    const env = environment();
    installAccess();
    await settle();
    expect(env.calls.register).toEqual([]);
    expect(env.registered).toEqual([]);
  });

  it("registers on exactly the granted origins: the content script in a page's top frame, the frames' stub in every frame", async () => {
    const env = environment();
    env.grant("https://example.com/*");
    await syncRegistration();
    expect(env.calls.register).toEqual([["https://example.com/*"]]);
    expect(env.registered[0]).toMatchObject({
      id: "anagram-content",
      js: ["/content-scripts/top.js"],
      allFrames: false,
      runAt: "document_end",
      persistAcrossSessions: true,
    });
    expect(env.registered[1]).toMatchObject({
      id: "anagram-frame",
      matches: ["https://example.com/*"],
      js: [FRAME_SCRIPT],
      allFrames: true,
      runAt: "document_end",
      persistAcrossSessions: true,
    });
  });

  it("brings the content script an earlier version registered in every frame back to the top frame", async () => {
    const env = environment();
    env.grant("https://example.com/*");
    env.registered.push({ id: "anagram-content", matches: ["https://example.com/*"], js: [SCRIPT], allFrames: true, matchOriginAsFallback: true });
    await syncRegistration();
    expect(env.calls.update).toEqual([["https://example.com/*"]]);
    expect(env.registered.find((s) => s.id === "anagram-content")?.allFrames).toBe(false);
    expect(env.registered.find((s) => s.id === "anagram-frame")?.allFrames).toBe(true);
  });

  it("reaches a granted page's srcdoc, about:blank and blob: frames too, and still registers where that is refused", async () => {
    const env = environment();
    env.grant("https://example.com/*");
    await syncRegistration();
    expect(env.registered.map((s) => [s.id, s.matchOriginAsFallback])).toEqual([["anagram-content", true], ["anagram-frame", true], ["anagram-port", true], ["anagram-shadow", true]]);
    // Chrome before 119 knows no such option and refuses the whole script over it.
    const old = environment([], [], { refuseFallback: true });
    old.grant("https://example.com/*");
    await syncRegistration();
    expect(old.registered.map((s) => [s.id, s.matchOriginAsFallback])).toEqual([["anagram-content", undefined], ["anagram-frame", undefined], ["anagram-port", undefined], ["anagram-shadow", undefined]]);
  });

  it("updates a registration made without the frames option", async () => {
    // What an earlier version left registered, if an update did not wipe it.
    const env = environment();
    env.grant("https://example.com/*");
    env.registered.push({ id: "anagram-content", matches: ["https://example.com/*"], js: [SCRIPT] });
    await syncRegistration();
    expect(env.calls.update).toEqual([["https://example.com/*"]]);
    expect(env.registered.find((s) => s.id === "anagram-content")?.matchOriginAsFallback).toBe(true);
  });

  it("registers the page-world companion on the same origins, ahead of the page's scripts", async () => {
    const env = environment();
    env.grant("https://example.com/*");
    await syncRegistration();
    expect(env.registered.find((s) => s.id === "anagram-shadow")).toMatchObject({
      matches: ["https://example.com/*"],
      js: [SHADOW_SCRIPT],
      allFrames: true,
      runAt: "document_start",
      world: "MAIN",
      persistAcrossSessions: true,
    });
    // Its isolated listener runs first: scripts of one moment run in the order registered.
    expect(env.registered.map((s) => s.id)).toEqual(["anagram-content", "anagram-frame", "anagram-port", "anagram-shadow"]);
    expect(env.registered.find((s) => s.id === "anagram-port")).toMatchObject({
      matches: ["https://example.com/*"],
      js: [SHADOW_PORT],
      allFrames: true,
      runAt: "document_start",
      persistAcrossSessions: true,
    });
    expect(env.registered.find((s) => s.id === "anagram-port")?.world).toBeUndefined();
    env.grant(...ALL_SITES);
    await syncRegistration();
    expect(env.registered.find((s) => s.id === "anagram-shadow")?.matches).toEqual(["https://example.com/*", ...ALL_SITES]);
    expect(env.registered.find((s) => s.id === "anagram-port")?.matches).toEqual(["https://example.com/*", ...ALL_SITES]);
    expect(env.registered.map((s) => s.id)).toEqual(["anagram-content", "anagram-frame", "anagram-port", "anagram-shadow"]);
    env.withdraw("https://example.com/*", ...ALL_SITES);
    await syncRegistration();
    expect(env.registered).toEqual([]);
  });

  it("puts the page-world script back behind its listener when an earlier version registered it alone", async () => {
    const env = environment();
    env.grant("https://example.com/*");
    env.registered.push({ id: "anagram-shadow", matches: ["https://example.com/*"], js: [SHADOW_SCRIPT], world: "MAIN", matchOriginAsFallback: true });
    await syncRegistration();
    expect(env.registered.map((s) => s.id)).toEqual(["anagram-content", "anagram-frame", "anagram-port", "anagram-shadow"]);
  });

  it("still registers the content script where the page world is refused", async () => {
    const env = environment([], [], { refuseMainWorld: true });
    env.grant("https://example.com/*");
    await syncRegistration();
    expect(env.registered.map((s) => s.id)).toEqual(["anagram-content", "anagram-frame"]);
  });

  it("never registers on the daemon's own hosts", async () => {
    // They are required permissions, so they are always granted; a content script there
    // would run on every page a local server puts out.
    const env = environment();
    await syncRegistration();
    expect(env.calls.register).toEqual([]);
    env.grant(...ALL_SITES);
    await syncRegistration();
    expect(env.calls.register).toEqual([ALL_SITES]);
  });

  it("widens an existing registration instead of registering a second one", async () => {
    const env = environment();
    env.grant("https://a.com/*");
    await syncRegistration();
    env.grant(...ALL_SITES);
    await syncRegistration();
    expect(env.calls.register).toHaveLength(1);
    expect(env.calls.update).toEqual([["https://a.com/*", ...ALL_SITES]]);
    expect(env.registered).toHaveLength(4);
  });

  it("does nothing when a sync finds what is already registered", async () => {
    const env = environment();
    env.grant("https://a.com/*");
    await syncRegistration();
    await syncRegistration();
    await syncRegistration();
    expect(env.calls.register).toHaveLength(1);
    expect(env.calls.update).toEqual([]);
  });

  it("unregisters when the last site is withdrawn", async () => {
    const env = environment();
    env.grant(...ALL_SITES);
    await syncRegistration();
    env.withdraw(...ALL_SITES);
    await syncRegistration();
    expect(env.calls.unregister).toBe(1);
    expect(env.registered).toEqual([]);
    // And a second withdrawal event does not unregister what is already gone.
    await syncRegistration();
    expect(env.calls.unregister).toBe(1);
  });

  it("survives two events landing in the same tick", async () => {
    const env = environment();
    env.grant(...ALL_SITES);
    await Promise.all([syncRegistration(), syncRegistration(), syncRegistration()]);
    expect(env.calls.register).toHaveLength(1);
    expect(env.registered).toHaveLength(4);
  });

  it("re-asserts itself on install, on startup and when the worker wakes", async () => {
    // An update wipes dynamic registrations, and a worker can be evicted between the
    // grant and the call it was making.
    const env = environment();
    env.grant(...ALL_SITES);
    installAccess(); // the wake
    await settle();
    expect(env.calls.register).toHaveLength(1);
    env.registered.length = 0; // as an update leaves it
    env.events.onInstalled.emit({ reason: "update" });
    await settle();
    expect(env.calls.register).toHaveLength(2);
    env.registered.length = 0;
    env.events.onStartup.emit();
    await settle();
    expect(env.calls.register).toHaveLength(3);
  });

  it("restores only still-granted documents after an update, without reviving discarded tabs or one-off access", async () => {
    const env = environment([
      { id: 1, url: "https://read.test/story" },
      { id: 2, url: "https://other.test/", frames: ["https://other.test/ad", "https://read.test/thread"] },
      { id: 3, url: "https://read.test/old", discarded: true },
      { id: 4, url: "https://once.test/", script: true },
    ], ["https://read.test/*"]);
    installAccess();
    env.events.onStartup.emit();
    await settle();
    expect(env.calls.injected).toEqual([]);
    env.events.onInstalled.emit({ reason: "update" });
    await settle();
    expect(env.calls.injected).toEqual([
      { tabId: 1, allFrames: true, func: false },
      { tabId: 2, allFrames: false, frameIds: [2], func: false },
    ]);
    expect(env.calls.sent).toEqual([]);
  });
});

describe("a frame's stub asks for the content script", () => {
  const frame = (over: Record<string, unknown> = {}) => ({
    url: "https://example.com/embed", origin: "https://example.com", frameId: 3, documentId: "doc-frame", tab: { id: 1, url: "https://news.test/" }, ...over,
  });

  it("rechecks a restored frame's own grant without injecting into it again", async () => {
    const env = environment([{id: 1, url: "https://news.test/"}]);
    env.grant("https://news.test/*");
    expect(await restoredAccess(frame())).toBe(false);
    env.grant("https://example.com/*");
    expect(await restoredAccess(frame())).toBe(true);
    expect(await restoredAccess(frame({url:"about:srcdoc"}))).toBe(true);
    expect(await restoredAccess(frame({origin:"https://other.test"}))).toBe(false);
    env.withdraw("https://example.com/*");
    expect(await restoredAccess(frame())).toBe(false);
    expect(env.calls.injected).toEqual([]);
  });

  it("puts it in that frame's document alone, where the frame's address is granted", async () => {
    const env = environment([{ id: 1, url: "https://news.test/" }]);
    env.grant("https://example.com/*");
    expect(await readFrame(frame({frameId: 0}))).toBe(true);
    expect(env.calls.injected).toEqual([{ tabId: 1, allFrames: false, func: false, documentIds: ["doc-frame"] }]);
  });

  it("by the frame where the browser names no documents (Firefox)", async () => {
    const env = environment([{ id: 1, url: "https://news.test/" }]);
    env.grant("https://example.com/*");
    expect(await readFrame(frame({ documentId: undefined }))).toBe(true);
    expect(env.calls.injected).toEqual([{ tabId: 1, allFrames: false, func: false, frameIds: [3] }]);
  });

  it("an about:blank or srcdoc frame by the origin it took from its page", async () => {
    const env = environment([{ id: 1, url: "https://example.com/book" }]);
    env.grant("https://example.com/*");
    expect(await readFrame(frame({ url: "about:srcdoc" }))).toBe(true);
    expect(env.calls.injected).toHaveLength(1);
  });

  it("not where the frame's address is not granted, nor for a sandboxed frame or a closed page", async () => {
    const env = environment([{ id: 1, url: "https://news.test/" }, { id: 2, url: "https://example.com/", closed: true }]);
    env.grant("https://example.com/*");
    expect(await readFrame(frame({ url: "https://ads.test/slot", origin: "https://ads.test" }))).toBe(false);
    expect(await readFrame(frame({ url: "about:srcdoc", origin: "null" }))).toBe(false);
    expect(env.calls.injected).toEqual([]);
    expect(await readFrame(frame({ tab: { id: 2 } }))).toBe(false);
  });
});

describe("a grant reaches the tabs that are already open", () => {
  it("does not start reading when Safari announces a temporary toolbar grant", async () => {
    const env = environment([{id: 7, url: "https://example.com/article"}]);
    installAccess();
    await settle();
    env.events.onAdded.emit({origins: ["*://*.example.com/*"]});
    await settle();
    expect(env.calls.injected).toEqual([]);
    expect(env.calls.sent).toEqual([]);
    expect(env.calls.register).toEqual([]);
  });

  it("injects into them, all frames, and tells a one-off page it is an ordinary one now", async () => {
    const env = environment([
      { id: 1, url: "https://example.com/article" },
      { id: 2, url: "https://other.org/" },
    ]);
    installAccess();
    await settle();
    env.grant("https://example.com/*");
    env.events.onAdded.emit({ origins: ["https://example.com/*"] });
    await settle();
    expect(env.calls.register).toEqual([["https://example.com/*"]]);
    expect(env.calls.injected).toEqual([{ tabId: 1, allFrames: true, func: false }]);
    expect(env.calls.sent).toEqual([{ tabId: 1, documentId: "doc-1-0", action: ACTIONS.ACCESS_GRANTED }]);
  });

  it("uses frame access when WebKit cannot serialize the script's return value", async () => {
    const env = environment([{
      id: 1, url: "https://site.test/", script: true, resultError: true,
      frames: ["", "https://other.test/", "https://site.test/comments"],
    }]);
    installAccess();
    await settle();
    env.grant("https://site.test/*");
    env.events.onAdded.emit({ origins: ["https://site.test/*"] });
    await settle();
    expect(env.calls.sent).toEqual(["doc-1-0", "doc-1-3"].map(documentId =>
      ({ tabId: 1, documentId, action: ACTIONS.ACCESS_GRANTED })));
  });

  it("is not upset by the same grant arriving twice", async () => {
    const env = environment([{ id: 1, url: "https://example.com/" }]);
    installAccess();
    await settle();
    env.grant("https://example.com/*");
    env.events.onAdded.emit({ origins: ["https://example.com/*"] });
    env.events.onAdded.emit({ origins: ["https://example.com/*"] });
    await settle();
    expect(env.calls.register).toHaveLength(1);
    expect(env.calls.update).toEqual([]);
    expect(env.calls.injected).toHaveLength(2); // the script itself refuses the second run
  });

  it("reaches a page on another site that shows a frame of the granted one — a comment thread from Disqus", async () => {
    const env = environment([
      { id: 1, url: "https://blog.example/post", script: true, frames: ["https://disqus.com/embed/comments/?f=blog"] },
      { id: 2, url: "https://other.org/", script: true, frames: ["https://www.youtube.com/embed/x"] },
    ]);
    installAccess();
    await settle();
    env.grant("https://disqus.com/*");
    env.events.onAdded.emit({ origins: ["https://disqus.com/*"] });
    await settle();
    // An earlier withdrawal can leave this frame asleep. Only that frame
    // should receive a new grant, never the page that embeds it.
    expect(env.calls.injected).toEqual([{ tabId: 1, allFrames: false, frameIds: [1], func: false }]);
    expect(env.calls.sent).toEqual([{ tabId: 1, frameId: 1, action: ACTIONS.ACCESS_GRANTED }]);
  });

  it("ignores a grant that is not a site at all", async () => {
    // Firefox asks for clipboardWrite the same way, from the diagnostics menu.
    const env = environment([{ id: 1, url: "https://example.com/" }]);
    installAccess();
    await settle();
    env.events.onAdded.emit({ permissions: ["clipboardWrite"] } as { origins?: string[] });
    await settle();
    expect(env.calls.register).toEqual([]);
    expect(env.calls.injected).toEqual([]);
  });
});

describe("a withdrawal stops the pages at once", () => {
  it("clears a withdrawn embed after the worker forgot its ports, preserving the rest of the page", async () => {
    const env = environment([
      { id: 7, url: "https://site.test/", script: true, frames: ["https://site.test/item", "https://embed.test/comments"] },
    ]);
    env.grant("https://site.test/*");
    installAccess();
    await settle();
    env.events.onRemoved.emit({ origins: ["https://embed.test/*"] });
    await settle();
    expect(env.calls.sent).toEqual([{ tabId: 7, frameId: 2, action: ACTIONS.TEARDOWN }]);
  });

  it("uses the withdrawn sites when the permission list is temporarily unavailable", async () => {
    const env = environment([
      { id: 11, script: true },
      { id: 12, url: "https://gone.com/", script: true },
      { id: 13, url: "https://kept.com/", script: true },
    ]);
    env.grant("https://kept.com/*", "https://gone.com/*");
    installAccess();
    await settle();
    const read = vi.spyOn(fakeBrowser.permissions, "getAll").mockRejectedValue(new Error("worker restarting"));
    try {
      env.withdraw("https://gone.com/*");
      env.events.onRemoved.emit({ origins: ["https://gone.com/*"] });
      await settle();
      expect(env.calls.sent.filter(c => c.action === ACTIONS.TEARDOWN).map(c => c.tabId)).toEqual([11, 12]);
    } finally {
      read.mockRestore();
    }
  });

  it("ignores changes to permissions unrelated to site access", async () => {
    const env = environment([{ id: 1, script: true }]);
    installAccess();
    await settle();
    const read = vi.spyOn(fakeBrowser.permissions, "getAll");
    try {
      env.events.onRemoved.emit({});
      env.events.onAdded.emit({ origins: [] });
      await settle();
      expect(read).not.toHaveBeenCalled();
      expect(env.calls.sent).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it("tells every tab it may no longer read to tear itself down, and leaves the others alone", async () => {
    const env = environment([
      { id: 1, url: undefined, script: true }, // withdrawn: the URL is not ours to read
      { id: 2, url: "https://kept.com/", script: true },
      { id: 3, url: "chrome://extensions", script: false },
    ]);
    env.grant("https://kept.com/*", "https://gone.com/*");
    installAccess();
    await settle();
    env.withdraw("https://gone.com/*");
    env.events.onRemoved.emit({ origins: ["https://gone.com/*"] });
    await settle();
    const teardowns = env.calls.sent.filter((c) => c.action === ACTIONS.TEARDOWN);
    expect(teardowns.map((c) => c.tabId).sort()).toEqual([1, 3]);
    expect(env.calls.update).toEqual([["https://kept.com/*"]]);
  });

  it("leaves a page that was injected for one action alone", async () => {
    // It runs on `activeTab`, not on any grant, so no origin covers it and the pass above
    // would otherwise stop the very run the user just asked for.
    const env = environment([
      { id: 7, url: undefined },
      { id: 8, url: undefined, script: true },
    ]);
    env.grant("https://gone.com/*");
    installAccess();
    await settle();
    await ensureInjected(7);
    env.withdraw("https://gone.com/*");
    env.events.onRemoved.emit({ origins: ["https://gone.com/*"] });
    await settle();
    const stopped = env.calls.sent.filter((c) => c.action === ACTIONS.TEARDOWN).map((c) => c.tabId);
    expect(stopped).toEqual([8]);
  });
});

describe("ensureInjected", () => {
  it.each([true, false])("only starts and contacts the selected editor (frame IDs only: %s)", async (noDocumentId) => {
    const env = environment([{ id: 6, url: "https://a.com/", frames: ["https://a.com/editor"], noDocumentId }]);
    expect(await requestSelection(6, 1)).toBe(true);
    expect(env.calls.injected).toEqual([
      { tabId: 6, allFrames: false, func: true, frameIds: [1] },
      { tabId: 6, allFrames: false, func: false, ...(noDocumentId ? { frameIds: [1] } : { documentIds: ["doc-6-1"] }) },
    ]);
    const target = noDocumentId ? { frameId: 1 } : { documentId: "doc-6-1" };
    expect(env.calls.sent).toEqual([ACTIONS.PING, ACTIONS.PING, ACTIONS.ANALYZE_SELECTION].map(action => ({tabId: 6, action, ...target})));
  });

  it("does not fall back to selecting text in the parent if the editor is inaccessible", async () => {
    const env = environment([{ id: 6, url: "https://a.com/", closed: true, script: true }]);
    expect(await requestSelection(6, 2)).toBe(false);
    expect(env.calls.sent).toEqual([]);
  });

  it("says yes without injecting anything when the script is already there", async () => {
    const env = environment([{ id: 1, url: "https://a.com/", script: true }]);
    expect(await ensureInjected(1)).toBe(true);
    expect(env.calls.injected).toEqual([{tabId:1,allFrames:true,func:true}]);
  });

  it("marks the page as a one-off BEFORE the script arrives, then waits for it to answer", async () => {
    // The flag is what keeps an injected page from analyzing anything on its own: it has
    // to be in the isolated world before the script reads it.
    const env = environment([{ id: 4, url: "https://a.com/" }]);
    expect(await ensureInjected(4)).toBe(true);
    expect(env.calls.injected).toEqual([
      { tabId: 4, allFrames: true, func: true },
      { tabId: 4, allFrames: true, func: false },
    ]);
    expect(env.calls.sent.filter((c) => c.action === ACTIONS.PING).length).toBeGreaterThanOrEqual(2);
  });

  it("says no on a page nobody may inject into", async () => {
    const env = environment([{ id: 5, url: "chrome://extensions", closed: true }]);
    expect(await ensureInjected(5)).toBe(false);
    expect(env.calls.injected).toEqual([]);
  });
});

describe("a document's sessions end with the document", () => {
  it("last through a route change within the page, and end when a new document commits in the tab", async () => {
    const env = environment();
    installAccess();
    await settle();
    const forget = vi.spyOn(documentAuthority, "forget");
    // history.pushState: Chrome reports the tab "loading", and the document is the same one.
    env.events.onTabUpdated.emit(7, { status: "loading" });
    expect(forget).not.toHaveBeenCalled();
    // A frame's new document is the frame's own business.
    env.events.onCommitted.emit({ tabId: 7, frameId: 3 });
    expect(forget).not.toHaveBeenCalled();
    env.events.onCommitted.emit({ tabId: 7, frameId: 0 });
    expect(forget).toHaveBeenCalledWith(7, 2000);
    forget.mockRestore();
  });
});
