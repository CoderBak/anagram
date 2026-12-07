// Sites the walk cannot read: the Google Docs reading overlay refreshing in place, Google
// Drive's preview and a PDF in OneDrive's pdf.js preview read in place (lib/surfaces/), and an
// ordinary page that loads none of it. The sites' addresses are served from fixtures
// (test/fixtures/surfaces/, test/fixtures/docs-reading.mjs): nothing here is about reaching
// Google or Microsoft, only about what the content script does once it is on such a page.
//
//   npx playwright test scenarios-surfaces
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test as base, expect, BADGE_SEL, PARA, popupOver, settledChips } from "./kit.mjs";
import { docsReadingHtml } from "../fixtures/docs-reading.mjs";
import { DRIVE } from "../unit-surfaces.mjs";

const FIXTURES = join(import.meta.dirname, "..", "fixtures");

const test = base.extend({
  /** How many times each page asked for the surfaces chunk: the content script imports it by
   *  URL, which the browser attributes to the page. */
  chunkLoads: async ({ context }, use) => {
    const loads = new Map();
    const onRequest = (req) => {
      if (!/\/vendor\/surfaces\.min\.mjs$/.test(new URL(req.url()).pathname)) return;
      const page = req.frame()?.page();
      if (page) loads.set(page, (loads.get(page) ?? 0) + 1);
    };
    context.on("request", onRequest);
    await use(loads);
    context.off("request", onRequest);
  },
});

// The overlay shows a snapshot of the document, so its Refresh button reads the static view
// again and swaps the paper's content: the old paragraphs leave with their chips, the new ones
// arrive and are analyzed, and none of the overlay's own chrome is rebuilt. A failed re-read
// must leave the snapshot on screen and give the button back. A real document needs an
// account, and nothing here is about Google's own markup.
test("the Docs reading overlay re-reads the document in place, and a failed re-read leaves the snapshot on screen", async ({ context, page, tell }) => {
  const EDITOR = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Refresh fixture - Google Docs</title></head>
<body><button id="editor-control">Editor</button><canvas width="600" height="400"></canvas></body></html>`;
  const mobilebasic = (v) => docsReadingHtml([PARA(`DOCVERSION${v}ONE`), PARA(`DOCVERSION${v}TWO`)], v);
  let version = 1;
  let broken = false;
  let refused = 0;
  let holdNextRefresh;
  await context.route("https://docs.google.com/**", (route) => {
    const isStatic = route.request().url().includes("/mobilebasic");
    if (isStatic && holdNextRefresh) {
      holdNextRefresh(route);
      holdNextRefresh = undefined;
      return;
    }
    if (isStatic && broken) {
      refused++;
      return route.fulfill({ status: 500, contentType: "text/html", body: "no" });
    }
    return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: isStatic ? mobilebasic(version) : EDITOR });
  });
  const overlay = () =>
    page.evaluate((sel) => {
      const sr = document.getElementById("anagram-docs-overlay")?.shadowRoot;
      const paper = sr?.querySelector(".paper");
      const refresh = sr?.querySelector("#anagram-ovl-refresh");
      return {
        hosts: document.querySelectorAll("#anagram-docs-overlay").length,
        bars: sr ? sr.querySelectorAll(".bar").length : 0,
        // Count only the chips in the document body.
        chips: paper ? [...paper.querySelectorAll(sel)].filter((h) => h.shadowRoot?.querySelector(".pill:not(.pending)")).length : 0,
        v1: !!paper?.textContent.includes("DOCVERSION1"),
        v2: !!paper?.textContent.includes("DOCVERSION2"),
        title: sr?.querySelector(".bar .t")?.textContent ?? "",
        refreshable: refresh ? !refresh.disabled : false,
      };
    }, BADGE_SEL);
  const refresh = () => page.evaluate(() => document.getElementById("anagram-docs-overlay").shadowRoot.querySelector("#anagram-ovl-refresh").click());

  await page.goto("https://docs.google.com/document/d/ANAGRAMREFRESHFIXTURE/edit", { waitUntil: "load" });
  const report = async () => (await tell(page, { action: "getTabState", reportOffset: 0 }))?.report;
  await expect.poll(async () => (await report())?.pageAction?.label).toBe("Analyze document");
  await page.locator("#editor-control").focus();
  const current = await report();
  expect(await tell(page, { action: "runPageAction", documentId: current.documentId, id: current.pageAction.id })).toEqual({ ok: true });
  const rereads = "the Docs reading overlay re-reads the document in place";
  await expect.poll(overlay, { message: `${rereads} (opened)` }).toMatchObject({ v1: true, chips: 2 });

  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName(/v1/);
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await expect(page.locator("#anagram-ovl-close")).toBeFocused();
  await page.locator("#editor-control").evaluate((control) => control.focus());
  await expect(page.locator("#anagram-ovl-close")).toBeFocused();

  version = 2;
  await refresh();
  await expect.poll(overlay, { message: rereads }).toMatchObject({ hosts: 1, bars: 1, chips: 2, v1: false, v2: true, refreshable: true });
  expect((await overlay()).title, rereads).toContain("v2");

  broken = true;
  await refresh();
  const failed = "a failed re-read leaves the snapshot on screen";
  await expect.poll(() => refused, { message: `${failed} (the re-read was refused)` }).toBeGreaterThan(0);
  await expect.poll(overlay, { message: failed }).toMatchObject({ hosts: 1, chips: 2, v1: false, v2: true, refreshable: true });

  broken = false;
  const held = Promise.withResolvers();
  holdNextRefresh = held.resolve;
  await refresh();
  const delayed = await held.promise;
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("#editor-control")).toBeFocused();
  const reopened = await report();
  await tell(page, { action: "runPageAction", documentId: reopened.documentId, id: reopened.pageAction.id });
  await expect(dialog).toHaveAccessibleName(/v2/);
  const received = page.waitForResponse((response) => response.url().includes("/mobilebasic"));
  await delayed.fulfill({ contentType: "text/html", body: mobilebasic(1) });
  await (await received).finished();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(dialog).toHaveAccessibleName(/v2/);
});

test("Analyze document follows the selected Docs tab and shows counts only after reading", async ({ context, page, tell }) => {
  const baseUrl = "https://docs.google.com/document/u/1/d/ANAGRAMTABFIXTURE";
  await context.route("https://docs.google.com/document/d/ANAGRAMTABFIXTURE/**", route => route.fulfill({status: 403, body: "Different account"}));
  const tabs = { "t.0": "FIRSTTAB", "t.second": "SECONDTAB", "t.nested": "NESTEDTAB" };
  const editor = `<html lang="en"><title>Tabbed document</title><canvas></canvas><div role="tree">
    <div id="chapter-container-t.0"><div role="treeitem" aria-label="Introduction"></div></div>
    <div id="chapter-container-t.second"><div role="treeitem" aria-label="Results"></div>
      <div id="chapter-container-t.nested"><div role="treeitem" aria-label="Appendix"></div></div>
    </div></div></html>`;
  const tabHtml = (tab) => docsReadingHtml([PARA(tabs[tab] + "ONE"), PARA(tabs[tab] + "TWO")]);
  const reads = [];
  let holdRead;
  await context.route(baseUrl + "/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/edit")) {
      await route.fulfill({ contentType: "text/html", body: editor });
      return;
    }
    const tab = url.searchParams.get("tab");
    reads.push(tab);
    if (holdRead) {
      holdRead.resolve(route);
      holdRead = undefined;
      return;
    }
    await route.fulfill({ contentType: "text/html", body: tabHtml(tab) });
  });

  const switchTo = (tab) => page.evaluate((id) => history.pushState(null, "", "?tab=" + id), tab);
  const report = async () => (await tell(page, { action: "getTabState", reportOffset: 0 }))?.report;
  await page.goto(baseUrl + "/edit?tab=t.0");
  await expect.poll(async () => (await report())?.pageAction?.label).toBe("Analyze document");
  await switchTo("t.second");
  const idle = await popupOver(page);
  await expect(idle.locator("header.hdr #pageAction")).toHaveText("Analyze document");
  await expect(idle.locator("#status")).toBeHidden();
  await idle.locator("#pageAction").click();
  const paper = page.locator("#anagram-docs-overlay .paper");
  await expect(paper).toContainText("SECONDTAB");
  await expect(settledChips(page, ".paper")).toHaveCount(2);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect.poll(() => reads).toEqual(["t.second", "t.second"]);
  await expect(page.locator("#anagram-ovl-refresh")).toBeEnabled();
  await expect(settledChips(page, ".paper")).toHaveCount(2);

  const analyzed = await popupOver(page);
  const results = analyzed.locator("#pageReport");
  const close = analyzed.getByRole("button", { name: "Close reading mode" });
  await expect(results).toBeVisible();
  const resultBox = await results.boundingBox();
  const buttonBox = await close.boundingBox();
  expect(buttonBox.y - (resultBox.y + resultBox.height)).toBeGreaterThanOrEqual(9);
  await close.click();
  await expect(paper).toHaveCount(0);

  // Switch again while a previous tab's request is pending.
  await switchTo("t.0");
  const pending = Promise.withResolvers();
  holdRead = pending;
  const current = await report();
  await tell(page, { action: "runPageAction", documentId: current.documentId, id: current.pageAction.id });
  const firstTab = await pending.promise;
  await switchTo("t.second");
  await firstTab.fulfill({ contentType: "text/html", body: tabHtml("t.0") });
  await expect(paper).toContainText("SECONDTAB");
  await expect(paper).not.toContainText("FIRSTTAB");

  const picker = page.getByRole("combobox", { name: "Document tab" });
  await expect(picker).toHaveValue("t.second");
  await expect(picker.getByRole("option")).toHaveText(["Introduction", "Results", "Appendix"]);
  const stalled = Promise.withResolvers();
  holdRead = stalled;
  await picker.selectOption("t.0");
  const oldRequest = await stalled.promise;
  await picker.selectOption("t.nested");
  await expect(paper).toContainText("NESTEDTAB");
  await oldRequest.fulfill({ contentType: "text/html", body: tabHtml("t.0") });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect.poll(() => reads.at(-1)).toBe("t.nested");
  await expect(page.locator("#anagram-ovl-refresh")).toBeEnabled();
  await expect(settledChips(page, ".paper")).toHaveCount(2);

  const failed = Promise.withResolvers();
  holdRead = failed;
  await picker.selectOption("t.0");
  await (await failed.promise).fulfill({ status: 503, body: "" });
  await expect(picker).toHaveValue("t.nested");
  await expect(paper).toContainText("NESTEDTAB");
  await expect(page.getByRole("status")).toHaveText(/Try again/);
  await page.getByRole("button", { name: "Open as page" }).click();
  await expect(page).toHaveURL(baseUrl + "/mobilebasic?tab=t.nested#anagram-reading");
  await expect(page.locator(".doc-content")).toContainText("NESTEDTAB");
  await page.evaluate(() => sessionStorage.removeItem("anagram-docs-return"));
  await expect.poll(async () => (await report())?.pageAction?.label).toBe("Back to editor");
  const reading = await report();
  await tell(page, { action: "runPageAction", documentId: reading.documentId, id: reading.pageAction.id });
  await expect(page).toHaveURL(baseUrl + "/edit?tab=t.nested");
});

// Page 1 alone is three units: P1, the two short paragraphs read together, and the first half
// of P4, long enough by itself; page 2 is drawn once those have their chips, and P4 is then one
// paragraph across the page break, and P5 is read: four units. Page 3 makes a fifth. What the
// engine is sent is the document's paragraphs, not the viewer's lines.
test("Google Drive preview: the document's paragraphs are read (lines joined, hyphens mended, pages sewn — a page drawn after the first units were sent joins the paragraph running onto it), chips and marks drawn over the page", async ({ context, page, nativeHost, chunkLoads, storage }) => {
  // Every paragraph read is underlined, so the marks are checked on all of them.
  await storage.set({ underlineScope: "all" });
  const fixture = readFileSync(join(FIXTURES, "surfaces", "drive-preview.html"), "utf8");
  const from = fixture.indexOf('<div class="kd-page" data-page-slot="2"');
  const to = fixture.indexOf('<div class="kd-page" data-page-slot="3"');
  const html =
    fixture.slice(0, from) +
    '<div class="kd-page" data-page-slot="2" style="padding-bottom: 129.4118%;"></div>\n' +
    fixture.slice(to).replace("</body>", `<template id="page-2">${fixture.slice(from, to)}</template></body>`);
  await context.route("https://drive.google.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html }));
  const mark = nativeHost.textMark();
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto("https://drive.google.com/file/d/ANAGRAMDRIVEFIXTURE/view", { waitUntil: "load" });
  const drive = "Google Drive preview: the document's paragraphs are read (lines joined, hyphens mended, pages sewn — a page drawn after the first units were sent joins the paragraph running onto it), chips and marks drawn over the page";
  const onPages = () => page.evaluate((sel) => document.querySelectorAll(`.kd-page > [data-anagram] > [data-chip] > ${sel}`).length, BADGE_SEL);
  // Pages load as scrolling to them would.
  const draw = (n) => page.evaluate((n) => {
    document.querySelector(`[data-page-slot="${n}"]`).replaceWith(document.getElementById(`page-${n}`).content.firstElementChild.cloneNode(true));
  }, n);
  await expect.poll(onPages, { message: `${drive} (page 1)` }).toBeGreaterThanOrEqual(3);
  // A pending chip can answer that wait before the batch leaves: wait for page 1's three units
  // to reach the engine, so "sent before page 2 was drawn" means what it says.
  await expect.poll(() => nativeHost.textsSince(mark).length, { message: `${drive} (page 1 sent)` }).toBeGreaterThanOrEqual(3);
  const beforeDraw = nativeHost.textsSince(mark).length;
  await draw(2);
  await expect.poll(onPages, { message: `${drive} (pages 1 and 2)` }).toBeGreaterThanOrEqual(4);
  await draw(3);
  await expect.poll(onPages, { message: `${drive} (page 3)` }).toBeGreaterThanOrEqual(5);
  // The engine is sent the model's form of a unit, one line break between paragraphs.
  const flat = (t) => t.replace(/\s+/g, " ");
  const want = [DRIVE.p1, `${DRIVE.p2} ${DRIVE.p3}`, DRIVE.p4, DRIVE.p5, DRIVE.p6];
  await expect.poll(() => want.filter((t) => !nativeHost.textsSince(mark).some((s) => flat(s) === t)).map((t) => t.slice(0, 40)), { message: `${drive} (the paragraphs)` }).toEqual([]);
  const r = () => page.evaluate((sel) => ({
    chips: document.querySelectorAll(sel).length,
    inLayer: document.querySelectorAll(`.kd-layer ${sel}`).length,
  }), BADGE_SEL);
  await expect.poll(r, { message: drive }).toEqual({ chips: 5, inLayer: 0 });
  expect.soft(await page.locator(".kd-page > [data-anagram] > div:not([hidden])").count(), `${drive} (marks drawn)`).toBeGreaterThan(20);
  const sent = nativeHost.textsSince(mark);
  expect.soft(sent.filter((t) => t.includes("north-") || /show\s*\n\s*the stones/.test(t)).map((t) => t.slice(0, 40)), `${drive} (no viewer lines)`).toEqual([]);
  // Page 1 alone read P4's first half, and P2 and P3 together, before page 2 was drawn.
  expect.soft(sent.slice(0, beforeDraw).some((s) => flat(s).startsWith(DRIVE.p4.slice(0, 40)) && flat(s).endsWith("We had never heard of these")), `${drive} (half of P4 read before page 2)`).toBe(true);
  expect.soft(sent.slice(0, beforeDraw).some((s) => flat(s) === `${DRIVE.p2} ${DRIVE.p3}`), `${drive} (P2 and P3 read together)`).toBe(true);
  expect.soft(chunkLoads.get(page) ?? 0, `${drive} (the surfaces chunk)`).toBeGreaterThan(0);
});

// Its two columns and two pages are read as four units in reading order, a hyphen mended, and
// nothing is drawn inside pdf.js's own layer.
test("OneDrive's pdf.js preview: paragraphs read in reading order across columns and pages, chips and marks over the page", async ({ context, page, nativeHost, chunkLoads }) => {
  const html = readFileSync(join(FIXTURES, "surfaces", "pdfjs-viewer.html"), "utf8");
  await context.route("https://onedrive.live.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html }));
  const mark = nativeHost.textMark();
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto("https://onedrive.live.com/?id=ANAGRAMPDFJSFIXTURE", { waitUntil: "load" });
  const onedrive = "OneDrive's pdf.js preview: paragraphs read in reading order across columns and pages, chips and marks over the page";
  await expect.poll(() => page.evaluate((sel) => document.querySelectorAll(`.page > [data-anagram] > [data-chip] > ${sel}`).length, BADGE_SEL), { message: onedrive }).toBeGreaterThanOrEqual(4);
  const read = () => {
    const sent = nativeHost.textsSince(mark);
    return {
      mended: sent.some((t) => t.includes("notice what is different about each one")),
      acrossColumns: sent.some((t) => t.includes("the boy who brought the supplies from the harbour")),
      acrossPages: sent.some((t) => t.includes("by the afternoon boat. The new keeper")),
    };
  };
  await expect.poll(read, { message: onedrive }).toEqual({ mended: true, acrossColumns: true, acrossPages: true });
  await expect.poll(() => page.locator(".page > [data-anagram] > div:not([hidden])").count(), { message: `${onedrive} (marks drawn)` }).toBeGreaterThan(20);
  expect.soft(await page.locator(`.textLayer ${BADGE_SEL}, .textLayer [data-anagram]`).count(), `${onedrive} (nothing inside pdf.js's layer)`).toBe(0);
  expect.soft(chunkLoads.get(page) ?? 0, `${onedrive} (the surfaces chunk)`).toBeGreaterThan(0);
});

test("an ordinary page loads no surface: the chunk is never asked for and the page is walked as always", async ({ page, pages, chunkLoads }) => {
  pages.serve({ "/ui-fixtures.html": readFileSync(join(import.meta.dirname, "..", "ui-fixtures.html"), "utf8") });
  await page.goto(pages.url("/ui-fixtures.html"), { waitUntil: "load" });
  const ordinary = "an ordinary page loads no surface: the chunk is never asked for and the page is walked as always";
  await expect(settledChips(page, "#topedge"), ordinary).toHaveCount(1);
  await expect(settledChips(page, "#vertical"), ordinary).toHaveCount(1);
  expect(chunkLoads.has(page), ordinary).toBe(false);
});
