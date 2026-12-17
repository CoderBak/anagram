// lib/backend/warmup.ts — the in-browser engine warmed where it will be needed.
//
// The in-browser engine lets its model go after five idle minutes, and the page that asks next
// waits about two seconds for it to load again. So when the tab in front starts navigating to a
// page Anagram reads (its site granted and switched on, where the content script runs), the
// background asks an engine that is set up but idle to start loading (the engine's `warm`), in
// parallel with the page. Nothing else warms it: not a tab switch, not a tab in the background,
// not a site Anagram does not read, not the local engine. The engine treats a model loaded this
// way like any other, and lets it go again after the idle time if nothing asks for it.
import type { BackendStatus } from "../messaging/protocol";

export interface Navigation {
  tabId: number;
  frameId: number;
  url: string;
  /** Chrome's; a prerendered page is not the tab in front. */
  documentLifecycle?: string;
}

export interface WarmupOptions {
  /** The engine in use (lib/backend/engines.ts). */
  engine(): Promise<"native" | "inbrowser" | null>;
  /** Whether Anagram reads this page: its site granted and switched on. */
  reads(url: string): Promise<boolean>;
  /** The tab's active state and last committed address, when available. */
  tab(tabId: number): Promise<{active: boolean; url?: string}>;
  /** The engine's state as the background last knew it, without asking. */
  known(): BackendStatus["active"];
  /** Whether the engine is running (its offscreen document is there), so that asking it cannot
   *  start it: a request starts an engine that is not, and one that went away mid-download,
   *  as when the browser closed, would carry on with the download. */
  running(): Promise<boolean>;
  /** Ask the engine how it is (a health read, which never loads the model). */
  ask(): Promise<BackendStatus["active"]>;
  /** Ask the engine to start loading. */
  warm(): Promise<unknown>;
}

/** The navigation listener: whether it asked the engine to warm up. Never rejects. */
export function createWarmup(options: WarmupOptions): (navigation: Navigation) => Promise<boolean> {
  return async ({ tabId, frameId, url, documentLifecycle }) => {
    try {
      if (frameId !== 0 || tabId < 0 || documentLifecycle === "prerender" || !/^https?:/.test(url)) return false;
      if ((await options.engine()) !== "inbrowser") return false;
      if (!(await options.reads(url))) return false;
      const tab = await options.tab(tabId);
      // A reload or discard restore may need only saved results. The address
      // is a hint for speculative loading only. New text still wakes the model.
      if (!tab.active || tab.url === url) return false;
      // Idle, or thought loaded: the engine may have let the model go since, and a warm-up of a
      // loaded engine changes nothing. Not known since the background woke: asked, if it is
      // running. Not set up, downloading, loading, failing, or not running: nothing to warm, and
      // nothing is started.
      let state = options.known();
      if (state !== "idle" && state !== "server" && (await options.running())) state = await options.ask();
      if (state !== "idle" && state !== "server") return false;
      await options.warm();
      return true;
    } catch {
      return false;
    }
  };
}
