// test/inbrowser.mjs — the in-browser engine of the test build, set up the way a person sets it up.
//
// One extension carries both engines, and the setup page decides which a device runs
// (lib/device.ts, lib/ui/engineCard.ts). This starts copies of the test build that stand in
// for devices (test/test-build.mjs deviceBuild: Native Messaging optional, as shipped) for
// real, in English and in Chinese, each in a temporary profile, with Hugging Face answered on
// this machine (test/webengine/model-server.mjs: Chromium resolves its names to a local HTTPS
// server that answers CORS as Hugging Face does, and nothing else resolves at all):
//
//   - on supported CPU-only desktops the setup page offers both engines and nothing
//     downloads until one is picked; picking the in-browser one starts the download;
//     picking the local engine asks for Native Messaging and shows the install command, and a
//     refusal comes back to the choice saying so (a permission prompt is browser UI no
//     automation can click: the browser's answer is stood in for, in the page and the worker);
//   - where the model does not fit nothing downloads and the page says why; on 4 GB it runs
//     with a note;
//   - Native Messaging is accepted as optional and kept across an update from a release that
//     required it, with the local host reached after it (Chrome cannot be granted it at run
//     time without its prompt; test/webengine/firefox-extension.mjs grants it in Firefox);
//   - the single available model starts automatically on an eligible device. With a
//     catalog the user chooses before downloading, with Pause and Cancel. The manifest
//     names no model host, and with the shipped permissions (no host at all) the download
//     goes by CORS alone; the package carries lid.176.ftz;
//   - download progress, speed and time left in setup and progress pushed to the toolbar
//     menu, a dropped connection retried by
//     itself, Pause and Resume from the bytes on disk, and Cancel;
//   - not set up: every page shows the in-browser block and no install command, the toolbar
//     menu says setup is needed and opens the setup page, Save-Data and a disk too
//     full say why the download waits, a server error and Retry;
//   - a disk that fills up mid-download, both ways Chrome says so (the engine worker's writes
//     made to fail over the DevTools protocol): stopped at once, the room to make said, the
//     bytes kept, and Retry carries on from them;
//   - an engine gone mid-download is not started again by itself; an update resumes the
//     download, unless the browser asks to save data; after a Cancel neither an update nor a
//     browser relaunch starts it;
//   - the states that take a finished download, a GPU or a failure to reach (ready on the
//     graphics card or the processor, loading, each kind of failure, a model that would not
//     load, an engine that kept crashing) scripted into the page (test/webengine/scripted-engine.mjs);
//   - every extension page is cross-origin isolated under the manifest's keys, and the
//     reader still opens a PDF;
//   - Settings switches to the local engine and back, and offers to delete what the
//     in-browser engine left.
//
// The local server sends zeros for tests that stop partway through a download. With
// `--real`, it serves a local detector snapshot from ANAGRAM_TEST_DETECTOR_DIR or
// ANAGRAM_MODELKIT. ANAGRAM_TEST_DETECTOR_PIN may name a different release manifest
// in the format of anagramd/detector-release.json. These runs require matching files.
//
//   npm run test:inbrowser             # builds output-test/chrome-mv3 when stale
//   npm run build && node test/inbrowser.mjs --real-only   # production build, local snapshot
//   ANAGRAM_CHROME=<binary> npm run test:inbrowser   # run the suite in that Chrome too
//                                      # e.g. Chrome for Testing 137, the manifest's minimum
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { DEVTOOLS_PORT, engineWorker } from "./webengine/harness.mjs";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchUnpacked, loadUnpacked, setupAfterInstall, uiLanguage, waitForRegistration } from "./harness.mjs";
import { deviceBuild } from "./test-build.mjs";
import { DEVICES } from "./pw/devices.mjs";
import { TEST_PDF } from "./pdf-fixture.mjs";
import { DOWNLOAD_BYTES, WEIGHTS, localDetector, modelServer } from "./webengine/model-server.mjs";
import { STATES, scriptEngine } from "./webengine/scripted-engine.mjs";
import { LID } from "../scripts/webengine.mjs";

// Every download uses the ordinary worker. For partial transfers the local server
// offers an offline detector through the same catalogue as an upstream release.
// --measure-webgpu uses the actual adapter, requires hardware WebGPU and records its identity.
const { values } = parseArgs({ options: {
  real: { type: "boolean" }, "real-only": { type: "boolean" },
  "measure-webgpu": { type: "boolean" }, "measure-scans": { type: "boolean" },
} });
const MEASURE_GPU = values["measure-webgpu"];
const MEASURE_SCANS = MEASURE_GPU || values["measure-scans"];
const REAL_ONLY = MEASURE_GPU || values["real-only"];
const REAL = REAL_ONLY || MEASURE_SCANS || values.real;
const snapshot = REAL && localDetector();
const shipping = join(import.meta.dirname, "..", "output", "chrome-mv3");
const EXT = REAL_ONLY && !MEASURE_SCANS ? shipping : deviceBuild("apple-silicon", DEVICES["apple-silicon"]);
const HUGGING_FACE = /^(huggingface\.co|[\w.-]+\.hf\.co)$/;

// A catalogue lookup may read the three small JSON declarations once per
// revision. An extra read, a tokenizer or any weights signal a transfer.
function onlyCatalogRequests(server, since = 0) {
  const requests = server.requests.slice(since);
  const lookups = requests.filter(r => r.catalog === "revision").length;
  const reads = new Map();
  for (const r of requests) {
    if (!r.catalog) return false;
    if (r.catalog === "metadata") {
      const n = (reads.get(r.file) ?? 0) + 1;
      if (n > lookups) return false;
      reads.set(r.file, n);
    }
  }
  return true;
}
const installerDigest = createHash("sha256").update(readFileSync(new URL("../install.sh", import.meta.url))).digest("hex");
const hasPinnedInstaller = command => !!command && command.endsWith(`install.sh' '${installerDigest}'`) &&
  ["sha256sum -c", "shasum -a 256 -c"].some(check => command.includes(`${check} - && sh "$f"`));

const results = [];
const check = (name, ok, note = "") => {
  results.push({ name, ok: !!ok, note: String(note) });
  if (!ok) console.log(`FAIL  ${name}  — ${String(note).slice(0, 400)}`);
};

/** The build's own words, as chrome.i18n fills them in. */
const MESSAGES = {
  en: JSON.parse(readFileSync(join(EXT, "_locales", "en", "messages.json"), "utf8")),
  "zh-CN": JSON.parse(readFileSync(join(EXT, "_locales", "zh_CN", "messages.json"), "utf8")),
};
const words = (lang) => (key, ...subs) => {
  const entry = MESSAGES[lang][key] ?? MESSAGES.en[key];
  if (!entry) throw new Error(`no message ${key}`);
  return entry.message.replace(/\$([1-9])/g, (whole, d) => String(subs[Number(d) - 1] ?? whole));
};
/** formatSize() of lib/ui/size.ts. */
const size = (n) => n >= 1e9 ? `${(n / 1e9).toLocaleString("en", { maximumFractionDigits: 1 })} GB` : `${Math.round(n / 1e6)} MB`;
/** "880 MB of 1.4 GB" (or its translation) at the start of a progress line. */
const progressStart = (lang) => new RegExp("^" + MESSAGES[lang].engineProgress.message.replace(/[.*+?^()[\]{}|\\]/g, "\\$&").replace(/\$[12]/g, "[\\d.,]+ [MGK]B"));
/** A message with its numbers left open, to find it in a line. */
const pattern = (lang, key) => new RegExp(MESSAGES[lang][key].message.replace(/[.*+?^()[\]{}|\\]/g, "\\$&").replace(/\$[1-9]/g, "\\d+"));

const PARA = (n) => `Paragraph ${n} of this page is long enough to be scored on its own, because it carries well over seventy-five ordinary English words describing nothing in particular except the fact that the in-browser engine has not been set up yet, which the floating ball has to say plainly and offer the one thing that fixes it, which is the setup page, before any of the words on this page can be read and given a verdict of any kind.`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 15000, step = 200) => {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) return value;
    await sleep(step);
  }
};

/** A browser on `profile` (a new temporary one unless given), with the extension loaded;
 *  close() keeps the profile only when asked, for a restart. */
async function launch(lang, server, profile = mkdtempSync(join(tmpdir(), "anagram-inbrowser-")), extension = EXT, executablePath = undefined, args = []) {
  const localized = lang === "en" ? {} : uiLanguage(lang);
  const { context, sw } = await launchUnpacked(profile, extension, {
    headless: true, executablePath, ...localized, viewport: { width: 1100, height: 900 },
    args: [...server.args, ...(localized.args ?? []), ...args],
  });
  return {
    context, sw, profile,
    close: async ({ keep = false } = {}) => {
      await context.close().catch(() => {});
      if (!keep) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/** A page of the extension, failing the run on any uncaught error in it. */
async function extPage(context, extId, path, problems, script) {
  const page = await context.newPage();
  watch(page, path, problems);
  if (script) await script(page);
  await page.goto(`chrome-extension://${extId}/${path}`);
  return page;
}
function watch(page, name, problems) {
  page.on("pageerror", (e) => problems.push(`${name}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") problems.push(`${name}: ${m.text()}`); });
}
const rawStatusOf = (page) => page.evaluate(() => document.querySelector("#componentSettings .component-status")?.textContent ?? "");
const stageOf = (status) => status?.replace(/\s*[(（](?:GPU|CPU)[)）]$/, "");
const statusOf = async (page) => stageOf(await rawStatusOf(page));
const textOf = (page, selector) => page.evaluate((s) => { const el = document.querySelector(s); return el && !el.hidden ? el.textContent : null; }, selector);
const engine = (page, op, payload = {}) => page.evaluate(([op, payload]) => chrome.runtime.sendMessage({ action: "anagram.nativeRequest", op, payload }), [op, payload]);
/** onInstalled as the browser fires it on an extension update, into the extension's worker. */
const updated = (sw) => sw.evaluate(() => chrome.runtime.onInstalled.dispatch({ reason: "update", previousVersion: "0.0.1" }));
/** The worker as the browser asks sites to save data. Chromium has no switch for Save-Data,
 *  so its answer is stood in for, where the worker reads it. */
const saveData = (sw, on) => sw.evaluate((on) => Object.defineProperty(navigator, "connection", { configurable: true, value: { saveData: on } }), on);

if (!REAL_ONLY) {
// No catalog and no engine choice. The pinned model starts automatically.
// Return a bad file so even the failure path must honor the package's hashes.
{
  const server = await modelServer({ files: {} });
  const run = await launch("en", server);
  try {
    const setup = await setupAfterInstall(run);
    const failure = await until(async () => {
      const { data } = await engine(setup, "status");
      return data?.download?.status === "failed" && data.download.error;
    }, 20_000);
    const files = server.requests.filter(r => r.file && !r.preflight);
    check("single model: setup starts automatically and rejects corrupt metadata before weights",
      failure === `Checksum or size mismatch for ${files[0]?.file}` && files.length > 0 && files.every(r => r.file !== WEIGHTS) &&
      (await engine(setup, "status")).data?.storage.models_bytes === 0, JSON.stringify({ failure, files }));
  } finally {
    await run.close();
    await server.close();
  }
}

// ---- as shipped: no host granted at all -----------------------------------------------------------

// The test build requires every site (test/test-build.mjs), which lets the extension read any
// host without CORS. The shipped one holds no host: this copy of the test build asks for what
// the shipped manifest asks for, so the download has only Hugging Face's CORS answer to go on.
{
  const server = await modelServer({ rate: 15e6, etag: '"model-v1"' });
  const copy = mkdtempSync(join(tmpdir(), "anagram-inbrowser-shipped-"));
  cpSync(EXT, copy, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(copy, "manifest.json"), "utf8"));
  delete manifest.host_permissions;
  manifest.optional_host_permissions = ["https://*/*", "http://*/*", "file:///*"];
  writeFileSync(join(copy, "manifest.json"), JSON.stringify(manifest));
  const run = await launch("en", server, undefined, copy);
  try {
    const extId = new URL(run.sw.url()).host;
    const granted = await run.sw.evaluate(() => chrome.permissions.getAll());
    check("shipped: nothing is granted but the required permissions, no host at all", (granted.origins ?? []).length === 0, JSON.stringify(granted));
    const setup = await setupAfterInstall(run);
    await setup.locator("#engine-pick-inbrowser").waitFor();
    check("shipped: multiple releases wait for the user to choose before downloading",
      await setup.locator("#setup-model option").count() > 1 && onlyCatalogRequests(server));
    await setup.click("#engine-pick-inbrowser");
    const first = await until(async () => server.requests.find((r) => !r.preflight && r.file === WEIGHTS), 20000);
    check("shipped: the download is a CORS request from the extension's own origin", first?.host === "huggingface.co" && first.origin === `chrome-extension://${extId}`, JSON.stringify(first));
    const cdn = await until(async () => server.requests.find((r) => r.host.endsWith(".hf.co") && r.file === WEIGHTS));
    check("shipped: the redirect to Hugging Face's CDN is followed with an opaque origin, which it answers with *", cdn?.origin === "null", JSON.stringify(cdn));
    const bytes = await until(async () => {
      const reply = await engine(setup, "status");
      return reply?.data?.download?.status === "running" && reply.data.download.bytes_received > 20e6 ? reply.data.download.bytes_received : null;
    }, 20000);
    check("shipped: the bytes arrive, under the pages' cross-origin isolation", bytes > 20e6 && (await setup.evaluate(() => crossOriginIsolated)), bytes);
    // The CDN exposes a strong ETag. Chrome should keep both bounded Range
    // headers across the CORS redirect, with no grant for either host.
    const ranges = server.requests.filter(r => r.host === cdn?.host && r.file === WEIGHTS && /^bytes=\d+-\d+$/.test(r.range))
      .map(r => r.range.slice(6).split("-").map(Number)).sort((a, b) => a[0] - b[0]);
    check("shipped: parallel parts reach the CDN in consecutive ranges",
      cdn?.range === "bytes=0-" && ranges.length >= 2 && ranges[0][0] > 0 && ranges[0][1] + 1 === ranges[1][0], JSON.stringify(ranges));
    await setup?.evaluate(() => chrome.runtime.sendMessage({ action: "anagram.nativeRequest", op: "models.delete", payload: { confirm: true } }));
  } finally {
    await run.close();
    await server.close();
    rmSync(copy, { recursive: true, force: true });
  }
}

// ---- a device with a choice: nothing downloads until one is picked --------------------------------

/** The browser's answer to the Native Messaging prompt, which no automation can click, stood
 *  in for: in the page that asks, and in the worker that checks before it switches. */
const answerPrompt = (page, yes) => page.addInitScript((yes) => {
  chrome.permissions.request = async () => yes;
}, yes);
const grantInWorker = (sw) => sw.evaluate(() => { chrome.permissions.contains = async () => true; });
const engineOf = async (page) => (await page.evaluate(() => chrome.runtime.sendMessage({ action: "getEngine" })))?.engine ?? null;
const shown = (page, selector) => page.evaluate((s) => { const el = document.querySelector(s); return !!el && !el.hidden && el.getClientRects().length > 0; }, selector);

const CHOICE = deviceBuild("linux-cpu", DEVICES["linux-cpu"]);
for (const lang of ["en", "zh-CN"]) {
  const w = words(lang);
  const server = await modelServer({ rate: 15e6 });
  const run = await launch(lang, server, undefined, CHOICE);
  const problems = [];
  try {
    const { context, sw } = run;
    const extId = new URL(sw.url()).host;
    const language = await sw.evaluate(() => chrome.i18n.getUILanguage());
    if (!language.toLowerCase().startsWith(lang.split("-")[0])) { console.log(`SKIP  ${lang}: the browser came up in ${language}`); continue; }
    const setup = await setupAfterInstall(run).catch(() => null);
    check(`${lang} choice: installing opens the setup page`, setup);
    if (!setup) continue;
    watch(setup, "onboarding.html", problems);
    await setup.bringToFront();
    const offered = await until(() => shown(setup, "#engine-pick-inbrowser"), 15000);
    const seen = await setup.evaluate(() => {
      const card = (engine) => document.querySelector(`.engine-choice-card[data-engine="${engine}"]`);
      const text = (el) => el?.innerText.replace(/\s+/g, " ").trim() ?? "";
      return { title: document.getElementById("engineTitle")?.textContent, oneClick: text(card("inbrowser")), terminal: text(card("native")),
        filled: !document.getElementById("engine-pick-inbrowser")?.dataset.variant, outline: document.getElementById("engine-pick-native")?.dataset.variant === "outline",
        panel: !document.getElementById("componentSettings")?.hidden };
    });
    check(`${lang} choice: a CPU-only desktop offers both engines`, offered && seen.title === w("engineChooseTitle") &&
      seen.filled && seen.outline && !seen.panel, JSON.stringify(seen));
    check(`${lang} choice: each card says what it is, and quotes no speed or memory`,
      seen.oneClick.includes(w("onbOnDevice")) && seen.terminal.includes(w("componentTitle")) &&
      seen.oneClick.includes(w("onbDownload")) && seen.oneClick.includes(size(DOWNLOAD_BYTES)) &&
      seen.terminal.includes(w("engineCpuChoice", "Terminal")) &&
      seen.terminal.includes(w("engineTerminalButton")) && !/\bms\b|memory|faster|毫秒|内存|更快/i.test(`${seen.oneClick} ${seen.terminal}`) &&
      !(await setup.evaluate(() => !!document.querySelector(".engine-cost, .engine-choice > .engine-note"))), JSON.stringify(seen));
    await sleep(3000);
    check(`${lang} choice: nothing downloads before a pick, and no engine is in use`, onlyCatalogRequests(server) && (await engineOf(setup)) === null,
      JSON.stringify(server.requests.slice(0, 3)));
    const popup = await extPage(context, extId, "popup.html", problems);
    await until(() => popup.evaluate((want) => !document.getElementById("action").disabled && document.getElementById("status").textContent === want, w("popupSetupNeeded")));
    check(`${lang} choice: the popup says setup is needed and offers it`, (await popup.evaluate(() => document.getElementById("action").textContent)) === w("engineSetUp"));
    await popup.close();

    // The local engine, refused: back to the choice, saying why; nothing changed.
    const refusing = await extPage(context, extId, "onboarding.html", problems, (p) => answerPrompt(p, false));
    await until(() => shown(refusing, "#engine-pick-native"));
    await refusing.click("#engine-pick-native");
    const reason = await until(() => textOf(refusing, ".engine-choice .engine-error"));
    check(`${lang} choice: a refused permission comes back to the choice with a line saying so`, reason === w("engineNativeRefused") &&
      (await shown(refusing, "#engine-pick-inbrowser")) && (await engineOf(refusing)) === null && onlyCatalogRequests(server), reason);
    await refusing.close();

    // The in-browser engine: its download starts, and its panel follows it.
    await setup.bringToFront();
    await setup.click("#engine-pick-inbrowser");
    const started = await until(async () => server.requests.find((r) => !r.preflight && r.file === WEIGHTS), 20000);
    const running = await until(async () => (await statusOf(setup)) === w("engineDownloading"), 20000);
    check(`${lang} choice: picking the in-browser engine starts its download, with Pause and Cancel`, started && running &&
      (await textOf(setup, "#component-primary")) === w("componentPauseDownload") && (await engineOf(setup)) === "inbrowser" &&
      (await setup.evaluate(() => document.getElementById("engineTitle")?.textContent)) === w("engineTitle"), await statusOf(setup));
    await engine(setup, "models.delete", { confirm: true });
    check(`${lang} choice: no errors in the pages`, problems.length === 0, problems.join(" | "));
  } finally {
    await run.close();
    await server.close();
  }
}

// The local engine, granted: its panel with the install command, and the engine in use.
{
  const w = words("en");
  const server = await modelServer({ rate: 15e6 });
  const run = await launch("en", server, undefined, CHOICE);
  try {
    const extId = new URL(run.sw.url()).host;
    const page = await extPage(run.context, extId, "onboarding.html", [], (p) => answerPrompt(p, true));
    await until(() => shown(page, "#engine-pick-native"));
    // Granted once the choice is up: a grant nobody chose for makes the local engine the one in use.
    await grantInWorker(run.sw);
    await page.click("#engine-pick-native");
    const command = await until(() => textOf(page, "#install-cmd"), 15000);
    check("choice: picking the local engine with the permission granted offers its verified install command", hasPinnedInstaller(command) &&
      (await engineOf(page)) === "native" && (await page.evaluate(() => document.getElementById("engineTitle")?.textContent)) === w("componentTitle") &&
      !(await shown(page, ".engine-choice")), command);
    await sleep(1000);
    check("choice: and downloads nothing into the browser", onlyCatalogRequests(server), JSON.stringify(server.requests.slice(0, 3)));
  } finally {
    await run.close();
    await server.close();
  }
}

// ---- what the device can afford --------------------------------------

for (const [name, want] of [["linux-nvidia", "nvidia"], ["linux-2gb", "cannot"], ["linux-4gb", "tight"], ["linux-4gb-f16", "tight"]]) {
  const w = words("en");
  const server = await modelServer({ rate: 15e6 });
  const run = await launch("en", server, undefined, deviceBuild(name, DEVICES[name]));
  try {
    const setup = await setupAfterInstall(run).catch(() => null);
    if (want === "nvidia") {
      await setup.click("#engine-pick-inbrowser");
      const selected = await until(async () => (await engineOf(setup)) === "inbrowser", 15000);
      check("Linux with usable WebGPU selects the browser engine", selected && !(await shown(setup, "#engine-pick-native")));
    } else if (want === "cannot") {
      const said = await until(() => textOf(setup, ".engine-cannot"), 15000);
      await sleep(2000);
      check("too little memory: the setup page says so plainly and downloads nothing", said === w("engineCannotRun") &&
        (await setup.evaluate(() => document.getElementById("engineTitle")?.textContent)) === w("engineCannotTitle") &&
        onlyCatalogRequests(server) && (await engineOf(setup)) === null && !(await shown(setup, ".engine-choice")), said);
    } else if (want === "tight") {
      await setup.locator("#engine-pick-inbrowser").click();
      const note = await until(() => textOf(setup, ".engine-tight"), 20000);
      check(`${name}: the FP32 engine sets up with the low-memory notice`, note === w("engineTight") &&
        (await until(async () => server.requests.find((r) => !r.preflight && r.file === WEIGHTS), 20000)), note);
      await engine(setup, "models.delete", { confirm: true });

    }
  } finally {
    await run.close();
    await server.close();
  }
}

// ---- Native Messaging: optional, and kept across an update from a release that required it -------

// A profile installs the test build as it was (Native Messaging required, as 0.7.0 shipped it),
// then updates the same extension to a build where it is optional: the browser takes
// it as optional without a warning, the grant is kept, the local engine stays the one in use,
// and its host answers. Taken back, it is gone: the local engine cannot be reached, and asking
// again is the browser's prompt. In Playwright's Chromium, and in ANAGRAM_CHROME when set.
async function nativeOptional(label, executablePath) {
  const { createNativeFixture, HOST_NAME } = await import("./fake-native.mjs");
  const { blockNativeHostInProfile, registerTestHost } = await import("./native-test-host.mjs");
  const fixture = await createNativeFixture();
  const server = await modelServer({ rate: 15e6 });
  const dir = mkdtempSync(join(tmpdir(), "anagram-update-"));
  const extension = join(dir, "extension");
  const profile = join(dir, "profile");
  mkdirSync(profile);
  blockNativeHostInProfile(profile);
  const manifestOf = (required) => {
    const manifest = JSON.parse(readFileSync(join(EXT, "manifest.json"), "utf8"));
    manifest.permissions = manifest.permissions.filter((p) => p !== "nativeMessaging");
    if (required) { manifest.permissions.push("nativeMessaging"); manifest.optional_permissions = []; manifest.version = "0.6.9"; }
    else manifest.optional_permissions = ["nativeMessaging"];
    return JSON.stringify(manifest);
  };
  cpSync(EXT, extension, { recursive: true });
  writeFileSync(join(extension, "test-device.json"), "{}");
  writeFileSync(join(extension, "manifest.json"), manifestOf(true));
  const run = await launch("en", server, profile, extension, executablePath);
  try {
    const extId = new URL(run.sw.url()).host;
    const version = await run.sw.evaluate(() => /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? "?");
    label = `${label} (Chrome ${version})`;
    registerTestHost(join(run.profile, "NativeMessagingHosts", `${HOST_NAME}.json`), fixture, "chrome", extId);
    const before = await run.sw.evaluate(async () => await chrome.permissions.contains({ permissions: ["nativeMessaging"] }));
    // This reader opted to see every label. The update must keep that preference
    // and continue to draw one label per article, including unflagged text.
    await run.sw.evaluate(() => chrome.storage.local.set({ displayMode: "all" }));
    // Keep one real document open through replacement of its extension world.
    // A visible chip alone can be an orphan from the old world. Check that
    // the worker can still talk to its owner and that each article has one.
    await waitForRegistration(run.sw);
    const story = await run.context.newPage();
    const url = "https://open-tab.test/story";
    await story.route(url, route => route.fulfill({ contentType: "text/html",
      body: `<!doctype html><main><article><p>${PARA(1)}</p></article></main>` }));
    await story.goto(url);
    await story.bringToFront();
    const tab = await run.sw.evaluate(async url => (await chrome.tabs.query({ url }))[0]?.id, url);
    const scored = (ext, expected) => until(async () => {
      const state = await ext.evaluate(id => chrome.tabs.sendMessage(id, { action: "getTabState" }, { frameId: 0 }), tab);
      return state?.scored === expected && state.unavailable === 0 && await story.evaluate(n => {
        const articles = [...document.querySelectorAll("article")];
        return articles.length === n && articles.every(el => el.querySelectorAll('[data-anagram="host"]').length === 1);
      }, expected);
    });
    check(`${label}: one paragraph is scored before the update`, await scored(run.sw, 1));
    // Across browser restarts CDP produces a fresh install and drops the grant.
    // Updating in place fires onInstalled("update") and preserves user choices.
    const update = manifestOf(false);
    writeFileSync(join(extension, "manifest.json"), update);
    const updatedId = await loadUnpacked(run.context, extension);
    const page = await extPage(run.context, extId, "options.html", []);
    const after = await page.evaluate(async () => ({
      granted: await chrome.permissions.contains({ permissions: ["nativeMessaging"] }),
      displayMode: (await chrome.storage.local.get("displayMode")).displayMode,
      optional: chrome.runtime.getManifest().optional_permissions,
      version: chrome.runtime.getManifest().version,
    }));
    check(`${label}: the same extension was upgraded`, updatedId === extId && after.version === JSON.parse(update).version, JSON.stringify(after));
    check(`${label}: the update preserves Every paragraph`, after.displayMode === "all", after.displayMode);
    // What chrome://extensions lists under the extension's errors: an optional permission the
    // browser does not take as one is dropped with a warning there.
    const manager = await run.context.newPage();
    await manager.goto(`chrome://extensions/?id=${extId}`);
    await manager.waitForFunction(() => typeof chrome.developerPrivate?.getExtensionInfo === "function");
    const warnings = await manager.evaluate((id) => chrome.developerPrivate.getExtensionInfo(id).then((info) => [...(info.installWarnings ?? []), ...(info.manifestErrors ?? []).map((e) => e.message)]), extId);
    await manager.close();
    check(`${label}: nativeMessaging is taken as an optional permission, without a warning`, after.optional.includes("nativeMessaging") && warnings.length === 0, JSON.stringify(warnings));
    const health = await until(async () => { const s = await page.evaluate(() => chrome.runtime.sendMessage({ action: "getBackendStatus", probe: true })); return s?.active === "server" ? s : null; }, 20000);
    check(`${label}: an update keeps Native Messaging granted, the local engine stays in use and connectNative reaches its host`,
      before === true && after.granted === true && (await engineOf(page)) === "native" && health?.engine === "native",
      JSON.stringify({ before, after, health }));
    await story.bringToFront();
    check(`${label}: the same tab reconnects without a reload or duplicate marks`, await scored(page, 1));
    await story.evaluate(text => {
      const next = document.createElement("article");
      next.appendChild(document.createElement("p")).textContent = text;
      document.querySelector("main").append(next);
    }, PARA(2));
    check(`${label}: new writing on the updated tab is also scored`, await scored(page, 2));
    await story.close();
    const removed = await page.evaluate(async () => chrome.permissions.remove({ permissions: ["nativeMessaging"] }));
    const gone = await until(async () => (await engineOf(page)) === null, 10000);
    const status = await page.evaluate(() => chrome.runtime.sendMessage({ action: "getBackendStatus", probe: true }));
    check(`${label}: taken back, the local engine cannot be reached, and setup asks again which engine`, removed && gone && status?.active === "down" && status.setup?.state === "needed", JSON.stringify(status));
    await page.close();
  } finally {
    await run.close();
    await server.close();
    fixture.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}
await nativeOptional("Chromium", null);
if (process.env.ANAGRAM_CHROME) await nativeOptional("ANAGRAM_CHROME", process.env.ANAGRAM_CHROME);

// ---- Settings: to the local engine and back ------------------------------------------------------

{
  const w = words("en");
  const server = await modelServer({ rate: 15e6 });
  const run = await launch("en", server);
  const problems = [];
  try {
    const extId = new URL(run.sw.url()).host;
    const setup = await setupAfterInstall(run);
    await setup.click("#engine-pick-inbrowser");
    const partial = await until(async () => (await engine(setup, "status"))?.data?.download?.bytes_received > 5e6, 20000);
    if (!partial || !(await engine(setup, "models.pause"))?.ok) {
      throw new Error("Could not pause the test download: " + JSON.stringify((await engine(setup, "status"))?.data?.download));
    }
    await setup.close();
    await grantInWorker(run.sw);
    const settings = await extPage(run.context, extId, "options.html", problems, (p) => answerPrompt(p, true));
    await settings.click("#engine-manage");
    const offer = await until(async () => (await shown(settings, "#engine-switch")) && textOf(settings, "#engine-switch"), 15000);
    check("Settings: the in-browser engine in use offers the local engine", offer === w("engineSwitchToNative"), offer);
    await settings.click("#engine-switch");
    const command = await until(() => textOf(settings, "#install-cmd"), 15000);
    const left = await until(() => textOf(settings, "#engine-delete-leftover"), 10000);
    check("Settings: switching asks for the permission, then shows the install command, and the engine in use is the local one",
      hasPinnedInstaller(command) && (await engineOf(settings)) === "native" && (await textOf(settings, "#engineLabel")) === w("componentTitle"), command);
    check("Settings: it offers to delete what the in-browser engine left, and deletes nothing by itself",
      /^Delete in-browser model \(\d+ MB\)$/.test(left ?? "") &&
      (await settings.evaluate(async () => { try { await (await navigator.storage.getDirectory()).getDirectoryHandle("anagram-engine"); return true; } catch { return false; } })), left);
    // Simulate an interrupted state write with the browser engine closed. Reopening
    // Settings must still offer the same files for removal without resuming the download.
    await settings.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("anagram-engine");
      const state = await dir.getFileHandle("state.json");
      const writer = await state.createWritable();
      await writer.write("{");
      await writer.close();
    });
    await settings.reload();
    const recovered = await until(() => textOf(settings, "#engine-delete-leftover"), 10000);
    check("Settings: damaged download metadata does not hide leftover files", !!left && recovered === left, recovered);
    await settings.click("#engine-manage");
    await settings.click("#engine-delete-leftover");
    const deleted = await until(async () => !(await shown(settings, "#engine-delete-leftover")) &&
      settings.evaluate(async () => { try { await (await navigator.storage.getDirectory()).getDirectoryHandle("anagram-engine"); return false; } catch { return true; } }), 10000);
    check("Settings: Delete them removes the in-browser engine's files", deleted);
    const back = await until(async () => (await shown(settings, "#engine-switch")) && textOf(settings, "#engine-switch"));
    check("Settings: the local engine in use offers the in-browser one", back === w("engineSwitchToInBrowser"), back);
    const before = server.requests.length;
    await settings.click("#engine-switch");
    const downloading = await until(async () => server.requests.slice(before).some(r => r.file === WEIGHTS && !r.preflight)
      && (await statusOf(settings)) === w("engineDownloading"), 20000);
    check("Settings: switching back starts the in-browser engine's setup", downloading && (await engineOf(settings)) === "inbrowser" &&
      (await textOf(settings, "#engineLabel")) === w("engineTitle"), await statusOf(settings));
    await engine(settings, "models.delete", { confirm: true });
    check("Settings: no errors in the pages", problems.length === 0, problems.join(" | "));
  } finally {
    await run.close();
    await server.close();
  }
}

// ---- the flow, in each language ---------------------------------------------------------------

for (const lang of ["en", "zh-CN"]) {
  const w = words(lang);
  const server = await modelServer({ rate: 15e6 });
  let run = await launch(lang, server);
  const problems = [];
  try {
    const { context, sw } = run;
    check(`${lang}: the background worker starts`, sw);
    if (!sw) continue;
    sw.on("console", (m) => { if (m.type() === "error") problems.push(`worker: ${m.text()}`); });
    const extId = new URL(sw.url()).host;
    const language = await sw.evaluate(() => chrome.i18n.getUILanguage());
    if (!language.toLowerCase().startsWith(lang.split("-")[0])) { console.log(`SKIP  ${lang}: the browser came up in ${language}`); continue; }

    const worker = await sw.evaluate(async () => ({ manifest: chrome.runtime.getManifest(), connectNative: typeof chrome.runtime.connectNative,
      granted: await chrome.permissions.contains({ permissions: ["nativeMessaging"] }) }));
    check(`${lang}: Native Messaging is optional and not granted, and there is no connectNative to call`,
      !worker.manifest.permissions.includes("nativeMessaging") && worker.manifest.optional_permissions.includes("nativeMessaging") &&
      !worker.granted && worker.connectNative === "undefined", JSON.stringify(worker.manifest.permissions));
    check(`${lang}: the manifest names no model host`, !/huggingface|hf\.co|fbaipublicfiles/.test(JSON.stringify(worker.manifest)), JSON.stringify(worker.manifest.optional_host_permissions));

    // The recommendation is one of several detector releases.
    let setup = await setupAfterInstall(run).catch(() => null);
    check(`${lang}: installing opens the setup page`, setup, context.pages().map((p) => p.url()).join(" "));
    if (!setup) continue;
    watch(setup, "onboarding.html", problems);
    await setup.bringToFront();
    await setup.click("#engine-pick-inbrowser");
    const running = await until(async () => (await statusOf(setup)) === w("engineDownloading"), 20000);
    check(`${lang}: the selected download runs with Pause and Cancel`, running &&
      (await textOf(setup, "#component-primary")) === w("componentPauseDownload") && (await textOf(setup, "#engine-cancel")) === w("engineCancelDownload"),
      `${await statusOf(setup)} · ${await textOf(setup, "#component-primary")} · ${await textOf(setup, "#engine-cancel")}`);
    check(`${lang}: its card is the in-browser engine's`, (await setup.evaluate(() => document.querySelector("#componentSettings")?.closest(".card")?.querySelector("h2")?.textContent)) === w("engineTitle"));
    const cdn = await until(async () => server.requests.find((r) => r.host.endsWith(".hf.co") && r.file === WEIGHTS));
    const weights = server.requests.findIndex(r => r.host === "huggingface.co" && r.file === WEIGHTS && !r.preflight);
    const preceding = server.requests.slice(0, weights).map(r => r.file);
    check(`${lang}: setup fetched the configuration and tokenizer before the weights`,
      weights > 0 && preceding.includes("backbone/config.json") && preceding.includes("tokenizer/tokenizer.json"), JSON.stringify(preceding));
    check(`${lang}: Hugging Face's redirect to its CDN is followed`, cdn, JSON.stringify(server.requests.slice(0, 4)));
    check(`${lang}: nothing is asked of any host but Hugging Face's`, server.requests.every((r) => HUGGING_FACE.test(r.host) && r.file !== "lid.176.ftz"),
      JSON.stringify(server.requests.filter((r) => !HUGGING_FACE.test(r.host))));
    const lid = await setup.evaluate(async (path) => {
      const bytes = new Uint8Array(await (await fetch(chrome.runtime.getURL(path))).arrayBuffer());
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
      return { size: bytes.length, hash };
    }, "vendor/engine/lid.176.ftz");
    check(`${lang}: the package carries the pinned lid.176.ftz`, lid.size === LID.size_bytes && lid.hash === LID.sha256, JSON.stringify(lid));

    // The download: progress, speed, time left, in the setup page and the popup.
    const withSpeed = await until(async () => {
      const line = await textOf(setup, "#engine-progress");
      return line && line.includes(w("engineSpeed", "").trim()) ? line : null;
    }, 15000);
    const left = ["engineLeftUnderMinute", "engineLeftMinutes_one", "engineLeftMinutes_other", "engineLeftHours"].map((key) => pattern(lang, key));
    check(`${lang}: the progress line has bytes of the total, time left and speed, and the percentage is on the bar's row`,
      withSpeed && progressStart(lang).test(withSpeed) && withSpeed.includes(size(DOWNLOAD_BYTES)) && left.some((re) => re.test(withSpeed)) &&
      /^\d+%$/.test(await textOf(setup, ".engine-percent") ?? ""), withSpeed);
    check(`${lang}: the progress bar moves`, await setup.evaluate(() => { const b = document.querySelector('#componentSettings [role="progressbar"]'); const n = Number(b?.getAttribute("aria-valuenow")); return !b.hidden && n > 0 && n < 100 && getComputedStyle(b.firstElementChild).animationName === "pbar-move"; }));
    check(`${lang}: the setup page can close during the download`, (await textOf(setup, ".engine-keepopen")) === w("engineBackgroundDownload"));
    const popup = await extPage(context, extId, "popup.html", problems);
    const popupLine = await until(async () => {
      const line = await popup.evaluate(() => document.getElementById("status").textContent);
      return /\d/.test(line) ? line : null;
    });
    const percent = Number(/(\d+)%/.exec(popupLine ?? "")?.[1]);
    check(`${lang}: the popup shows the download's progress`, popupLine === w("popupSetupDownloading", percent) &&
      (await popup.evaluate(() => document.getElementById("action").textContent)) === w("engineShowProgress"), popupLine);
    await setup.close();
    const continued = await until(async () => Number(/(\d+)%/.exec(await textOf(popup, "#status") ?? "")?.[1]) > percent);
    check(`${lang}: the download continues with the setup tab closed`, continued);
    setup = await extPage(context, extId, "onboarding.html", problems);
    await popup.close();
    // The toolbar menu follows the engine through the background setup feed.
    const live = await extPage(context, extId, "popup.html", problems);
    await live.evaluate(() => { window.__pushes = 0; chrome.runtime.onMessage.addListener((m) => { if (m?.action === "engineSetup") window.__pushes++; }); });
    const firstSeen = { engine: new Map(), popup: new Map() };
    const saw = (which) => (text) => { const p = /(\d+)%/.exec(text ?? "")?.[1]; if (p !== undefined && !firstSeen[which].has(p)) firstSeen[which].set(p, Date.now()); };
    for (const end = Date.now() + 6000; Date.now() < end; await sleep(40)) {
      await Promise.all([
        engine(setup, "status").then((s) => { const d = s?.data?.download; if (d?.status === "running") saw("engine")(`${Math.floor((d.bytes_received * 100) / d.total_bytes)}%`); }),
        live.evaluate(() => document.getElementById("status").textContent).then(saw("popup")),
      ]);
    }
    // Figures the engine reached while it was watched: the first one it was already showing.
    const reached = [...firstSeen.engine.keys()].slice(1);
    const lag = (which) => reached.filter((p) => firstSeen[which].has(p)).map((p) => firstSeen[which].get(p) - firstSeen.engine.get(p));
    const popupLag = lag("popup");
    check(`${lang}: each new download percentage reaches the popup within a second`,
      reached.length >= 3 && popupLag.length >= reached.length - 1 && Math.max(...popupLag) <= 1000, JSON.stringify({ reached, popupLag }));

    // A connection that drops is retried by the engine on its own.
    await setup.bringToFront();
    server.set({ status: 503 });
    server.drop();
    const retrying = await until(async () => (await textOf(setup, "#engine-progress"))?.includes(w("engineRetrying")), 15000);
    check(`${lang}: a dropped connection says it is trying again`, retrying, await textOf(setup, "#engine-progress"));
    server.set({ status: 0 });
    const recovered = await until(async () => {
      const line = await textOf(setup, "#engine-progress");
      return line && !line.includes(w("engineRetrying")) && (await statusOf(setup)) === w("engineDownloading");
    }, 20000);
    check(`${lang}: …and carries on when the connection is back`, recovered, await textOf(setup, "#engine-progress"));

    // Pause, then Resume from the bytes on disk.
    await setup.click("#component-primary");
    const paused = await until(async () => (await statusOf(setup)) === w("enginePaused"), 15000);
    const pausedLine = await textOf(setup, "#engine-progress");
    check(`${lang}: Pause stops the download and keeps its progress`, paused && progressStart(lang).test(pausedLine ?? "") && !pausedLine.includes(w("engineSpeed", "").trim()) &&
      (await textOf(setup, "#component-primary")) === w("componentResumeDownload") && (await textOf(setup, ".engine-keepopen")) === null &&
      (await setup.evaluate(() => getComputedStyle(document.querySelector('#componentSettings [role="progressbar"]').firstElementChild).animationName)) === "none", pausedLine);
    const pausedAt = Date.now();
    const popupPaused = await until(async () => pattern(lang, "popupSetupPaused").test(await live.evaluate(() => document.getElementById("status").textContent)), 5000, 50);
    const popupPausedMs = Date.now() - pausedAt;
    const pushes = await live.evaluate(() => window.__pushes);
    await sleep(3000);
    check(`${lang}: the popup says paused at once, and nothing is pushed while no download runs`,
      popupPaused && popupPausedMs <= 1500 && (await live.evaluate(() => window.__pushes)) === pushes, `${popupPausedMs} ms, ${pushes} pushes`);
    await live.close();
    await setup.reload();
    await setup.locator("#component-primary").waitFor();
    check(`${lang}: reopening setup restores the paused download and its Resume action`,
      (await until(async () => (await statusOf(setup)) === w("enginePaused"))) && (await textOf(setup, "#component-primary")) === w("componentResumeDownload"));
    let before = server.requests.length;
    await setup.click("#component-primary");
    await until(async () => (await statusOf(setup)) === w("engineDownloading"), 15000);
    const resumedAt = await until(async () => server.requests.slice(before).find((r) => r.file === WEIGHTS && !r.preflight)?.range);
    check(`${lang}: Resume asks for the rest of the file`, /^bytes=[1-9]\d*-$/.test(resumedAt ?? ""), resumedAt);

    // Cancel: a confirmation, then the parts go and setup starts over.
    await setup.click("#engine-cancel");
    const dialog = await until(() => setup.evaluate(() => { const d = document.querySelector("#componentSettings dialog"); return d?.open ? d.textContent : null; }));
    check(`${lang}: Cancel asks first, saying what is deleted`, dialog?.includes(w("engineKeepDownloading")) && dialog.includes(w("engineCancelDownload")), dialog);
    await setup.click("#engine-confirm");
    const cancelled = await until(async () => (await statusOf(setup)) === w("engineNotSetUp"), 20000);
    const after = await engine(setup, "status");
    check(`${lang}: Cancel deletes what arrived and setup starts over`, cancelled && after?.data?.state === "needs_models" && after.data.storage.models_bytes < 10000,
      JSON.stringify(after?.data?.storage));
    // An update after a Cancel does not start it again.
    before = server.requests.length;
    await updated(sw);
    await sleep(3000);
    check(`${lang}: after Cancel, an update does not start the download again`,
      onlyCatalogRequests(server, before) && (await engine(setup, "status"))?.data?.state === "needs_models", JSON.stringify(server.requests.slice(before)));
    await setup.close();

    // Not set up: the setup page and Settings show the in-browser block, what it needs, and no command.
    for (const name of ["onboarding", "options"]) {
      const page = await extPage(context, extId, `${name}.html`, problems);
      await until(async () => (await statusOf(page)) === w("engineNotSetUp"), 15000);
      if (name === "options") await page.click("#engine-manage");
      const seen = await page.evaluate(() => ({
        block: !!document.querySelector('#componentSettings[data-engine="in-browser"]'),
        installUi: !!document.querySelector("#install, #install-cmd, #install-copy"),
        text: document.body.innerText,
        version: document.getElementById("version")?.textContent ?? "",
        primary: document.getElementById("component-primary")?.textContent ?? "",
        note: (e => e && !e.hidden ? e.textContent : null)(document.querySelector("#componentSettings .engine-note")),
        isolated: crossOriginIsolated,
      }));
      check(`${lang}: ${name} shows the in-browser engine block, not set up`, seen.block && (await statusOf(page)) === w("engineNotSetUp"), await statusOf(page));
      check(`${lang}: ${name} offers the one-time download by its size, with no word of a permission`, seen.primary === w("engineSetUpButton", size(DOWNLOAD_BYTES)) &&
        seen.note === null && !/huggingface|dl\.fbaipublicfiles/.test(seen.text), seen.primary);
      check(`${lang}: ${name} shows the in-browser engine in use, and ${name === "options" ? "offers the local engine" : "no switch"}`,
        (await page.evaluate(() => chrome.runtime.sendMessage({ action: "getEngine" })))?.engine === "inbrowser" &&
        (name === "options" ? (await shown(page, "#engine-switch")) && (await textOf(page, "#engine-switch")) === w("engineSwitchToNative") : !(await shown(page, "#engine-switch"))));
      check(`${lang}: ${name} shows no install command, update, uninstall or benchmark`,
        !seen.installUi && !/curl|Invoke-RestMethod|install\.sh|Terminal|终端/.test(seen.text) &&
        ![w("componentUpdate"), w("componentUninstall")].some((label) => seen.text.includes(label)) && !/benchmark|基准/i.test(seen.text), seen.text.slice(0, 300));
      check(`${lang}: ${name} is cross-origin isolated (the manifest's keys)`, seen.isolated === true);
      if (name === "options") check(`${lang}: Settings shows the active engine and its status`,
        (await textOf(page, "#engineLabel")) === w("engineTitle") && (await rawStatusOf(page)) === w("engineNotSetUp"), await rawStatusOf(page));
      if (name === "onboarding") {
        const reply = await engine(page, "status");
        check(`${lang}: a contract request reaches the in-browser engine through the offscreen document`,
          reply?.ok === true && reply.data?.state === "needs_models" && reply.data?.home === "opfs:anagram-engine", JSON.stringify(reply).slice(0, 300));
        const status = await page.evaluate(() => chrome.runtime.sendMessage({ action: "getBackendStatus", probe: true }));
        check(`${lang}: the worker reports scoring down for want of setup`, status?.active === "down" && status.setup?.state === "needed", JSON.stringify(status));
      }
      await page.close();
    }

    // The popup: not set up, one button, and it opens setup.
    const popup2 = await extPage(context, extId, "popup.html", problems);
    // The popup paints the tab's own state first and the engine's once the worker answers.
    await until(() => popup2.evaluate((want) => !document.getElementById("action").disabled && document.getElementById("status").textContent === want, w("popupSetupNeeded")));
    const popupSeen = await popup2.evaluate(() => ({ status: document.getElementById("status").textContent, action: document.getElementById("action").textContent, text: document.body.innerText }));
    check(`${lang}: the popup says setup is needed, with one button for it`, popupSeen.status === w("popupSetupNeeded") && popupSeen.action === w("engineSetUp"), JSON.stringify(popupSeen));
    check(`${lang}: the popup shows no install command`, !/curl|Invoke-RestMethod|install\.sh/.test(popupSeen.text));
    const opened = context.waitForEvent("page", { timeout: 10000 }).catch(() => null);
    await popup2.click("#action");
    const setupTab = await opened;
    await setupTab?.waitForURL(`chrome-extension://${extId}/onboarding.html`, { timeout: 10000 });
    check(`${lang}: the popup's button opens the setup page`, setupTab?.url().endsWith("/onboarding.html"), setupTab?.url());
    await setupTab?.close();
    if (!popup2.isClosed()) await popup2.close();

    // Save-Data: the setup page says why the download waits, beside Set up.
    const saving = await extPage(context, extId, "onboarding.html", problems, (p) => p.addInitScript(() => {
      Object.defineProperty(navigator, "connection", { configurable: true, value: { saveData: true } });
    }));
    await until(async () => (await statusOf(saving)) === w("engineNotSetUp"));
    check(`${lang}: with Save-Data on, the setup page says the download waits, and offers Set up`,
      (await until(() => textOf(saving, "#componentSettings .engine-note"))) === w("engineSaveData") &&
      (await textOf(saving, "#component-primary")) === w("engineSetUpButton", size(DOWNLOAD_BYTES)), await textOf(saving, "#componentSettings .engine-note"));
    await saving.close();

    // A disk too full to start: said as the page opens, and a click downloads nothing.
    before = server.requests.length;
    const full = await extPage(context, extId, "onboarding.html", problems, (p) => p.addInitScript(() => {
      navigator.storage.estimate = () => Promise.resolve({ quota: 500e6, usage: 100e6 });
    }));
    await until(async () => (await statusOf(full)) === w("engineNotSetUp"));
    const fullText = await until(() => textOf(full, "#componentSettings .component-error"));
    await full.click("#component-primary");
    await sleep(500);
    check(`${lang}: a disk too full to start says how much room to make, and downloads nothing`,
      fullText === w("engineDiskFull", size(DOWNLOAD_BYTES - 400e6)) && (lang !== "en" || fullText.endsWith("then click Retry.")) && (await textOf(full, "#component-primary")) === w("panelRetry") &&
      (await textOf(full, "#componentSettings .component-error")) === fullText && onlyCatalogRequests(server, before), fullText);
    await full.close();

    // Set up against a server that fails: a failed setup, with what to do and Retry; Retry downloads.
    server.set({ status: 404 });
    const again = await extPage(context, extId, "onboarding.html", problems);
    await until(async () => (await statusOf(again)) === w("engineNotSetUp"));
    await again.click("#component-primary");
    const failed = await until(async () => (await statusOf(again)) === w("engineSetupFailed"), 20000);
    check(`${lang}: a server that refuses the download is a failed setup, with what to do and Retry`, failed &&
      (await textOf(again, "#componentSettings .component-error")) === w("engineServerDown") && (await textOf(again, "#component-primary")) === w("panelRetry") &&
      !!(await textOf(again, "#componentSettings .component-details")), await textOf(again, "#componentSettings .component-error"));
    // Resume a multi-request transfer after its worker disappears. Other
    // scenarios on this server use a single stream without a validator.
    server.set({ status: 0, etag: '"model-v1"' });
    await again.click("#component-primary");
    const downloading = await until(async () => (await statusOf(again)) === w("engineDownloading") && (await textOf(again, ".engine-percent"))?.match(/^[1-9]\d*%$/), 20000);
    check(`${lang}: Retry downloads`, downloading, await statusOf(again));
    await again.close();

    // The engine goes away during the download Retry started, as it does when the browser
    // closes: its offscreen document is closed. Nothing starts it again by itself. On an
    // update the background resumes the download, unless the browser asks to save data.
    // (Reloading an unpacked extension can fire onInstalled "install" again, which a
    // browser that installed the extension once never does; so the worker's own events
    // stand in for the restart and the update.)
    const bytesOnDisk = await (async () => {
      const page = await extPage(context, extId, "options.html", problems);
      const s = await until(async () => { const r = await engine(page, "status"); return r?.data?.download?.bytes_received > 0 ? r.data : null; });
      await page.close();
      return s?.download?.bytes_received ?? 0;
    })();
    await sw.evaluate(() => chrome.offscreen.closeDocument());
    await sleep(1500);
    const restartAt = server.requests.length;
    await sleep(2500);
    check(`${lang}: with the engine gone mid-download, nothing starts it again by itself`, onlyCatalogRequests(server, restartAt), JSON.stringify(server.requests.slice(restartAt)));
    // Nor a page Anagram would read starting to open in the tab in front: the warm-up asks only
    // an engine that is running (lib/backend/warmup.ts). This one never arrives, so no content
    // script asks either.
    const opening = await context.newPage();
    await opening.bringToFront();
    await opening.goto("http://unreachable.test/").catch(() => {});
    await sleep(3000);
    check(`${lang}: …nor a page starting to open in the tab in front`, onlyCatalogRequests(server, restartAt), JSON.stringify(server.requests.slice(restartAt)));
    await opening.close();
    await saveData(sw, true);
    await updated(sw);
    await sleep(3000);
    check(`${lang}: an update while the browser asks to save data does not start the download`, onlyCatalogRequests(server, restartAt), JSON.stringify(server.requests.slice(restartAt)));
    await saveData(sw, false);
    await updated(sw);
    const resumed = await until(async () => server.requests.slice(restartAt).find((r) => r.file === WEIGHTS && !r.preflight && r.range), 20000);
    check(`${lang}: an update resumes a download that was under way, from the bytes on disk`,
      bytesOnDisk > 0 && Number(/^bytes=(\d+)-$/.exec(resumed?.range ?? "")?.[1]) > 0, JSON.stringify({bytesOnDisk, resumed, requests: server.requests.slice(restartAt).map(({file,range}) => ({file,range}))}));
    // Cancelled, nothing starts it again: not an update (above), not a relaunch of the browser.
    const settings = await extPage(context, extId, "options.html", problems);
    const gone = await engine(settings, "models.delete", { confirm: true });
    check(`${lang}: cancelled again`, gone?.data?.state === "needs_models", JSON.stringify(gone?.data).slice(0, 200));
    await settings.close();
    await run.close({ keep: true });
    const lastAt = server.requests.length;
    run = await launch(lang, server, run.profile);
    check(`${lang}: the browser comes back, with the same extension`, run.sw && new URL(run.sw.url()).host === extId, run.sw?.url());
    await sleep(3000);
    const last = await extPage(run.context, extId, "options.html", problems);
    const state = await until(async () => (await engine(last, "status"))?.data?.state);
    check(`${lang}: after a Cancel, a browser relaunch does not start the download again`,
      state === "needs_models" && onlyCatalogRequests(server, lastAt), `${state} · ${JSON.stringify(server.requests.slice(lastAt))}`);
    await last.close();

    // States the local server cannot reach quickly, in this language's words.
    const scripted = async (name, options = {}) => {
      const page = await extPage(run.context, extId, "options.html", problems, (p) => scriptEngine(p, name, options));
      await until(async () => { const s = await statusOf(page); return s && s !== w("componentStarting"); });
      await page.waitForTimeout(200);
      if (name === "ready_gpu" && !options.crashed) await page.click("#engine-manage");
      const seen = await page.evaluate(() => ({
        status: document.querySelector("#componentSettings .component-status")?.textContent,
        error: (e => e && !e.hidden ? e.textContent : null)(document.querySelector("#componentSettings .component-error")),
        where: (e => e && !e.hidden ? e.textContent : null)(document.querySelector("#componentSettings .engine-where")),
        primary: (e => e && !e.hidden ? e.textContent : null)(document.getElementById("component-primary")),
        // Settings' line of controls: Delete model files, the idle unload and the engine switch.
        manage: ["engine-delete", "idleUnload"].every((id) => (e => !!e && e.getClientRects().length > 0)(document.getElementById(id))),
        folds: document.querySelectorAll("#componentSettings details").length,
      }));
      await page.close();
      return { ...seen, stage: stageOf(seen.status) };
    };
    for (const [name, key] of [["network", "engineNetworkLost"], ["storage", "engineDiskFull"], ["server", "engineServerDown"], ["damaged", "engineDamaged"], ["stopped_download", "engineDownloadStopped"]]) {
      const seen = await scripted(name);
      const want = key === "engineDiskFull" ? w(key, size(STATES.storage.download.total_bytes - STATES.storage.download.bytes_received)) : w(key);
      check(`${lang}: a download stopped by ${name} says what to do, with Retry`,
        seen.stage === w("engineSetupFailed") && seen.error === want && seen.primary === w("panelRetry"), JSON.stringify(seen));
    }
    const gpu = await scripted("ready_gpu");
    const readyOn = (device) => w("engineStatusDevice", w("componentReady"), device);
    check(`${lang}: ready on the GPU, in Settings' words, with model removal and idle unloading available under Manage`,
      gpu.status === readyOn("GPU") && gpu.where === null && gpu.manage && gpu.folds === 0 && !gpu.primary, JSON.stringify(gpu));
    const cpu = await scripted("ready_cpu");
    check(`${lang}: ready on the CPU says so in words`, cpu.status === readyOn("CPU"), cpu.status);
    const loading = await scripted("loading");
    check(`${lang}: a model loading says so`, loading.stage === w("engineLoading") && !loading.error, JSON.stringify(loading));
    const broken = await scripted("load_failed");
    check(`${lang}: a model that will not load says what to do, with Retry`, broken.error === w("engineLoadFailed") && broken.primary === w("panelRetry"), JSON.stringify(broken));
    const crashed = await scripted("ready_gpu", { crashed: true });
    check(`${lang}: an engine given up on for crashing says so, with Retry`, crashed.error === w("componentEngineCrashed") && crashed.primary === w("panelRetry"), JSON.stringify(crashed));
    const loadingPopup = await extPage(run.context, extId, "popup.html", problems, (p) => scriptEngine(p, "loading"));
    await until(() => loadingPopup.evaluate(() => !document.getElementById("action").disabled));
    const loadingSeen = await loadingPopup.evaluate(() => ({ status: document.getElementById("status").textContent, action: document.getElementById("action").textContent }));
    check(`${lang}: while the model starts, the popup says so rather than "not ready"`,
      loadingSeen.status === w("engineLoading") && loadingSeen.action === w("engineShowProgress"), JSON.stringify(loadingSeen));
    await loadingPopup.close();

    // The rest of the extension's pages under cross-origin isolation: the reader opens a PDF.
    const reader = await extPage(run.context, extId, "reader.html", problems);
    await reader.locator("#drop:not([hidden])").waitFor({ timeout: 15000 }).catch(() => {});
    await reader.setInputFiles("#file", { name: "document.pdf", mimeType: "application/pdf", buffer: TEST_PDF });
    const rendered = await until(() => reader.evaluate(() => document.querySelectorAll(".textLayer span").length > 0), 20000);
    check(`${lang}: the reader opens a PDF, isolated`, rendered && (await reader.evaluate(() => crossOriginIsolated)), "");
    await reader.close();
    for (const name of ["popup", "paste"]) {
      const page = await extPage(run.context, extId, `${name}.html`, problems);
      check(`${lang}: the ${name} page is cross-origin isolated`, await until(() => page.evaluate(() => crossOriginIsolated)));
      await page.close();
    }
    check(`${lang}: no errors in the worker or the pages`, problems.length === 0, problems.join(" | "));
  } finally {
    await run.close();
    await server.close();
  }
}

// ---- a disk that fills up mid-download -------------------------------------------------------------

// The storage estimate Set up checks can promise room that is not there, so the write that finds
// the disk full is what stops the download. The engine worker's writes to the origin-private file
// system are made to fail over the DevTools protocol (nothing of the extension changes), both ways
// a full disk fails them: a quota's end throws QuotaExceededError, and a disk that is itself full
// under unlimitedStorage answers Chrome's FILE_ERROR_NO_SPACE (-8) as the count written, 2^32 - 8
// (Chrome 149 on a 400 MB disk image). Each time, Retry with room again carries on.
{
  const w = words("en");
  const server = await modelServer({ rate: 40e6 });
  const run = await launch("en", server, undefined, EXT, undefined, [DEVTOOLS_PORT]);
  const problems = [];
  let worker;
  try {
    const setup = await setupAfterInstall(run);
    watch(setup, "onboarding.html", problems);
    await setup.click("#engine-pick-inbrowser");
    let onDisk = 0;
    for (const refusal of ["thrown", "counted"]) {
      await until(async () => (await engine(setup, "status"))?.data?.download?.bytes_received > onDisk + 40e6, 30000);
      worker ??= await engineWorker(run.profile);
      await worker.evaluate(`(() => {
        if (!self.__write) {
          self.__write = FileSystemSyncAccessHandle.prototype.write;
          FileSystemSyncAccessHandle.prototype.write = function (buffer, options) {
            if (self.__diskFull === "thrown") throw new DOMException("No space available for this operation", "QuotaExceededError");
            if (self.__diskFull === "counted") return 2 ** 32 - 8;
            return self.__write.call(this, buffer, options);
          };
        }
        self.__diskFull = ${JSON.stringify(refusal)};
      })()`);
      const filledAt = Date.now();
      const failed = await until(async () => (await engine(setup, "status"))?.data?.download?.status === "failed", 10000, 50);
      const stoppedMs = Date.now() - filledAt;
      const requests = server.requests.length;
      const shown = await until(async () => (await statusOf(setup)) === w("engineSetupFailed") && textOf(setup, "#componentSettings .component-error"), 10000);
      await sleep(3000);
      const { data } = await engine(setup, "status");
      const received = Math.min(data.download.total_bytes, Math.max(data.download.bytes_received, data.storage.models_bytes));
      console.log(`full disk (${refusal}): stopped ${stoppedMs} ms after the disk filled, at ${data.storage.models_bytes} bytes; "${shown}"`);
      check(`full disk (${refusal}): a write that finds the disk full stops the download at once, without a retry`,
        failed && stoppedMs < 2000 && onlyCatalogRequests(server, requests) && data.download.error === `There is not enough free disk space for ${WEIGHTS}`,
        JSON.stringify({ stoppedMs, error: data.download.error, after: server.requests.slice(requests) }));
      check(`full disk (${refusal}): the setup page says how much room to make, from what is left to download, with Retry`,
        shown === w("engineDiskFull", size(DOWNLOAD_BYTES - received)) && (await textOf(setup, "#component-primary")) === w("panelRetry"), shown);
      check(`full disk (${refusal}): what arrived stays on disk`, data.storage.models_bytes > onDisk + 40e6 && data.storage.models_bytes === data.download.bytes_received,
        JSON.stringify(data.storage));
      onDisk = data.storage.models_bytes;
      // Resume the interrupted file at its own offset, excluding completed files.
      const partialBytes = await setup.evaluate(async () => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("anagram-engine");
        const sizes = [];
        for await (const [name, file] of dir.entries()) {
          if (name.endsWith(".part")) sizes.push((await file.getFile()).size);
        }
        return sizes.length === 1 ? sizes[0] : null;
      });
      await worker.evaluate("self.__diskFull = null");
      const before = server.requests.length;
      await setup.click("#component-primary");
      const resumed = await until(async () => server.requests.slice(before).find((r) => r.file === WEIGHTS && !r.preflight)?.range, 15000);
      const running = await until(async () => (await statusOf(setup)) === w("engineDownloading"), 15000);
      check(`full disk (${refusal}): with room again, Retry carries on from the bytes on disk`, partialBytes > 0 && resumed === `bytes=${partialBytes}-` && running, resumed);
    }
    await engine(setup, "models.delete", { confirm: true });
    check("full disk: no errors in the pages", problems.length === 0, problems.join(" | "));
  } finally {
    await worker?.close();
    await run.close();
    await server.close();
  }
}

}

// ---- once, with the real files: the whole way to Ready, a score and deletion --------------------

if (REAL) await realRun(snapshot);

/** Simulate a quota failure after OPFS accepts bytes, without filling the test machine's disk. */
async function checkFailedPreferenceSave(run, setup) {
  const read = () => setup.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("anagram-engine");
    return (await (await dir.getFileHandle("state.json")).getFile()).text();
  });
  const previous = await read();
  const oldValue = JSON.parse(previous).idle_unload_s;
  const seconds = oldValue === 900 ? 300 : 900;
  const idle = setup.locator("#idleUnload");
  const error = setup.locator("#componentSettings .component-error");
  const worker = await engineWorker(run.profile);
  try {
    const armed = await worker.evaluate(`(() => {
      const proto = FileSystemWritableFileStream.prototype, write = proto.write;
      proto.write = async function () {
        proto.write = write;
        await write.call(this, new Uint8Array([123, 34]));
        throw new DOMException("Simulated full disk", "QuotaExceededError");
      };
      return true;
    })()`);
    if (!armed) throw new Error("Could not simulate a failed preference save");
    await idle.selectOption(String(seconds));
    await error.waitFor({ state: "visible", timeout: 10000 });
    check("real: Settings explains a full disk and restores the saved idle setting",
      (await error.textContent()) === words("en")("engineSettingDiskFull") && await idle.inputValue() === String(oldValue));
    check("real: a partially written settings update preserves the entire previous file", await read() === previous);
    await idle.selectOption(String(seconds));
    const saved = await until(async () => JSON.parse(await read()).idle_unload_s === seconds, 10000);
    check("real: the next settings update reaches disk", saved && await error.isHidden());
  } finally { await worker.close(); }
}

async function realRun({ files, pin }) {
  const w = words("en");
  const bytes = pin.files.reduce((sum, f) => sum + f.size_bytes, 0);
  const server = await modelServer({ files, pin });
  // The scan benchmark reads inside on-page badges on a granted test site.
  // The ordinary model check runs the production package with its usual grants.
  const extension = MEASURE_SCANS ? deviceBuild("hardware", {}) : shipping;
  const run = await launch("en", server, undefined, extension, undefined, [DEVTOOLS_PORT]);
  const problems = [];
  try {
    const began = Date.now();
    const extId = new URL(run.sw.url()).host;
    const setup = await setupAfterInstall(run);
    watch(setup, "onboarding.html", problems);
    await setup.bringToFront();
    let adapter = null;
    if (MEASURE_GPU) {
      adapter = await setup.evaluate(async () => {
        const gpu = await navigator.gpu?.requestAdapter();
        if (!gpu || gpu.info?.isFallbackAdapter || gpu.isFallbackAdapter) return null;
        const { vendor, architecture, description } = gpu.info ?? {};
        return { vendor, architecture, description };
      });
      if (!adapter) throw new Error("This benchmark requires a hardware WebGPU adapter");
    }
    const ready = await until(async () => {
      if (await setup.locator("#engine-pick-inbrowser").isVisible() &&
          await setup.locator("#engine-pick-inbrowser").isEnabled()) await setup.click("#engine-pick-inbrowser");
      const s = await statusOf(setup);
      return s === w("componentReady") || s === w("engineSetupFailed") || s === w("componentNeedsAttention") ? s : null;
    }, 15 * 60_000, 1000);
    console.log(`real: ${ready} after ${((Date.now() - began) / 1000).toFixed(0)} s`);
    check("real: setup downloads, verifies and loads the pinned files", ready === w("componentReady"), `${ready}: ${await textOf(setup, "#componentSettings .component-error")}`);
    // Ask exactly as the toolbar does, without a manual retry or extra wait.
    const immediate = await setup.evaluate(() => chrome.runtime.sendMessage({ action: "getBackendStatus" }));
    check("real: Ready immediately enables the requested detector", immediate?.active === "server" &&
      immediate.model?.id === pin.release && immediate.model.ver.startsWith(pin.revision), JSON.stringify(immediate));
    if (!MEASURE_SCANS) {
      const origins = await setup.evaluate(async () => (await chrome.permissions.getAll()).origins);
      check("real: analysis requires no website grants", origins.length === 0, JSON.stringify(origins));
    }
    const requests = server.requests.filter(r => !r.preflight && r.file).map(r => r.file);
    const config = requests.indexOf("backbone/config.json");
    check("real: the configuration precedes the weights", config >= 0 && config < requests.indexOf(WEIGHTS), requests);
    check("real: the language identifier came from the package, not the network", server.requests.every((r) => HUGGING_FACE.test(r.host) && r.file !== "lid.176.ftz"),
      JSON.stringify(server.requests.map((r) => `${r.host}${r.path}`)));
    const where = await textOf(setup, "#componentSettings .engine-where");

    const status = await engine(setup, "status");
    const stored = status?.data?.storage?.models_bytes;
    check("real: the engine accounts for its installed model files", stored >= bytes && size(stored) === size(bytes), String(stored));
    const runtime = status?.data?.runtime;
    const active = runtime?.active_id ?? runtime?.selected_id;
    const device = runtime?.candidates?.find((c) => c.id === active)?.device;
    if (MEASURE_GPU && device !== "gpu") throw new Error("The detector did not load on hardware WebGPU");
    const deviceLabel = device === "gpu" ? "engineOnGpu" : device === "cpu" ? "engineOnCpu" : null;
    check("real: setup names the device that actually loaded the detector", deviceLabel && where === w(deviceLabel), JSON.stringify({ active, where }));
    const worker = await engineWorker(run.profile);
    try {
      check("real: the actual engine worker can use shared memory",
        await worker.evaluate("self.crossOriginIsolated && typeof SharedArrayBuffer === 'function'"));
    } finally { await worker.close(); }
    check("real: the setup page offers to try a paragraph once ready", await setup.evaluate(() => !document.getElementById("tryParagraph").hidden));
    const sample = await setup.locator("#tryParagraph").getAttribute("href");
    const paste = await extPage(run.context, extId, sample.replace(/^\//, ""), problems);
    const analyze = async () => {
      await paste.click("#analyze");
      return until(() => paste.evaluate(() => !document.getElementById("results").hidden && {
        score: document.getElementById("score").textContent,
        summary: document.getElementById("summary").textContent,
      }), 120_000, 500);
    };
    const verdict = await analyze();
    check("real: the onboarding sample gets a numeric result", /^(?:\.\d\d|1\.0)$/.test(verdict?.score), JSON.stringify(verdict));
    // The fitted scorer rejects the repeated fixture that used to pass this
    // test merely by producing a nonempty summary. Older scorers lack this filter.
    if (immediate?.model?.ver.includes("-fit040")) {
      await paste.click("#clear");
      await paste.fill("#text", `${PARA(1)} ${PARA(2)}`);
      const excluded = await analyze();
      check("real: repetitive text gets an explanation and no score",
        excluded?.score === "" && excluded.summary === w("bandInapplicable"), JSON.stringify(excluded));
    }
    if (MEASURE_SCANS) {
      const { measureScanLatency } = await import("./webengine/scan-latency.mjs");
      const backend = await setup.evaluate(() => chrome.runtime.sendMessage({ action: "getBackendStatus", probe: true }));
      if (!backend?.model) throw new Error("Missing detector identity for the scan benchmark");
      const timings = await measureScanLatency(run.context, extId, status.data.runtime?.active_id, backend.model);
      console.log("scan-latency", JSON.stringify({ ...timings, adapter }));
    }
    await paste.close();
    // A different feature's file shares the extension origin, outside the model directory.
    const sibling = await setup.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const name = crypto.randomUUID();
      const stream = await (await root.getFileHandle(name, { create: true })).createWritable();
      await stream.write("another feature's data");
      await stream.close();
      return name;
    });
    // Delete, from Manage.
    const managing = await extPage(run.context, extId, "options.html", problems);
    await managing.click("#engine-manage");
    await checkFailedPreferenceSave(run, managing);
    await managing.click("#engine-delete");
    check("real: the delete confirmation shows the installed size", (await textOf(managing, "#component-confirm-text")) === w("engineDeleteConfirm", size(bytes)));
    await managing.click("#engine-confirm");
    await managing.waitForFunction(() => document.querySelector("#engine-delete").hidden);
    await managing.close();
    const gone = await until(async () => (await statusOf(setup)) === w("engineNotSetUp"), 60_000);
    const after = await engine(setup, "status");
    check("real: Delete model files empties the engine's storage", gone && after?.data?.storage?.models_bytes < 10000, JSON.stringify(after?.data?.storage));
    const preserved = await setup.evaluate(async name => {
      const root = await navigator.storage.getDirectory();
      return (await (await root.getFileHandle(name)).getFile()).text();
    }, sibling);
    check("real: removing the model keeps other files in the extension origin", preserved === "another feature's data");
    check("real: no errors in the pages", problems.length === 0, problems.join(" | "));
  } finally {
    await run.close();
    await server.close();
  }
}

for (const r of results) if (r.ok) console.log(`PASS  ${r.name}`);
const failedCount = results.filter((r) => !r.ok).length;
console.log(failedCount ? `❌ ${failedCount} IN-BROWSER CHECKS FAILED` : `✅ ${results.length} IN-BROWSER CHECKS GREEN`);
process.exit(failedCount ? 1 : 0);
