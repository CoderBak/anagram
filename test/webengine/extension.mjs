// Run after npm run build with the same local detector as test/inbrowser.mjs --real-only:
//   node test/webengine/extension.mjs [--idle] [--warm]
//
// The default exercises one-page access in the shipped package. --idle waits
// for a real unload. --warm also exercises speculative loading on a site with
// prior access, using the same pregranted package as the scan benchmark.
import { expect } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { analyzeOnce, launchUnpacked, serveHtml, setupAfterInstall } from "../harness.mjs";
import { deviceBuild } from "../test-build.mjs";
import { DEVTOOLS_PORT, engineWorker } from "./harness.mjs";
import { localDetector, modelServer } from "./model-server.mjs";

const { values } = parseArgs({ options: { idle: { type: "boolean" }, warm: { type: "boolean" } } });
const detector = localDetector();
const build = values.warm ? deviceBuild("hardware", {}) : join(import.meta.dirname, "../../output/chrome-mv3");
const profile = mkdtempSync(join(tmpdir(), "anagram-lifecycle-"));
const server = await modelServer(detector);
const site = await serveHtml({
  "/story": '<!doctype html><html lang="en"><title>Timetable</title><main></main>',
  "/short": '<!doctype html><html lang="en"><title>Notice</title><p>Train delayed.</p>',
});
const problems = [];
let run;
try {
  run = await launchUnpacked(profile, build, { args: [...server.args, DEVTOOLS_PORT], env: { ...process.env, HOME: profile } });
  const { context, extId } = run;
  context.on("weberror", failure => problems.push(failure.error().message));
  const setup = await setupAfterInstall(run);
  const request = (op, payload = {}) => setup.evaluate(([op, payload]) =>
    chrome.runtime.sendMessage({ action: "anagram.nativeRequest", op, payload }), [op, payload]);
  const state = async () => (await request("status"))?.data?.state;
  await expect.poll(async () => {
    const choice = setup.locator("#engine-pick-inbrowser");
    if (await choice.isVisible() && await choice.isEnabled()) await choice.click();
    return setup.locator("#tryParagraph").isVisible();
  }, { timeout: 15 * 60_000, intervals: [1000], message: "Install and verify the detector" }).toBe(true);
  const backend = () => setup.evaluate(() => chrome.runtime.sendMessage({ action: "getBackendStatus", probe: true }));
  const ready = await backend();
  expect(ready.active).toBe("server");
  expect(ready.model.id).toBe(detector.pin.release);
  expect(ready.model.ver.startsWith(detector.pin.revision)).toBe(true);
  const runtime = (await request("status")).data.runtime.active_id;
  console.log(context.browser().version(), ready.model.id, runtime);
  const page = await context.newPage();
  await page.goto(site.url("/story"));
  const texts = await page.evaluate(html => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    return [...doc.querySelectorAll("article p")].map(p => p.textContent);
  }, readFileSync(new URL("../fixtures/amp-article.html", import.meta.url), "utf8"));
  const append = text => page.evaluate(value => {
    const article = document.createElement("article");
    article.appendChild(document.createElement("p")).textContent = value;
    document.querySelector("main").append(article);
  }, text);
  await append(texts[0]);
  if (!values.warm) await analyzeOnce(page, setup, extId);
  const tab = await setup.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)?.id, page.url());
  expect(tab).toBeDefined();
  const settled = async count => {
    let failures = 0, flagged;
    await expect.poll(async () => {
      const s = await setup.evaluate(id => chrome.tabs.sendMessage(id, { action: "getTabState" }, { frameId: 0 })
        .catch(() => null), tab);
      if (s?.unavailable) failures++;
      flagged = s?.flagged;
      return s?.scored;
    }, { timeout: 300_000, intervals: [200], message: "A verdict for each visible article" }).toBe(count);
    expect(failures).toBe(0);
    // The default hides unflagged labels while keeping all verdicts in the report.
    await expect(page.locator('article [data-anagram="host"]')).toHaveCount(flagged);
  };
  await settled(1);
  console.log("PASS  First article scored");

  const unload = async () => {
    const current = await engineWorker(profile);
    try {
      await expect.poll(current.ended, { timeout: 120_000, intervals: [1000], message: "Worker exited after idle" }).toBe(true);
    } finally { await current.close(); }
    expect(await state()).toBe("idle");
  };
  if (values.idle || values.warm) {
    expect((await request("engine.settings", { idle_unload_s: 60 })).ok).toBe(true);
    await unload();
    console.log("PASS  Real idle unload");
  }
  const session = await context.newCDPSession(page);
  await session.send("Page.setWebLifecycleState", { state: "frozen" });
  await session.send("ServiceWorker.enable");
  await session.send("ServiceWorker.stopAllWorkers");
  await session.send("Page.setWebLifecycleState", { state: "active" });
  await session.detach();
  await page.bringToFront();
  await settled(1);
  const start = performance.now();
  await append(texts[1]);
  await settled(2);
  console.log(`PASS  Restored the first score and read new text in ${Math.round(performance.now() - start)} ms`);
  expect((await backend()).model).toMatchObject({ id: ready.model.id, ver: ready.model.ver });
  expect((await request("status")).data.runtime.active_id).toBe(runtime);
  if (values.idle || values.warm) {
    const replacement = await engineWorker(profile);
    try { expect(await replacement.evaluate("globalThis.name")).toBe("anagram-engine"); }
    finally { await replacement.close(); }
  }

  if (values.warm) {
    await unload();
    const other = await context.newPage();
    await page.bringToFront();
    await other.goto(site.url("/short"));
    await other.bringToFront();
    expect(await state()).toBe("idle");
    await other.goto(site.url("/short?foreground"));
    await expect.poll(state, { timeout: 300_000 }).toBe("ready");
    await unload();
    console.log("PASS  Warm only on foreground navigation and release an unused model");
  } else {
    expect(await setup.evaluate(async () => (await chrome.permissions.getAll()).origins)).toEqual([]);
    console.log("PASS  No persistent website access");
  }
  expect(problems).toEqual([]);
} finally {
  await run?.context.close();
  await Promise.all([site.close(), server.close()]);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
