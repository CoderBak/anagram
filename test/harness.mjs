// test/harness.mjs — shared launch helpers for the Playwright suites.
//
// launchExtension() opens a fresh Chromium profile with an isolated deterministic
// Native Messaging fixture. No HTTP inference server or user registration is involved.
//
// ISOLATION. Every suite runs HEADLESS unless a window is asked for: Chromium's new
// headless mode loads MV3 extensions (Playwright's "chromium" channel), so a test run
// opens nothing on the desktop, takes no focus and leaves no Dock icon. The profile is a
// throwaway directory; ANAGRAM_CHROME may select an installed browser, always in a separate profile.
//
//   npm run test:e2e            # headless (default)
//   HEADED=1 npm run test:e2e   # watch it run — or run it under Xvfb in the sandbox
//
// Only the two interactive tools (npm run browser / npm run play) always open a window.
import { chromium } from "playwright";
import { expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import http from "node:http";
import { createNativeFixture, HOST_NAME } from "./fake-native.mjs";
import { registerTestHost, attachTestPort, copyForTestPort, blockNativeHostInProfile, cleanupAfterBrowserClose } from "./native-test-host.mjs";
import { ensureTestBuild, TEST_OUT } from "./test-build.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** The TEST variant, not the shipping build: a suite cannot click a permission prompt,
 *  so it loads the build where the site patterns are already granted. See test-build.mjs. */
export const EXT = join(TEST_OUT, "chrome-mv3");
/** A chip's host (the selection card's too). */
export const BADGE_SEL = '[data-anagram="host"]';

/** The chips under `scope` (every chip without one) that carry their verdict. */
export const settledChips = (page, scope = "") => page.locator(`${scope} ${BADGE_SEL} .pill.scored`.trim());

/** The fixture has one slotted paragraph and one in an open shadow tree.
 *  At narrow widths the clipped text’s chip sits after its box, still in the
 *  same section. A total alone would let a duplicate hide a missing score. */
export async function expectUiScores(page) {
  const passages = [
    "#topedge", "#rightcol", "#rtl", "#tiny", "#large", "#tight", "#shadowhost p:not(#slotted-src)", "#slotted-src",
    "#cliparea", "#copysrc", "#linkend", "#darksection", "#lightafter", "#oklchdark",
    "#dupes p:first-of-type", "#dupes p:nth-of-type(2)", "#katex", "#vertical",
  ];
  await expect(page.locator(`${BADGE_SEL} .pill`)).toHaveCount(passages.length, { timeout: 20_000 });
  for (const scope of passages) {
    await expect(settledChips(page, scope).filter({ visible: true }), `${scope} is read`).toHaveCount(1, { timeout: 20_000 });
  }
}

/**
 * The toolbar menu (popup.html) as it opens over `page`'s tab. The menu finds that tab with
 * tabs.query({ active: true, currentWindow: true }), which is answered with it: an ordinary
 * page with its id and address, an extension page (the reader) with its id alone, as the
 * browser tells the menu. `setup(popup)` runs before it loads (a viewport, a colour scheme).
 * Close it when done; a jump or a handoff from it closes it itself.
 */
export async function popupOver(page, { setup } = {}) {
  const context = page.context();
  const worker = context.serviceWorkers().find((w) => w.url().startsWith("chrome-extension://"));
  const own = page.url().startsWith("chrome-extension://");
  const url = own ? undefined : page.url();
  const tabId = own
    ? await page.evaluate(async () => (await chrome.tabs.getCurrent())?.id)
    : await worker.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id, url);
  const popup = await context.newPage();
  await popup.addInitScript(({ tabId, url }) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (info, ...rest) => (info?.active ? Promise.resolve([{ id: tabId, url, active: true, windowId: -1, index: 0 }]) : query(info, ...rest));
  }, { tabId, url });
  await setup?.(popup);
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`, { waitUntil: "load" });
  return popup;
}

/**
 * What the toolbar menu (opened with popupOver) says about its page: the report's title,
 * its notes (coverage and scope), the four counts under the bar, each
 * flagged row's spoken name, and the comment sites it offers; null while it shows none.
 */
export const menuReport = (popup) =>
  popup.evaluate(() => {
    const report = document.getElementById("pageReport");
    if (!report || report.hidden) return null;
    return {
      title: report.querySelector(".report-heading:not([hidden]) #reportTitle")?.textContent ?? null,
      notes: [...report.querySelectorAll(".report-coverage")].filter((p) => !p.hidden).map((p) => p.textContent),
      bands: [...report.querySelectorAll(".legend li .n")].map((n) => Number(n.textContent)),
      rows: [...report.querySelectorAll(".report-result")].map((b) => b.getAttribute("aria-label")),
      comments: [...report.querySelectorAll(".report-comment span")].map((s) => s.textContent),
    };
  });

/** A window only when asked for. HEADLESS=0 is the old spelling of HEADED=1. */
export const HEADED = process.env.HEADED === "1" || process.env.HEADLESS === "0";

/** Where suites put screenshots and reports. The sandbox points this at its mounted
 *  results folder; on the host it stays test/ (gitignored *.png), as before. */
export const ARTIFACTS = process.env.ANAGRAM_ARTIFACTS || __dirname;
export function artifact(name) {
  mkdirSync(ARTIFACTS, { recursive: true });
  return join(ARTIFACTS, name);
}

export function requireBuild() {
  ensureTestBuild("chrome-mv3");
}

/** Serve in-memory HTML pages over http so the registered content script runs. */
export async function serveHtml(pages, fallback = Object.keys(pages)[0]) {
  const server = http.createServer((req, res) => {
    const path = req.url.split("?")[0];
    const body = pages[path] ?? pages[fallback];
    res.writeHead(200, { "content-type": /\.pdf$/i.test(path) ? "application/pdf" : "text/html; charset=utf-8" });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://localhost:${server.address().port}`;
  return { base, url: (path) => base + path, close: () => closeServer(server) };
}

/** Stop an http server while a browser may still hold keep-alive or preconnected sockets
 *  to it: close() alone waits for those, and an open browser never lets them go. */
export function closeServer(server) {
  const closed = new Promise((r) => server.close(() => r()));
  server.closeAllConnections();
  return closed;
}

/** Extra Chromium switches from the environment (the sandbox uses this for containers). */
const ENV_ARGS = (process.env.ANAGRAM_CHROMIUM_ARGS ?? "").split(/\s+/).filter(Boolean);

/** Chrome can announce a newly created tab before its first navigation.
 * An install may also have opened the tab before the test started waiting. */
export async function setupAfterInstall({ context, sw }) {
  const url = new URL("/onboarding.html", sw.url()).href;
  const find = () => context.pages().find(page => page.url() === url);
  await expect.poll(find, { timeout: 20_000, message: "Setup tab after installation" }).toBeDefined();
  return find();
}

/** Invoke the installed toolbar action over a real tab. The browser grants
 * activeTab when the popup opens. The protocol takes a tab target, not the
 * page target Playwright attaches to. */
export async function analyzeOnce(page, settings, extId) {
  await page.bringToFront();
  const session = await page.context().browser().newBrowserCDPSession();
  try {
    const { targetInfos } = await session.send("Target.getTargets", { filter: [{ type: "tab" }, { exclude: true }] });
    const { targetId } = targetInfos.find(t => t.url === page.url());
    await session.send("Extensions.triggerAction", { id: extId, targetId });
    await expect.poll(() => settings.evaluate(() => {
      const [menu] = chrome.extension.getViews({ type: "popup" });
      return menu?.document.querySelector("#onceHint")?.checkVisibility();
    }), { timeout: 20_000 }).toBe(true);
    await settings.evaluate(() => chrome.extension.getViews({ type: "popup" })[0].document.querySelector("#action").click());
  } finally {
    await session.detach();
  }
}

/** In a running profile the same path updates the existing extension in place. */
export async function loadUnpacked(context, path, enableInIncognito = false) {
  const session = await context.browser().newBrowserCDPSession();
  try {
    const { id } = await session.send("Extensions.loadUnpacked", { path, enableInIncognito });
    return id;
  } finally {
    await session.detach();
  }
}

/** Load one known extension into a dedicated test profile. The old --load-extension
 * switch is ignored by current Google Chrome. CDP also identifies the exact worker. */
export async function launchUnpacked(profile, extension, {
  headless = !HEADED, executablePath = process.env.ANAGRAM_CHROME || undefined,
  incognitoAccess = false, args = [], ignoreDefaultArgs = [], ...options
} = {}) {
  const context = await chromium.launchPersistentContext(profile, {
    headless,
    ...(executablePath ? { executablePath } : { channel: "chromium" }),
    args: ["--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check", ...ENV_ARGS, ...args],
    ignoreDefaultArgs: ignoreDefaultArgs === true ? true : [...ignoreDefaultArgs, "--disable-extensions"],
    ...options,
  });
  try {
    const extId = await loadUnpacked(context, extension, incognitoAccess);
    const matches = worker => new URL(worker.url()).host === extId;
    const sw = context.serviceWorkers().find(matches)
      ?? await context.waitForEvent("serviceworker", { predicate: matches, timeout: 30_000 });
    return { context, sw, extId };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

/**
 * Launch Chromium with the built extension.
 *
 * `headless` defaults to "no window". `classicScrollbars` keeps the layout-affecting
 * scrollbars Windows and Linux draw (Playwright hides them in headless mode; macOS has
 * overlay scrollbars either way). Everything else is passed through as Playwright context
 * options, so a caller can emulate a device: viewport, deviceScaleFactor, colorScheme,
 * locale, timezoneId, reducedMotion, forcedColors, hasTouch, userAgent.
 */
export async function launchExtension({
  nativeFixture,
  extDir,
  testPort = process.platform === "win32",
  viewport = { width: 1280, height: 850 },
  classicScrollbars = false,
  initialDisplayMode = "all",
  ...contextOptions
} = {}) {
  if (!extDir) requireBuild();
  const fixture = nativeFixture ?? await createNativeFixture();
  const profile = mkdtempSync(join(tmpdir(), "anagram-browser-"));
  const source = extDir ?? EXT;
  const nativeGranted = JSON.parse(readFileSync(join(source, "manifest.json"), "utf8")).permissions?.includes("nativeMessaging") ?? false;
  const extension = testPort ? copyForTestPort(source, profile) : source;
  if (!testPort) blockNativeHostInProfile(profile);
  let detach;
  const cleanup = async () => {
    detach?.();
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (!nativeFixture) fixture.dispose();
  };
  if (classicScrollbars && contextOptions.ignoreDefaultArgs !== true) {
    contextOptions.ignoreDefaultArgs = [...(contextOptions.ignoreDefaultArgs ?? []), "--hide-scrollbars"];
  }
  const { context, sw, extId } = await launchUnpacked(profile, extension, { viewport, ...contextOptions })
    .catch(async error => { await cleanup(); throw error; });
  cleanupAfterBrowserClose(context, "close", cleanup);
  try {
    // Scoring fixtures inspect chips for every verdict, including unflagged passages.
    // Pass null to exercise unset storage and the shipped default instead.
    if (initialDisplayMode !== null) {
      await sw.evaluate((displayMode) => chrome.storage.local.set({ displayMode }), initialDisplayMode);
    }
    if (testPort) detach = await attachTestPort(sw, fixture, nativeGranted);
    else registerTestHost(join(profile, "NativeMessagingHosts", HOST_NAME + ".json"), fixture, "chrome", extId);
    if (!extDir) await waitForRegistration(sw);
    // A build without Native Messaging granted (a copy that stands in for a device as shipped)
    // never reaches the fixture.
    if (nativeGranted && fixture.state().enabled && fixture.state().component.state === "ready") {
      const probe = await context.newPage();
      await probe.goto(`chrome-extension://${extId}/options.html`);
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const up = await probe.evaluate(async () => (await chrome.runtime.sendMessage({action:"getBackendStatus",probe:true}))?.active === "server").catch(() => false);
        if (up) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      await probe.close();
    }
    return { context, sw, extId, fixture };
  } catch (error) {
    await context.close();
    throw error;
  }
}

/**
 * The content script is REGISTERED AT RUNTIME (lib/access/worker.ts), so a page opened in
 * the first moments of a launch could load before the worker has registered it and get no
 * content script at all. The suites wait for the registration instead of racing it.
 */
export async function waitForRegistration(sw, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await sw
      .evaluate(async () => {
        const scripts = await chrome.scripting.getRegisteredContentScripts();
        return scripts.some((s) => s.id === "anagram-content");
      })
      .catch(() => false);
    if (ready) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  console.warn("the content script was not registered within 10s — pages may run without it");
  return false;
}

/**
 * Launch options that put the BROWSER's UI language at `tag` — the language
 * `chrome.i18n` follows, and therefore the one the extension is translated into. It is
 * NOT `navigator.language`, so Playwright's own `locale` option does nothing for it, and
 * every desktop platform reads it from somewhere else:
 *
 *   Linux, Windows  `--lang=<tag>`; Linux also wants LANGUAGE in the environment.
 *   macOS           Chromium ignores --lang and asks Cocoa, which reads the AppleLanguages
 *                   user default. That default can be set per process — `-AppleLanguages
 *                   "(zh-CN)"` in the argument list — but Playwright refuses any argument
 *                   that does not start with "-" ("Arguments can not specify page to be
 *                   opened"), so the pair cannot be passed through `args`. It goes through
 *                   a one-line launcher instead: a shell script standing in for the
 *                   browser executable, which prepends the pair and drops Playwright's
 *                   trailing `about:blank` — Chromium would otherwise see `(zh-CN)` as a
 *                   second startup target and refuse to start headless. The first page
 *                   then lands on an error page rather than about:blank, which no caller
 *                   here cares about: every suite opens the pages it wants.
 *
 * None of this is guaranteed — a locale the build has no bundle for, a platform nobody
 * tried — so the caller must READ THE LANGUAGE BACK (`chrome.i18n.getUILanguage()`) and
 * skip loudly rather than assert against a browser that is still in English.
 */
export function uiLanguage(tag) {
  const posix = tag.replace("-", "_");
  if (process.platform !== "darwin") {
    return { args: [`--lang=${tag}`], env: { ...process.env, LANGUAGE: posix } };
  }
  const real = process.env.ANAGRAM_CHROME || chromium.executablePath();
  const dir = mkdtempSync(join(tmpdir(), "anagram-lang-"));
  const launcher = join(dir, `chromium-${posix}.sh`);
  writeFileSync(
    launcher,
    [
      "#!/bin/sh",
      "# Written by test/harness.mjs — see uiLanguage().",
      `REAL='${real.replaceAll("'", "'\\''")}'`,
      "n=$#",
      "i=0",
      "while [ $i -lt $n ]; do",
      '  a="$1"; shift',
      '  [ "$a" = "about:blank" ] || set -- "$@" "$a"',
      "  i=$((i+1))",
      "done",
      `exec "$REAL" -AppleLanguages '(${tag})' "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(launcher, 0o755);
  return { executablePath: launcher };
}

/** The language the extension actually came up in, or null when the worker never woke. */
export async function uiLanguageOf(sw) {
  if (!sw) return null;
  return sw.evaluate(() => chrome.i18n.getUILanguage()).catch(() => null);
}

/** Use the same browser binary for both sides of a performance comparison. */
export function launchPlain(options = {}) {
  return chromium.launch({
    headless: !HEADED, args: ENV_ARGS,
    ...(process.env.ANAGRAM_CHROME ? { executablePath: process.env.ANAGRAM_CHROME } : { channel: "chromium" }),
    ...options,
  });
}

/** Explicit handle for suites that inspect scoring requests or simulate component loss. */
export async function withFakeNative(launchOpts = {}, fixtureOpts = {}) {
  const fixture = await createNativeFixture(fixtureOpts);
  const ext = await launchExtension({ ...launchOpts, nativeFixture: fixture });
  return { fixture, ...ext };
}

/** Scroll through the page so viewport-first scoring dispatches everything. */
export async function sweep(page, steps = 6, stepDelay = 300) {
  await page
    .evaluate(
      async ({ n, d }) => {
        const step = Math.round(window.innerHeight * 0.8);
        for (let i = 0; i < n; i++) {
          window.scrollBy(0, step);
          await new Promise((r) => setTimeout(r, d));
        }
        window.scrollTo(0, 0);
      },
      { n: steps, d: stepDelay },
    )
    .catch(() => {});
}
