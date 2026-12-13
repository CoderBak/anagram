// Where a PDF opens: the toolbar menu's buttons, the automatic reading mode and
// its way back, the bounded handoff of the bytes, the reader's password dialog and site
// switch — and, after every test, that nothing was contacted but the fixtures.
//
//   npx playwright test pdf-route
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { test as base, expect } from "./fixtures.mjs";
import {
  TEST_PDF, PDF_PASSWORD,
  openPdfInReader, readerReady, readerRead, readerState, pdfChipCount, pdfChips, pdfTabChip,
} from "../pdf-fixture.mjs";

/** How big the "too large" fixture below really is — comfortably over the 50 MiB cap. */
const OVERSIZED = 70 * 1024 * 1024;
/** How long a check that something does NOT happen watches for it: there is no signal
 *  for a navigation or a read that never comes. Everything that should happen is waited for. */
const ABSENCE_MS = 3000;
const ARXIV = "https://arxiv.org/pdf/2402.17764";

const test = base.extend({
  /** The PDFs, plus a page that is none, a page that only says it is one, and a PDF too
   *  big to read, which records how much of it each request took before letting go: the
   *  tab's own load reads all of it; the content script's re-read must stop at the cap. */
  files: async ({ pdfServer }, use) => {
    const oversizedSends = [];
    pdfServer.serve({
      "/ordinary.html": "<!doctype html><html lang=en><body><p>an ordinary page</p></body></html>",
      "/notreally.pdf": (req, res) => {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end("<!doctype html><html lang=en><body><p>Please sign in to read this paper.</p></body></html>");
      },
      "/huge.pdf": (req, res) => {
        res.writeHead(200, { "content-type": "application/pdf", "cache-control": "no-store" });
        const piece = Buffer.alloc(1024 * 1024, 0x20);
        Buffer.from("%PDF-1.7\n", "latin1").copy(piece);
        const slot = oversizedSends.push(0) - 1;
        let open = true;
        let next;
        res.on("close", () => {
          open = false;
          clearTimeout(next);
        });
        const pump = () => {
          if (!open) return;
          if (oversizedSends[slot] >= OVERSIZED) return void res.end();
          oversizedSends[slot] += piece.length;
          const schedule = () => { next = setTimeout(pump, 200); };
          if (res.write(piece)) schedule();
          else res.once("drain", schedule);
        };
        pump();
      },
    });
    await use({ url: pdfServer.url, oversizedSends });
  },

  /** A tab going to arxiv.org gets the fixture PDF, and whatever asked for it is recorded. */
  arxiv: async ({ context }, use) => {
    const asked = [];
    await context.route("**arxiv.org/**", async (route) => {
      let from;
      try {
        from = route.request().frame()?.url() ?? "(no frame)";
      } catch {
        from = "service worker";
      }
      asked.push({ url: route.request().url(), kind: route.request().resourceType(), from });
      return route.fulfill({ status: 200, contentType: "application/pdf", body: TEST_PDF });
    });
    await use(asked);
  },

  /** Privacy, over everything the test did. */
  traffic: [
    async ({ context, arxiv }, use) => {
      const requested = [];
      /** …and what the READER PAGE asked for, which must be nothing at all. */
      const fromReader = [];
      context.on("request", (request) => {
        requested.push(request.url());
        let from = "";
        try {
          from = request.frame()?.url() ?? "";
        } catch {
          return;
        }
        if (from.includes("/reader.html") && request.resourceType() !== "document" && !request.url().startsWith("chrome-extension://")) {
          fromReader.push(`${request.resourceType()} ${request.url().slice(0, 100)}`);
        }
      });
      await use({ requested });
      const stray = requested.filter((url) => {
        if (!/^https?:/.test(url)) return false; // chrome-extension:, file:, data:
        const { hostname } = new URL(url);
        return hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "arxiv.org";
      });
      expect(stray, "privacy: nothing but the fixtures and the fixture is ever contacted").toEqual([]);
      const unexplained = arxiv.filter((a) => a.kind !== "document" && !(a.kind === "fetch" && a.from === a.url));
      expect(unexplained, "privacy: arxiv.org was only ever the tab going to a paper, or that tab re-reading it").toEqual([]);
      expect(fromReader, "privacy: the reading mode itself requested nothing beyond the extension's own files").toEqual([]);
      expect(arxiv.filter((a) => a.url.includes("/html/")), "nothing asks arxiv.org whether a paper has an HTML rendering").toEqual([]);
    },
    { auto: true },
  ],
});

const READER = (extension) => extension.url("reader.html");
/** Open `url` in a tab of its own. */
async function visit(context, url) {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: "load" }).catch(() => {});
  return page;
}
/** Refresh once, at the first reader navigation, before it can claim the handoff. */
async function refreshBeforeClaim(page) {
  await page.addInitScript(() => {
    if (location.pathname === "/reader.html" && new URL(location.href).searchParams.has("ticket") &&
        !sessionStorage.getItem("interrupted")) {
      sessionStorage.setItem("interrupted", "1");
      location.reload();
    }
  });
}
/** What the page thinks it is showing. */
const tabState = (page) =>
  page
    .evaluate(() => ({
      contentType: document.contentType,
      navigationType: performance.getEntriesByType("navigation")[0]?.type ?? null,
    }))
    .catch(() => ({ contentType: null, navigationType: null }));
/** The worker has moved this tab into the reader, showing `src`. */
const inReader = (page, extension, src) =>
  page
    .waitForURL((u) => u.href.startsWith(`${READER(extension)}?src=`) && (!src || u.searchParams.get("src") === src), { timeout: 15000 })
    .then(() => true, () => false);
/** The reader has settled on a page it will not load: its file picker is up. It is also the
 *  sign that the viewer has started — a file chosen before that is not taken. */
const pickerShown = (page) => page.locator("#drop:not([hidden])").waitFor({ timeout: 15000 }).then(() => true, () => false);
/**
 * An extension page to send the popup's message from. The worker cannot send itself a
 * runtime message (there is no receiving end). Only the popup is authorized to name
 * another tab and URL, so the test opens that packaged page in a regular browser tab.
 */
async function popupDriver(context, extension) {
  const driver = await context.newPage();
  await driver.goto(extension.url("popup.html"), { waitUntil: "load" });
  return driver;
}
/** Send the popup's "open in the reader" for the tab showing `url`. */
async function openFromPopup(context, extension, url) {
  const driver = await popupDriver(context, extension);
  const tabId = await extension.sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]?.id ?? null, url);
  await driver.evaluate(([u, id]) => chrome.runtime.sendMessage({ action: "openPdfReader", url: u, tabId: id }), [url, tabId]);
}
const sha256 = (page) =>
  page.evaluate(async () => {
    const bytes = await window.PDFViewerApplication.pdfDocument.getData();
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return { hash: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join(""), chars: new TextDecoder().decode(bytes).length };
  });

test.describe("the way into the reader", () => {
  test("a PDF with no filename extension still opens manually after the worker sleeps", async ({ context, extension, files }) => {
    const url = files.url("/paper");
    await context.route(url, r => r.fulfill({ contentType: "application/pdf", body: TEST_PDF }));
    const page = await visit(context, files.url("/ordinary.html"));
    const cdp = await context.newCDPSession(page);
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    await cdp.detach();
    await page.goto(url);
    await expect.poll(() => pdfTabChip(page)).toBe("Analyze PDF");
    expect(page.url()).toBe(url);
    await pdfTabChip(page, { click: true });
    expect(await inReader(page, extension, url)).toBe(true);
    await readerReady(page);
  });

  test("the toolbar menu's Analyze PDF on a paper's PDF opens THAT PDF in the reading mode", async ({ context, extension }) => {
    const page = await visit(context, ARXIV);
    const offered = await pdfTabChip(page, { click: true });
    await page.waitForURL(/reader\.html/, { timeout: 10000 }).catch(() => {});
    expect(offered).toBe("Analyze PDF");
    expect(page.url().startsWith(`${READER(extension)}?src=`), page.url().slice(0, 100)).toBe(true);
    expect(new URL(page.url()).searchParams.get("src")).toBe(ARXIV);
  });

  test("the popup's button takes the same route, and the version in the address is kept", async ({ context, extension }) => {
    const url = `${ARXIV}v1`;
    const page = await visit(context, url);
    await pdfTabChip(page);
    await openFromPopup(context, extension, url);
    await inReader(page, extension, url);
    expect(new URL(page.url()).searchParams.get("src")).toBe(url);
  });

  test("nothing asks arxiv.org whether a paper has an HTML rendering — the probe is gone", async ({ context, extension, arxiv }) => {
    const page = await visit(context, ARXIV);
    await pdfTabChip(page, { click: true });
    await inReader(page, extension, ARXIV);
    await readerReady(page);
    // A probe would go out around the handoff; there is no signal for one that never comes.
    await page.waitForTimeout(ABSENCE_MS);
    const probes = arxiv.filter((a) => a.url.includes("/html/"));
    expect(probes).toEqual([]);
  });

  test("off (the default): a PDF tab stays a PDF tab, with the toolbar menu offering Analyze PDF", async ({ context, files }) => {
    const page = await visit(context, files.url("/doc.pdf"));
    await pdfTabChip(page);
    await page.waitForTimeout(ABSENCE_MS);
    const state = await tabState(page);
    const chip = await pdfTabChip(page);
    expect({ url: page.url(), ...state, chip }).toMatchObject({ url: files.url("/doc.pdf"), contentType: "application/pdf", chip: "Analyze PDF" });
  });
});

test.describe("reading mode on", () => {
  test.beforeEach(async ({ storage }) => {
    await storage.set({ autoOpenPdfs: true });
  });

  test("on: the same PDF lands in the reading mode, with its pages and chips", async ({ context, extension, files }) => {
    const page = await visit(context, files.url("/doc.pdf"));
    await inReader(page, extension);
    await readerRead(page).catch(() => {});
    const chips = await pdfChips(page);
    const reading = await page
      .evaluate(() => ({ pages: document.querySelectorAll(".page").length, spans: document.querySelectorAll(".textLayer span").length, title: document.title }))
      .catch(() => ({ pages: 0, spans: 0, title: null }));
    expect(page.url()).toBe(`${READER(extension)}?src=${files.url("/doc.pdf")}`);
    await expect(page.getByRole("link", { name: "Open original" })).toHaveAttribute("href", files.url("/doc.pdf"));
    expect(reading.pages, JSON.stringify(reading)).toBe(2);
    expect(reading.spans).toBeGreaterThan(5);
    expect(chips).toBeGreaterThan(0);
  });

  test("leaving a slow PDF handoff opens the last paper with its original link", async ({ context, extension, files }) => {
    const first = files.url("/slow-switch.pdf"), last = files.url("/doc.pdf?latest");
    let fetching = false;
    const release = Promise.withResolvers();
    await context.route(first, async route => {
      if (route.request().resourceType() === "fetch") {
        fetching = true;
        await release.promise;
      }
      await route.fulfill({ contentType: "application/pdf", body: TEST_PDF }).catch(() => {});
    });
    try {
      const page = await visit(context, first);
      await expect.poll(() => fetching).toBe(true);
      await page.goto(last, { waitUntil: "commit" }).catch(() => {});
      release.resolve();
      expect(await inReader(page, extension, last)).toBe(true);
      await readerReady(page);
      await expect(page.getByRole("link", { name: "Open original" })).toHaveAttribute("href", last);
    } finally { release.resolve(); }
  });

  test("Back and reload restore the earlier of two analyzed papers in one tab", async ({ context, extension, files }) => {
    const first = files.url("/doc.pdf?first"), second = files.url("/doc.pdf?second");
    const page = await visit(context, first);
    expect(await inReader(page, extension, first)).toBe(true);
    await readerReady(page);
    await page.goto(second, { waitUntil: "commit" }).catch(() => {});
    expect(await inReader(page, extension, second)).toBe(true);
    await readerReady(page);
    // The publisher's second PDF is between its reader and the first reader in history.
    await page.goBack({ waitUntil: "commit" });
    await page.waitForURL(second);
    await page.goBack({ waitUntil: "commit" });
    expect(await inReader(page, extension, first)).toBe(true);
    await readerReady(page);
    await page.reload({ waitUntil: "commit" });
    await readerReady(page);
    await expect(page.getByRole("link", { name: "Open original" })).toHaveAttribute("href", first);
  });

  test("on + Back: the tab stays on the PDF and the toolbar menu offers Analyze PDF again", async ({ context, extension, files }) => {
    const page = await visit(context, files.url("/doc.pdf"));
    await inReader(page, extension);
    await readerRead(page).catch(() => {});
    await page.goBack({ waitUntil: "load" }).catch(() => {});
    await pdfTabChip(page);
    await page.waitForTimeout(ABSENCE_MS);
    const back = await tabState(page);
    const chip = await pdfTabChip(page);
    expect({ url: page.url(), ...back, chip }).toMatchObject({ url: files.url("/doc.pdf"), navigationType: "back_forward", chip: "Analyze PDF" });
  });

  /** Open `/doc.pdf?original` in the reader and press Open original. */
  async function openOriginal(context, extension, files) {
    const page = await visit(context, files.url("/doc.pdf?original"));
    await inReader(page, extension);
    await page.locator("#original:not([hidden])").waitFor({ timeout: 15000 }).catch(() => {});
    const clicked = await page
      .evaluate(() => {
        const button = document.getElementById("original");
        if (!button || button.hidden) return "no button";
        button.click();
        return "clicked";
      })
      .catch((e) => String(e));
    await page.waitForURL(files.url("/doc.pdf?original"), { timeout: 15000 }).catch(() => {});
    await pdfTabChip(page);
    return { page, clicked };
  }

  test("on + Open original: the reader hands the tab back to the PDF and it stays there", async ({ context, extension, files }) => {
    const { page, clicked } = await openOriginal(context, extension, files);
    await page.waitForTimeout(ABSENCE_MS);
    const original = await tabState(page);
    expect(clicked).toBe("clicked");
    expect(page.url()).toBe(files.url("/doc.pdf?original"));
    expect(original.contentType).toBe("application/pdf");
  });

  test("on: the pass is spent — the same PDF opened again goes to the reading mode", async ({ context, extension, files }) => {
    const { page } = await openOriginal(context, extension, files);
    await page.goto(files.url("/ordinary.html"), { waitUntil: "load" }).catch(() => {});
    await page.goto(files.url("/doc.pdf?original"), { waitUntil: "load" }).catch(() => {});
    await inReader(page, extension);
    expect(page.url().startsWith(`${READER(extension)}?src=`), page.url().slice(0, 80)).toBe(true);
  });

  test("on: a PDF opened in a background tab moves THAT tab, and the foreground tab stays put", async ({ context, extension, files }) => {
    const front = await visit(context, files.url("/ordinary.html"));
    const background = await context.newPage();
    await background.goto(files.url("/background.pdf"), { waitUntil: "load" }).catch(() => {});
    await front.bringToFront();
    await inReader(background, extension);
    expect(background.url().startsWith(`${READER(extension)}?src=`), background.url().slice(0, 60)).toBe(true);
    expect(front.url()).toBe(files.url("/ordinary.html"));
  });

  test("refresh during the first handoff recovers only the issued PDF in its original tab", async ({ context, files, traffic }) => {
    const src = files.url("/interrupted.pdf");
    const page = await context.newPage();
    const loading = Promise.withResolvers(), release = Promise.withResolvers();
    await context.route(src, async route => {
      if (route.request().resourceType() === "fetch" && route.request().frame().url().includes("/pdf-loader.html?")) {
        loading.resolve();
        await release.promise;
      }
      await route.fulfill({ contentType: "application/pdf", body: TEST_PDF }).catch(() => {});
    });
    const reads = () => traffic.requested.filter(url => url === src).length;
    const failed = reader => expect(reader.locator("#notice")).toHaveText("Couldn’t load this PDF. Refresh to retry, or choose the file.");
    await refreshBeforeClaim(page);
    let ticket;
    try {
      await page.goto(src, { waitUntil: "commit" }).catch(() => {});
      await loading.promise;
      ticket = page.url();
      expect(new URL(ticket).searchParams.get("ticket")).toBeTruthy();
      const copy = await context.newPage();
      await refreshBeforeClaim(copy);
      const before = reads();
      await copy.goto(ticket, { waitUntil: "commit" }).catch(() => {});
      await failed(copy);
      expect(reads()).toBe(before);
    } finally {
      release.resolve();
    }
    await readerReady(page);
    await expect(page.locator("#original")).toHaveAttribute("href", src);
    expect(new URL(page.url()).searchParams.has("ticket")).toBe(false);

    // Reloading a spent ticket in the very same tab cannot reopen its source either.
    await page.evaluate(() => sessionStorage.removeItem("interrupted"));
    const before = reads();
    await page.goto(ticket, { waitUntil: "commit" }).catch(() => {});
    await failed(page);
    expect(reads()).toBe(before);
  });

  test("refresh retries an interrupted handoff after reconnection and a worker restart", async ({ context, files, extension }) => {
    const src = files.url("/reconnect.pdf");
    let online = false, retries = 0;
    await context.route(src, route => {
      if (route.request().resourceType() === "fetch" && route.request().frame().url().includes("/pdf-loader.html?")) {
        retries++;
        if (!online) return route.abort();
      }
      return route.fulfill({ contentType: "application/pdf", body: TEST_PDF });
    });
    const page = await context.newPage();
    await refreshBeforeClaim(page);
    await page.goto(src, { waitUntil: "commit" }).catch(() => {});
    await expect(page.locator("#notice")).toHaveText("Couldn’t load this PDF. Refresh to retry, or choose the file.");
    expect(retries).toBe(1);
    await extension.worker().evaluate(() => { globalThis.beforePdfReload = true; });
    const cdp = await context.newCDPSession(page);
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    online = true;
    await page.reload({ waitUntil: "commit" });
    await readerReady(page);
    await expect(page.locator("#original")).toHaveAttribute("href", src);
    expect(retries).toBe(2);
    expect(await extension.worker().evaluate(() => Boolean(globalThis.beforePdfReload))).toBe(false);
  });

  test("refresh offline restores the open web PDF without another source request or history entry", async ({ context, extension, files }) => {
    const page = await visit(context, files.url("/reload.pdf"));
    await readerReady(page);
    const shown = () => page.evaluate(() => ({
      fingerprint: window.PDFViewerApplication.pdfDocument.fingerprints[0],
      pages: window.PDFViewerApplication.pdfDocument.numPages,
      history: history.length,
      drop: !document.getElementById("drop").hidden,
      ticket: new URL(location.href).searchParams.has("ticket"),
    }));
    const before = await shown();
    const attempted = [];
    await context.route(files.url("/reload.pdf"), route => {
      attempted.push(route.request().url());
      return route.abort();
    });
    await page.reload({ waitUntil: "load" });
    await readerReady(page);
    expect(page.url().startsWith(`${READER(extension)}?src=`)).toBe(true);
    expect(await shown()).toEqual({ ...before, drop: false, ticket: false });
    expect(attempted).toEqual([]);
  });

  test("a chosen local PDF survives refresh at the same page and is private to its history entry", async ({ context, extension, files }, testInfo) => {
    const page = await visit(context, files.url("/replace.pdf"));
    await readerReady(page);
    await expect(page.locator("#original")).toBeVisible();
    const path = testInfo.outputPath("Meeting notes.pdf");
    writeFileSync(path, TEST_PDF);
    await page.setInputFiles("#file", path);
    await page.waitForFunction(() => window.PDFViewerApplication._docFilename === "Meeting notes.pdf" && window.PDFViewerApplication.pdfDocument);
    await expect(page).toHaveURL(READER(extension));
    await expect(page.locator("#original")).toBeHidden();
    await page.evaluate(() => { PDFViewerApplication.page = 2; });
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("pdfjs.history"))?.files?.some(f => f.page === 2));
    await page.reload();
    await readerReady(page);
    await expect.poll(() => page.evaluate(() => [PDFViewerApplication._docFilename, PDFViewerApplication.page])).toEqual(["Meeting notes.pdf", 2]);
    await expect(page.locator("#original")).toBeHidden();
    const fresh = await visit(context, READER(extension));
    await expect(fresh.locator("#choose")).toBeVisible();
  });

  test("on: a local PDF without its separate authorization remains in the native viewer", async ({ context, extension }, testInfo) => {
    const path = testInfo.outputPath("paper.pdf");
    writeFileSync(path, TEST_PDF);
    const local = pathToFileURL(path).href;
    const declared = await extension.sw
      .evaluate(async () => (await chrome.extension.isAllowedFileSchemeAccess()) && (await chrome.permissions.contains({ origins: ["file:///*"] })))
      .catch(() => false);
    const page = await visit(context, local);
    // Nothing on a file: page without file access can say it has been left alone.
    await page.waitForTimeout(ABSENCE_MS);
    expect(page.url(), JSON.stringify({ fileAccessDeclared: declared })).toBe(local);
  });

  test("on: an arXiv PDF tab goes to the reading mode showing that same PDF", async ({ context, extension }) => {
    const page = await visit(context, ARXIV);
    await inReader(page, extension, ARXIV);
    expect(new URL(page.url()).searchParams.get("src")).toBe(ARXIV);
  });

  test("off again: the very next PDF stays a PDF, with no restart of anything", async ({ context, extension, files, storage }) => {
    const on = await visit(context, files.url("/before-off.pdf"));
    expect(await inReader(on, extension), "the reading mode is on to begin with").toBe(true);
    await storage.set({ autoOpenPdfs: false });
    const page = await visit(context, files.url("/after-off.pdf"));
    await page.waitForTimeout(ABSENCE_MS);
    const state = await tabState(page);
    expect(page.url()).toBe(files.url("/after-off.pdf"));
    expect(state.contentType).toBe("application/pdf");
  });

  test("handoff: auto-open does not turn an arbitrary reader source query into a read permission", async ({ context, extension, files }) => {
    const src = files.url("/pasted-on.pdf");
    const page = await context.newPage();
    const visits = [];
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame()) visits.push(f.url());
    });
    await page.goto(`${READER(extension)}?src=${encodeURIComponent(src)}`, { waitUntil: "load" }).catch(() => {});
    await pickerShown(page);
    await page.waitForTimeout(ABSENCE_MS);
    const pages = await page.evaluate(() => document.querySelectorAll(".page").length).catch(() => 0);
    expect(page.url().startsWith(`${READER(extension)}?src=`)).toBe(true);
    expect(pages).toBe(0);
    expect(visits.filter((u) => u === src)).toHaveLength(0);
  });
});

test.describe("the handoff", () => {
  test("handoff: the document that arrives through the tab is the document, byte for byte", async ({ context, extension, files }) => {
    const page = await openPdfInReader(context, files.url("/exact.pdf"));
    await readerReady(page);
    const relayed = await sha256(page).catch(() => ({ hash: null, chars: 0 }));
    const dropped = await context.newPage();
    await dropped.goto(READER(extension), { waitUntil: "load" });
    await pickerShown(dropped);
    await dropped.setInputFiles("#file", { name: "exact.pdf", mimeType: "application/pdf", buffer: TEST_PDF });
    await readerReady(dropped);
    const direct = await sha256(dropped).catch(() => ({ hash: null }));
    expect(relayed.hash).not.toBeNull();
    expect(relayed.hash).toBe(direct.hash);
    expect(relayed.chars).toBeGreaterThan(500);
  });

  test("handoff: the ticket is spent — the address keeps only the document's own name", async ({ context, extension, files }) => {
    const page = await openPdfInReader(context, files.url("/exact.pdf"));
    await readerReady(page);
    expect(page.url()).toBe(`${READER(extension)}?src=${files.url("/exact.pdf")}`);
  });

  test("handoff: an oversized document is stopped at the cap, not after it", async ({ context, files }) => {
    const page = await openPdfInReader(context, files.url("/huge.pdf"), { timeout: 40000 });
    await pickerShown(page);
    const state = await page
      .evaluate(() => ({ notice: document.getElementById("notice")?.textContent ?? null, drop: !document.getElementById("drop").hidden }))
      .catch(() => ({ notice: null, drop: false }));
    const megabytes = files.oversizedSends.map((n) => Math.round(n / 1048576));
    expect(state).toEqual({ notice: "This PDF is too large to read here.", drop: true });
    expect(megabytes.some((n) => n >= 40 && n <= 60), `megabytes per request: ${JSON.stringify(megabytes)}`).toBe(true);
  });

  test("handoff: a page that is not a PDF is refused on its first bytes, not on its content type", async ({ context, files }) => {
    const page = await openPdfInReader(context, files.url("/notreally.pdf"), { timeout: 40000 });
    await pickerShown(page);
    const notice = await page.evaluate(() => document.getElementById("notice")?.textContent ?? null).catch(() => null);
    expect(notice).toBe("This file could not be read as a PDF.");
  });

  test("a pasted legacy reader link displays the publisher URL without fetching the paper", async ({ context, extension, traffic }) => {
    const src = "https://aclanthology.org/2025.findings-acl.754.pdf";
    const page = await context.newPage();
    const visits = [];
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame()) visits.push(f.url());
    });
    await page.goto(`${READER(extension)}?src=${encodeURIComponent(src)}#page=2`, { waitUntil: "load" }).catch(() => {});
    await pickerShown(page);
    await page.waitForTimeout(ABSENCE_MS);
    expect(page.url()).toBe(`${READER(extension)}?src=${src}#page=2`);
    await expect(page.getByRole("link", { name: "Open original" })).toHaveAttribute("href", src);
    expect(visits.every((url) => url.startsWith(READER(extension))), JSON.stringify(visits)).toBe(true);
    expect(traffic.requested.filter((url) => url === src)).toHaveLength(0);
    await expect(page.locator("#drop:not([hidden])")).toBeVisible();
  });

  test("handoff: refreshing a pasted source still reads nothing — only a tab that held the document reads it again", async ({ context, extension, files, traffic }) => {
    const src = files.url("/pasted-reload.pdf");
    const page = await context.newPage();
    await page.goto(`${READER(extension)}?src=${encodeURIComponent(src)}`, { waitUntil: "load" }).catch(() => {});
    await pickerShown(page);
    await page.reload({ waitUntil: "load" });
    await pickerShown(page);
    await page.waitForTimeout(ABSENCE_MS);
    expect(traffic.requested.filter((url) => url === src)).toHaveLength(0);
    await expect(page.locator("#drop:not([hidden])")).toBeVisible();
  });

  test("handoff: a source that is not a document address is not an address to leave for", async ({ context, extension }) => {
    const page = await context.newPage();
    await page.goto(`${READER(extension)}?src=${encodeURIComponent("javascript:window.__ran=1")}`, { waitUntil: "load" }).catch(() => {});
    await pickerShown(page);
    const state = await page
      .evaluate(() => ({ ran: window.__ran ?? null, url: location.href, drop: !document.getElementById("drop").hidden, original: !document.getElementById("original").hidden }))
      .catch((e) => String(e));
    expect(state).toEqual({ ran: null, url: `${READER(extension)}?src=javascript%3Awindow.__ran%3D1`, drop: true, original: false });
  });
});

test.describe("a locked PDF", () => {
  /** Open the locked PDF through the tab and wait for the upstream password dialog. */
  async function openLocked(context, files) {
    const page = await openPdfInReader(context, files.url("/locked.pdf"), { timeout: 40000 });
    await page.waitForSelector("#passwordDialog[open]", { timeout: 25000 }).catch(() => {});
    return page;
  }
  /** Give it a wrong password and wait for the dialog to say so. */
  async function refuse(page) {
    await page.fill("#password", "not the password");
    await page.press("#password", "Enter");
    await page.waitForFunction(() => document.getElementById("passwordText").getAttribute("data-l10n-id") === "pdfjs-password-invalid", null, { timeout: 15000 }).catch(() => {});
  }

  test("password: the upstream reader asks before rendering the document", async ({ context, files }) => {
    const page = await openLocked(context, files);
    const asked = await page
      .evaluate(() => ({
        shown: document.getElementById("passwordDialog").open,
        invalid: document.getElementById("passwordText").getAttribute("data-l10n-id"),
        focused: document.activeElement?.id ?? null,
        pages: document.querySelectorAll("#viewer .page").length,
      }))
      .catch(() => ({ shown: false }));
    expect(asked.invalid).not.toBe("pdfjs-password-invalid");
    expect(asked).toMatchObject({ shown: true, focused: "password", pages: 0 });
  });

  test("password: a wrong one marks the field, empties it, and shows nothing of the document", async ({ context, files }) => {
    const page = await openLocked(context, files);
    await refuse(page);
    const refused = await page
      .evaluate(() => ({
        invalid: document.getElementById("passwordText").getAttribute("data-l10n-id"),
        value: document.getElementById("password").value,
        pages: document.querySelectorAll(".page").length,
      }))
      .catch(() => ({}));
    expect(refused).toEqual({ invalid: "pdfjs-password-invalid", value: "", pages: 0 });
  });

  test("refresh offline at the first password prompt keeps the encrypted document", async ({ context, files }) => {
    const page = await openLocked(context, files);
    await expect(page.locator("#passwordDialog")).toBeVisible();
    const requests = [];
    await context.route(files.url("/locked.pdf"), route => {
      requests.push(route.request().url());
      return route.abort();
    });
    await page.reload();
    await expect(page.locator("#passwordDialog")).toBeVisible();
    await expect(page.locator("#password")).toHaveValue("");
    await page.fill("#password", PDF_PASSWORD);
    await page.press("#password", "Enter");
    await readerReady(page);
    expect(requests).toEqual([]);
  });

  test("a protected PDF opens with its password and asks again on refresh", async ({ context, files }) => {
    const page = await openLocked(context, files);
    await refuse(page);
    await page.fill("#password", PDF_PASSWORD);
    await page.press("#password", "Enter");
    await readerReady(page);
    const opened = await page
      .evaluate(() => ({ shown: document.getElementById("passwordDialog").open, pages: document.querySelectorAll(".page").length, spans: document.querySelectorAll(".textLayer span").length }))
      .catch(() => ({}));
    expect(opened).toMatchObject({ shown: false, pages: 1 });
    expect(opened.spans).toBeGreaterThanOrEqual(9);
    await page.reload();
    await expect(page.locator("#passwordDialog")).toBeVisible();
    await expect(page.locator("#password")).toHaveValue("");
    await page.fill("#password", PDF_PASSWORD);
    await page.press("#password", "Enter");
    await readerReady(page);
  });
});

test.describe("the reader's site rule", () => {
  // A site turned off (from the toolbar popup) is not analyzed in the reader either. The
  // toolbar menu over the reader carries no site switch, for a web PDF or for a file from
  // this computer.

  test("reader: the next PDF from a site turned off opens without being analyzed", async ({ context, extension, files, storage }) => {
    await storage.set({ siteOverrides: { localhost: "off" } });
    const url = files.url("/site-off-next.pdf");
    // Nothing runs on a site turned off, so the page offers nothing: the popup's own button is
    // the way in, and it offers the reader once the tab has loaded.
    const next = await visit(context, url);
    await openFromPopup(context, extension, url);
    await next.waitForURL(/reader\.html/, { timeout: 10000 }).catch(() => {});
    await readerRead(next).catch(() => {});
    await next.waitForTimeout(ABSENCE_MS);
    expect(next.url().startsWith(`${READER(extension)}?src=`), next.url().slice(0, 60)).toBe(true);
    expect(await pdfChipCount(next)).toBe(0);
  });

  test("reader: the toolbar menu reports the document and offers no site switch", async ({ context, extension }) => {
    const local = await context.newPage();
    await local.goto(READER(extension), { waitUntil: "load" });
    await pickerShown(local);
    await local.setInputFiles("#file", { name: "local.pdf", mimeType: "application/pdf", buffer: TEST_PDF });
    await readerRead(local).catch(() => {});
    await pdfChips(local);
    // The menu as it opens over the reader's tab: told its id, not its address (an extension
    // page's address is not given to the menu), it finds the reader all the same.
    const tabId = await local.evaluate(async () => (await chrome.tabs.getCurrent())?.id);
    const menu = await context.newPage();
    await menu.addInitScript((tabId) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = (info, ...rest) => (info?.active ? Promise.resolve([{ id: tabId, active: true, windowId: -1, index: 0 }]) : query(info, ...rest));
    }, tabId);
    await menu.goto(extension.url("popup.html"), { waitUntil: "load" });
    await expect(menu.locator("#pageReport")).toBeVisible();
    await expect(menu.locator("#siteEnabled")).toBeHidden();
  });
});
