// test/node/popupState.test.ts — the popup leads with ONE action, and it is the right one.
//
// The popup opens over every kind of page there is, and the button at the top of it is the
// whole of what a new reader is offered: Anagram installs able to read no site, so the page
// under the popup is usually one it is doing nothing on. Every combination of the five
// facts the popup can know is settled here rather than in a browser, because four of the
// five states need a page no test browser can produce (a PDF tab, a browser page, a dead
// daemon, no tab at all).
import { describe, expect, it } from "vitest";
import { ACTION_LABEL, popupEngineState, popupLead, type PageFacts } from "../../entrypoints/popup/state";
import type { BackendStatus } from "../../lib/messaging/protocol";

/** An ordinary granted http(s) page with Anagram running on it, as the base to vary. */
const RUNNING: PageFacts = {
  hasTab: true,
  pattern: "https://example.com/*",
  pdfTab: false,
  pdfReadable: true,
  tab: { enabled: true },
  daemon: "up",
};

const lead = (over: Partial<PageFacts>) => popupLead({ ...RUNNING, ...over });

describe("what the popup leads with", () => {
  it("allows analysis during native model loading and keeps browser setup visible", () => {
    const loading: BackendStatus = {active:"loading", model:null, engine:"native",
      server:{ok:false, checkedAt:1, code:"engine_loading"}};
    expect(lead({tab:null, daemon:popupEngineState(loading)}).action).toBe("analyze");
    const setup = {state:"loading" as const, percent:100};
    expect(lead({tab:null, setup, daemon:popupEngineState({...loading, engine:"inbrowser", setup})}).action).toBe("setup");
    expect(popupEngineState({...loading, active:"down", server:{ok:false, checkedAt:2, code:"not_ready"}})).toBe("down");
  });

  it("offers another look at a page it is already reading", () => {
    // Not the main event: the page is already doing what it is there to do.
    expect(lead({})).toEqual({ action: "rescan", primary: false, status: "counts" });
  });

  it("treats Anagram's own reader as a page with no site: its results, or reading it on request", () => {
    // The reader's address is no site's, so there is no pattern to grant; it answers for itself.
    expect(lead({ pattern: null, tab: { enabled: true, reader: true } })).toEqual({ action: "rescan", primary: false, status: "counts" });
    expect(lead({ pattern: null, tab: { enabled: false, reader: true } })).toEqual({ action: "analyze", primary: true, status: "off" });
    // A scan: nothing to read on it, so neither a rescan nor a one-off run, only another file.
    expect(lead({ pattern: null, tab: { enabled: false, reader: true, noText: true } })).toEqual({ action: "openReader", primary: false, status: "noText" });
  });

  it("offers the one run that needs no permission on a page it is off for", () => {
    // Switched off by a rule: the content script is there and says so.
    expect(lead({ tab: { enabled: false } })).toEqual({
      action: "analyze",
      primary: true,
      status: "off",
    });
    // Nothing granted for this site at all — nobody answered, which is every page on a
    // fresh install. The offer is the same one, and it writes nothing either.
    expect(lead({ tab: null })).toEqual({ action: "analyze", primary: true, status: "off" });
  });

  it("offers the reading mode on a PDF tab, and nothing else", () => {
    // Before the on/off state: the tab itself holds no text to score, so "Rescan page"
    // there would be a button that cannot do anything.
    expect(lead({ pdfTab: true })).toEqual({ action: "readPdf", primary: true, status: "none" });
    expect(lead({ pdfTab: true, tab: { enabled: false } })).toEqual({
      action: "readPdf",
      primary: true,
      status: "none",
    });
    // A local PDF without file URL access still has a single-file picker fallback.
    expect(lead({ pdfTab: true, pdfReadable: false })).toEqual({
      action: "openReader",
      primary: false,
      status: "fileAccess",
    });
  });

  it("says why nothing is read on a page the browser has translated, and offers no run", () => {
    // Neither a rescan nor a one-off run reads the translator's text, on or off.
    const translated = { action: "openReader", primary: false, status: "translated" };
    expect(lead({ tab: { enabled: true, translated: true } })).toEqual(translated);
    expect(lead({ tab: { enabled: false, translated: true } })).toEqual(translated);
    // An engine that is not ready still comes first.
    expect(lead({ tab: { enabled: true, translated: true }, daemon: "down" })).toEqual({
      action: "retry",
      primary: true,
      status: "daemon",
    });
  });

  it("falls back to a PDF from this computer where nothing can run", () => {
    // A browser page, the web store, a `file:` URL: no origin pattern covers them.
    expect(lead({ pattern: null, tab: null })).toEqual({
      action: "openReader",
      primary: false,
      status: "unsupported",
    });
    // The popup opened with no active tab behind it at all.
    expect(lead({ hasTab: false, pattern: null, tab: null })).toEqual({
      action: "openReader",
      primary: false,
      status: "noTab",
    });
  });

  it("offers setup on ordinary pages when the engine is unavailable", () => {
    // Nothing anywhere can be scored while it is silent, so every page offers the same
    // one thing — and the status line beside it carries the command that fixes it.
    for (const over of [{}, { tab: null }, { pattern: null }, { hasTab: false }]) {
      expect(lead({ ...over, daemon: "down" })).toEqual({
        action: "retry",
        primary: true,
        status: "daemon",
      });
      expect(lead({ ...over, daemon: "mismatch" })).toEqual({
        action: "retry",
        primary: true,
        status: "daemon",
      });
    }
  });

  it("offers the setup page where no engine is set up yet, or the in-browser one is not, on every page but a PDF", () => {
    // The worker says what setup is doing; for the local engine it never sets `setup`. "error":
    // the model is there and did not start, which the setup page says more of, with Retry.
    for (const state of ["needed", "downloading", "paused", "failed", "loading", "error"] as const) {
      const setup = { state, percent: 45 };
      for (const over of [{}, { tab: null }, { pattern: null }, { hasTab: false }]) {
        expect(lead({ ...over, daemon: "down", setup })).toEqual({ action: "setup", primary: true, status: "setup" });
      }
      expect(lead({ pdfTab: true, daemon: "down", setup })).toEqual({ action: "readPdf", primary: true, status: "none" });
      // An engine that answers has nothing left to set up, whatever was last said.
      expect(lead({ daemon: "up", setup })).toEqual({ action: "rescan", primary: false, status: "counts" });
    }
    expect(lead({ daemon: "down", setup: null })).toEqual({ action: "retry", primary: true, status: "daemon" });
  });

  it("offers Retry where the local engine kept crashing, on every page but a PDF", () => {
    // The popup puts the in-browser engine beside it (./main.ts) where the device runs it.
    for (const over of [{}, { tab: null }, { pattern: null }, { hasTab: false }]) {
      expect(lead({ ...over, daemon: "down", crashed: true })).toEqual({ action: "retryEngine", primary: true, status: "crashed" });
    }
    expect(lead({ pdfTab: true, daemon: "down", crashed: true })).toEqual({ action: "readPdf", primary: true, status: "none" });
    expect(lead({ daemon: "up", crashed: true })).toEqual({ action: "rescan", primary: false, status: "counts" });
  });

  it("keeps PDF reading available before engine setup and with the engine stopped", () => {
    for (const daemon of ["down", "mismatch"] as const) {
      expect(lead({ pdfTab: true, daemon })).toEqual({ action: "readPdf", primary: true, status: "none" });
      expect(lead({ pdfTab: true, pdfReadable: false, daemon })).toEqual({ action: "openReader", primary: false, status: "fileAccess" });
    }
  });

  it("answers every page with one labelled action, and says counts only where there are some", () => {
    // Every combination of the facts, not a chosen few: the popup has to have an answer
    // for each of them, that answer has to have a label, and the two properties the
    // rebuild is for have to hold — a filled button only ever starts something, and the
    // counts line only ever appears over the button that re-reads a running page.
    const bools = [true, false];
    const seen = new Set<string>();
    let total = 0;
    for (const hasTab of bools)
      for (const pattern of ["https://example.com/*", null])
        for (const pdfTab of bools)
          for (const pdfReadable of bools)
            for (const tab of [null, { enabled: true }, { enabled: false }])
              for (const daemon of ["up", "down", "mismatch"] as const) {
                const got = popupLead({ hasTab, pattern, pdfTab, pdfReadable, tab, daemon });
                total += 1;
                seen.add(got.action);
                expect(ACTION_LABEL[got.action]).toBeTruthy();
                if (got.primary) expect(["analyze", "readPdf", "retry"]).toContain(got.action);
                expect(got.status === "counts").toBe(got.action === "rescan");
              }
    expect(total).toBe(144);
    // All five buttons are reachable without the in-browser engine's setup — none of them is
    // dead code — and its setup is the sixth.
    expect([...seen].sort()).toEqual(["analyze", "openReader", "readPdf", "rescan", "retry"]);
    expect(ACTION_LABEL.setup).toBeTruthy();
  });
});
