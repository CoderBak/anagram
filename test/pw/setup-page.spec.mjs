// The setup page and Settings as one compact list each, and the popup's two small entries.
//
//   npx playwright test setup-page
//
// What is judged here is the shape the user asked for, not the engine (test/inbrowser.mjs
// drives that): permissions come first on the setup page; no card quotes a speed or a memory
// figure; "Keep this browser open" shows only while the in-browser download runs, on the setup
// page, in Settings and in the popup; the setup page opens one step at a time; Settings is panels
// in order beside its section index with nothing folded; the popup carries the PDF reader and Analyze text. The engine's states are scripted into each
// page (test/webengine/scripted-engine.mjs) on the device builds (test/pw/devices.mjs).
import { join } from "node:path";
import { readFileSync } from "node:fs";
import release from "../../anagramd/detector-release.json" with {type: "json"};
import { test, expect } from "./fixtures.mjs";
import { EXTENSION_VERSION } from "../fake-native.mjs";
import { scriptDevice, scriptEngine } from "../webengine/scripted-engine.mjs";
import { DEVICES } from "./devices.mjs";
import { DOWNLOAD_BYTES, NO_MODEL_HOSTS } from "../webengine/model-server.mjs";

const progressAt45Percent = `${Math.round(DOWNLOAD_BYTES * 0.45 / 1e6)} MB of ${(DOWNLOAD_BYTES / 1e9).toFixed(1)} GB`;
const device = (name) => join(import.meta.dirname, "..", "..", "output-test", "devices", `${name}-chrome`);
const painted = (page) => page.waitForFunction(() => {
  const status = document.querySelector("#componentSettings .component-status")?.textContent;
  return (status && status !== "Starting…") || !!document.querySelector(".engine-choice-card:not([hidden])");
}, null, { timeout: 15000 });

async function openScripted(extension, path, state, options = {}, viewport = { width: 1000, height: 900 }) {
  const page = await extension.context.newPage();
  await page.setViewportSize(viewport);
  await scriptEngine(page, state, options);
  await page.goto(extension.url(path));
  return page;
}

test.describe("the setup page", () => {
  test("setup and settings link to the source of the running version", async ({ extension }) => {
    for (const path of ["onboarding.html", "options.html"]) {
      const page = await openScripted(extension, path, "needed");
      await expect(page.locator("#sourceCode")).toHaveAttribute("href", `https://github.com/CoderBak/anagram-plugin/tree/v${EXTENSION_VERSION}`);
      await page.close();
    }
  });

  test("setup and settings still loading during extension reload skip stale settings subscriptions", async ({ page, extension }) => {
    // Reproduce the old tab losing its APIs before the module executes, without
    // relying on a race between Chrome opening the tab and reloading the worker.
    await page.addInitScript(() => {
      for (const api of [globalThis.chrome, globalThis.browser]) {
        if (!api) continue;
        Reflect.deleteProperty(api, "runtime");
        Reflect.deleteProperty(api, "storage");
      }
    });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    for (const path of ["onboarding.html", "options.html"]) {
      await page.goto(extension.url(path));
      expect(await page.evaluate(() => !!chrome.runtime?.id)).toBe(false);
      expect(errors, path).toEqual([]);
    }
  });

  test("a new reader can discover statistics before setup and choose whether to save", async ({ extension }) => {
    const setup = await openScripted(extension, "onboarding.html", "needed", {}, { width: 320, height: 640 });
    const link = setup.getByRole("link", { name: "Reading statistics" });
    await expect(link).toBeInViewport();
    await expect(link).toHaveAccessibleDescription("Save daily totals on this device.");
    await link.focus();
    await setup.keyboard.press("Enter");
    await expect(setup).toHaveURL(extension.url("stats.html"));
    await expect(setup.getByRole("heading", { name: "Reading history is off" })).toBeVisible();
    await expect(setup.getByRole("button", { name: "Start saving" })).toBeVisible();
    await setup.goBack();
    await expect(link).toBeInViewport();
  });

  test("a pending extension update is visible above setup and settings with the in-browser engine", async ({ extension, storage }) => {
    const setup = await openScripted(extension, "onboarding.html", "ready_gpu");
    await expect(setup.locator("#engineCard")).toHaveClass(/done/);
    const notice = setup.locator("#extensionUpdate");
    await expect(notice).toBeHidden();
    await storage.set({ extensionUpdatePending: "9.0.0" });
    await expect(notice).toContainText("9.0.0");
    await expect(notice.getByRole("button", { name: "Apply extension update" })).toBeVisible();
    const settings = await openScripted(extension, "options.html", "ready_gpu");
    await expect(settings.locator("#extensionUpdate")).toContainText("9.0.0");
    await storage.set({ extensionUpdatePending: null });
    await expect(settings.locator("#extensionUpdate")).toBeHidden();
    await expect(notice).toBeHidden();
  });
  test.use({ build: device("linux-cpu"), launch: { args: [NO_MODEL_HOSTS], initialDisplayMode: null } });

  test("reading preferences open during setup and follow edits in either tab", async ({ extension, storage }) => {
    await storage.set({ flagFrom: "heavy", showHighlights: false, underlineScope: "all" });
    const setup = await openScripted(extension, "onboarding.html", "needed");
    const settings = await openScripted(extension, "options.html", "needed");
    await setup.locator("#verdictCard summary").click();
    const flag = setup.getByLabel("Flag", { exact: true });
    await expect(flag).toBeVisible();
    await expect(flag).toHaveValue("ai");
    await expect(setup.getByLabel("Score labels")).toHaveValue("flagged");
    await expect(settings.getByLabel("Score labels")).toHaveValue("flagged");
    await expect(setup.getByLabel("Underlines")).toHaveValue("off");
    await flag.selectOption("light");
    await expect.poll(() => storage.get(["flagFrom", "detectorFlagFrom"])).toEqual({flagFrom: "heavy", detectorFlagFrom: "light"});
    await expect(settings.getByLabel("Flag", { exact: true })).toHaveValue("light");
    await settings.getByLabel("Score labels").selectOption("all");
    await expect(setup.getByLabel("Score labels")).toHaveValue("all");
    await setup.getByLabel("Underlines").selectOption("flagged");
    await expect(settings.getByLabel("Underlines")).toHaveValue("flagged");
    await settings.getByLabel("Underlines").selectOption("off");
    await setup.reload();
    await expect(setup.getByLabel("Score labels")).toHaveValue("all");
    await expect(setup.getByLabel("Underlines")).toHaveValue("off");
    await expect(flag).toHaveValue("light");
    await expect(setup.getByRole("link", { name: "Open Settings" })).toHaveAttribute("href", "/options.html");
  });

  test("the download action shares the status row and the reading controls reflow", async ({ extension }) => {
    const setup = await openScripted(extension, "onboarding.html", "needed");
    const button = setup.locator("#component-primary");
    await expect(button).toBeVisible();
    await setup.locator("#verdictCard summary").click();
    for (const width of [960, 640, 390, 320]) {
      await setup.setViewportSize({ width, height: 900 });
      const status = await setup.locator(".component-status").boundingBox();
      const download = await button.boundingBox();
      expect(download.y).toBeLessThan(status.y + status.height);
      expect(download.x).toBeGreaterThan(status.x + status.width);
      const selects = await setup.locator("#readingPreferences select").evaluateAll(elements =>
        elements.map(el => el.getBoundingClientRect().toJSON()));
      for (const rect of selects) {
        expect(rect.height).toBe(download.height);
        expect(rect.right).toBeLessThanOrEqual(width);
      }
      expect(await setup.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  });

  test("the detector link follows the selected revision before installation", async ({ extension }) => {
    const page = await openScripted(extension, "options.html", "ready_cpu");
    const current = page.locator("#detectorPicker .detector-name");
    const pin = await import("../../anagramd/detector-release.json", { with: { type: "json" } });
    const {release, revision, repository} = pin.default;
    const base = "https://huggingface.co/" + repository + "/tree/";
    await expect(current).toHaveAttribute("href", base + revision);
    const next = {release: "2026-12-01-400m", revision: "a".repeat(40)};
    await page.evaluate(({next, release, revision}) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message, ...args) => message.action !== "detectorCatalog" ? send(message, ...args)
        : Promise.resolve(message.ref ? {ok: false} : {ok: true, value: [next, {release, revision}]});
    }, {next, release, revision});
    await page.locator("#detectorPicker .check-models").click();
    await expect(current).toHaveAttribute("href", base + next.revision);
    await page.selectOption("#detector-release", release + "@" + revision);
    await expect(current).toHaveAttribute("href", base + revision);
  });

  test("Settings shows only the setup picker until an engine is chosen", async ({ extension }) => {
    const page = await openScripted(extension, "options.html", "needed", { engine: null });
    await painted(page);
    await expect(page.locator("#setup-model")).toBeVisible();
    await expect(page.locator("#detectorPicker")).toBeHidden();
    await expect(page.getByRole("link", { name: "Getting started" })).toHaveAttribute("href", "/onboarding.html");
    await page.locator("#siteRulesToggle").click();
    const address = page.locator("#addHost");
    await address.fill("not a website");
    await address.press("Enter");
    await expect(address).toBeFocused();
    await expect(address).toHaveValue("not a website");
    await expect(address).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("#addError")).toBeVisible();
    await expect(page.locator("#sites tr")).toHaveCount(0);
    await address.fill("https://www.example.org/path with spaces");
    await expect(address).not.toHaveAttribute("aria-invalid", "true");
    await address.press("Enter");
    await expect(page.locator("#sites")).toContainText("example.org");
    await expect(page.getByRole("button", {name:"Remove rule for example.org"})).toBeVisible();
    await expect(page.locator("#ruleHint")).toBeVisible();
    // A save can complete while another address is already being entered.
    await address.fill("first.example");
    await address.evaluate(el => {
      el.form.requestSubmit();
      el.value = "second.example";
      el.dispatchEvent(new Event("input", {bubbles:true}));
    });
    await expect(page.locator("#sites")).toContainText("first.example");
    await expect(address).toHaveValue("second.example");
  });

  test("two changes to site rules can finish together without undoing either removal", async ({ extension, storage }) => {
    await storage.set({siteOverrides: {"example.com": "off", "example.org": "off"}});
    const page = await openScripted(extension, "options.html", "ready_cpu");
    await page.locator("#siteRulesToggle").click();
    const buttons = page.locator("#sites button");
    await expect(buttons).toHaveCount(2);
    // Both changes are requested before storage can reply to the first read.
    await buttons.evaluateAll(elements => elements.forEach(button => button.click()));
    await expect(buttons).toHaveCount(0);
    expect((await storage.get("siteOverrides")).siteOverrides).toEqual({});
  });

  test("Settings follows setup in another tab without reloading or starting a second download", async ({ extension, storage }) => {
    await storage.set({ engine: null });
    const page = await openScripted(extension, "options.html", "ready_cpu", { engine: null });
    await expect(page.locator("#engine-pick-inbrowser")).toBeVisible();
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message, ...args) => message.action === "getEngine"
        ? Promise.resolve({engine: "inbrowser"}) : send(message, ...args);
    });
    await storage.set({ engine: "inbrowser" });
    await expect(page.locator("#componentSettings .component-status")).toBeVisible();
    await expect(page.locator("#engine-pick-inbrowser")).toBeHidden();
    await expect(page.locator("#detectorPicker")).toBeVisible();
    expect(await page.evaluate(() => window.__engineOps)).not.toContain("models.download");
  });

  test("failed changes restore saved preferences and report the problem on the page", async ({ extension, storage }) => {
    await storage.set({ displayMode: "all", enabled: true });
    const page = await openScripted(extension, "options.html", "ready_cpu");
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
    await page.selectOption("#statsPresets", "daily");
    await page.locator("#statsKeep summary").click();
    const totals = page.locator("#statsTotals");
    const before = await totals.inputValue();
    const next = await totals.evaluate(el => Array.from(el.options).find(option => option.value !== el.value).value);
    await page.evaluate(() => {
      const set = chrome.storage.local.set.bind(chrome.storage.local);
      chrome.storage.local.set = (entries, ...args) => {
        if (["displayMode", "enabled", "statsConfig", "siteOverrides"].some(key => key in entries)) {
          return Promise.reject(new Error("storage quota"));
        }
        return set(entries, ...args);
      };
      window.restoreWrites = () => { chrome.storage.local.set = set; };
    });
    await totals.selectOption(next);
    await expect(page.locator("#statsStatus")).toContainText("could not be saved");
    await expect(totals).toHaveValue(before);
    await page.selectOption("#displayMode", "flagged");
    await expect(page.locator("#readingPreferences [role=alert]")).toContainText("could not be saved");
    await expect(page.locator("#displayMode")).toHaveValue("all");
    await page.locator("label[for=enabled]").click();
    await expect(page.locator("#enabled")).toBeChecked();
    await expect(page.locator("#siteRows .row-error:visible")).toContainText("could not be saved");
    await page.locator("#siteRulesToggle").click();
    const address = page.locator("#addHost");
    await address.fill("example.org");
    await address.press("Enter");
    await expect(page.locator("#addError")).toContainText("could not be saved");
    await expect(address).toHaveValue("example.org");
    await page.evaluate(() => window.restoreWrites());
    await address.press("Enter");
    await expect(page.locator("#sites")).toContainText("example.org");
    await page.selectOption("#displayMode", "flagged");
    await expect(page.locator("#readingPreferences [role=alert]")).toHaveCount(0);
    await expect.poll(() => storage.get(["displayMode"])).toEqual({displayMode: "flagged"});
    expect(errors).toEqual([]);
  });

  test("teaches toolbar pinning in two short steps, which the toolbar menu's link opens", async ({ extension }) => {
    const page = await openScripted(extension, "onboarding.html", "needed", { engine: null });
    await expect(page.locator("#toolbarGuide li")).toHaveCount(2);
    await expect(page.locator("#toolbarGuide")).toContainText("pin beside Anagram");
    // The toolbar menu's "How to keep Anagram in the toolbar" opens this step; Settings has no
    // copy of it.
    await page.goto(extension.url("onboarding.html") + "#pinCard");
    await expect(page.locator("#toolbarGuide li").first()).toBeVisible();
    await expect(page.locator("#pinCard")).toBeInViewport();
    await page.goto(extension.url("options.html"));
    await expect(page.locator("#toolbarGuide")).toHaveCount(0);
  });

  test("numbers its steps — the engine, where it reads, the toolbar — and ticks each off once done", async ({ extension }) => {
    const page = await openScripted(extension, "onboarding.html", "needed", { engine: null });
    await painted(page);
    const order = await page.evaluate(() => {
      const at = (id) => document.getElementById(id);
      return {
        // The order on the screen, not only in the markup.
        tops: ["engineCard", "whereCard", "pinCard", "verdictCard"].map((id) => Math.round(at(id).getBoundingClientRect().top)),
        numbers: [...document.querySelectorAll(".step .num")].map((n) => n.textContent.trim()),
        inWhere: ["site-access", "autoOpenPdfs"].map((id) => at("whereCard").contains(at(id))),
        openOptions: document.querySelectorAll("details.setup-options[open]").length,
      };
    });
    expect(order.tops).toEqual([...order.tops].sort((a, b) => a - b));
    await expect(page.locator("#tryParagraph")).toBeHidden();
    await expect(page.locator("#whereTitle")).toContainText("optional");
    expect(order.numbers).toEqual(["1", "2", "3"]);
    expect(order.inWhere, "automatic website and PDF reading share the second step").toEqual([true, true]);
    expect(order.openOptions, "optional settings start collapsed").toBe(0);
    // The test build may read every site. Chrome decides if a newly loaded extension
    // is pinned, and both checks complete independently of the engine choice.
    const pinned = await page.evaluate(async () => (await chrome.action.getUserSettings()).isOnToolbar);
    await expect.poll(() => page.locator(".step").evaluateAll(steps =>
      steps.map(step => step.classList.contains("done")),
    )).toEqual([false, true, pinned]);
    // One step open at a time, the first not done; a header opens or closes its own, which stays so.
    const open = () => page.evaluate(() => [...document.querySelectorAll(".step")].map((s) => s.classList.contains("open")));
    expect(await open()).toEqual([true, false, false]);
    await expect(page.locator("#engineCard .step-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("#autoOpenPdfs")).toBeHidden();
    await page.click("#whereCard .step-toggle");
    await expect(page.locator("#autoOpenPdfs")).toBeVisible();
    await expect(page.locator("#whereBody .local-file-link")).toHaveAttribute("href", "/options.html#pdfs");
    await expect(page.locator("#whereCard .step-toggle")).toHaveAttribute("aria-expanded", "true");
    await page.click("#engineCard header h2");
    expect(await open()).toEqual([false, true, false]);
    await page.waitForTimeout(2500);
    expect(await open(), "the page's own checks change nothing chosen").toEqual([false, true, false]);
  });

  test("the installer can be read before granting Native Messaging or choosing an engine", async ({ extension }) => {
    const page = await openScripted(extension, "onboarding.html", "needed", { engine: null });
    const granted = () => page.evaluate(() => chrome.permissions.contains({ permissions: ["nativeMessaging"] }));
    expect(await granted()).toBe(false);
    const link = page.getByRole("link", { name: "Read installer source" });
    await expect(link).toHaveAttribute("href", extension.url("installer-source/install.sh.html"));
    const [source] = await Promise.all([extension.context.waitForEvent("page"), link.click()]);
    for (const ext of ["sh", "ps1"]) {
      if (ext === "ps1") await source.goto(extension.url("installer-source/install.ps1.html"));
      const expected = readFileSync(join(import.meta.dirname, "..", "..", `install.${ext}`), "utf8").replaceAll("\r\n", "\n");
      expect(await source.locator("pre").textContent()).toBe(expected);
      await expect(source.locator("script")).toHaveCount(0);
    }
    await source.close();
    expect(await granted()).toBe(false);
    await expect(page.locator("#engine-pick-inbrowser")).toBeVisible();
  });

  test("the CPU choice explains the local option without quoting a hardware benchmark", async ({ extension }) => {
    const page = await openScripted(extension, "onboarding.html", "needed", { engine: null });
    await painted(page);
    await page.locator("#engine-pick-inbrowser").waitFor();
    const text = await page.locator("#engineCard").innerText();
    expect(text).toContain("Run on your CPU with a one-time Terminal install.");
    expect(text).not.toMatch(/\d+\s*ms\b|M4/i);
    expect(await page.locator(".engine-cost").count()).toBe(0);
    expect(await page.locator(".engine-choice .engine-note:visible").count(), "the M4 note is gone").toBe(0);
  });

  for (const [state, shown] of [["needed", false], ["downloading", true], ["retrying", true], ["paused", false], ["network", false], ["loading", false], ["ready_gpu", false]]) {
    test(`Keep this browser open is ${shown ? "shown" : "not shown"} while the download is ${state}`, async ({ extension }) => {
      const page = await openScripted(extension, "onboarding.html", state, state === "needed" ? {} : {});
      await painted(page);
      await expect(page.locator(".engine-keepopen")).toHaveCount(1);
      expect(await page.locator(".engine-keepopen").isVisible()).toBe(shown);
      if (shown) await expect(page.locator(".engine-keepopen")).toHaveText("You can close this tab. Keep the browser open until the download finishes.");
    });
  }

  test("a recovered status check clears its warning without hiding failed actions", async ({ extension }) => {
    const page = await openScripted(extension, "options.html", "loading");
    const panel = page.locator("#componentSettings");
    const error = panel.locator(".component-error");
    const details = panel.locator(".component-details");
    await expect(panel.locator(".component-status")).toHaveText("Starting the model…");
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      window.__engineState = "ready_gpu";
      let disconnect = true;
      chrome.runtime.sendMessage = (message, ...args) => {
        if (disconnect && message?.action === "anagram.nativeRequest" && message.op === "status") {
          disconnect = false;
          return Promise.resolve({v: 1, id: "scripted", ok: false, status: 503, error: {code:"unavailable", message:"Interrupted status read"}});
        }
        if (message?.action === "anagram.nativeRequest" && message.op === "engine.settings") {
          return Promise.resolve({v: 1, id: "scripted", ok: false, status: 507, error: {code:"settings_storage_full", message:"No space"}});
        }
        return send(message, ...args);
      };
    });
    await expect(error).toBeVisible();
    await expect(details).toHaveText("Interrupted status read");
    await expect(panel.locator(".component-status")).toHaveText("Ready (GPU)", {timeout: 7000});
    await expect(error).toBeHidden();
    await expect(details).toBeHidden();
    await page.locator("#engine-manage").click();
    await page.locator("#idleUnload").selectOption("60");
    await expect(error).toHaveText("Free up disk space and choose the idle setting again.");
    await expect(page.locator("#idleUnload")).toHaveValue("300");
  });

  test("a slow start explains that the model is saved and clears the note when ready", async ({ extension }) => {
    const page = await openScripted(extension, "onboarding.html", "loading", {}, {width: 320, height: 660});
    const panel = page.locator("#componentSettings");
    const note = panel.getByText(/model is saved/i);
    await expect(panel.locator(".component-status")).toHaveText("Starting the model…");
    await expect(note).toBeHidden();
    await page.evaluate(() => {
      const now = performance.now.bind(performance);
      performance.now = () => now() + 30_000;
    });
    await expect(note).toBeVisible();
    await expect(panel.locator(".engine-keepopen")).toBeHidden();
    await page.evaluate(() => { window.__engineState = "ready_gpu"; });
    await expect(page.locator("#tryParagraph")).toBeVisible();
    await expect(note).toBeHidden();
    expect(await page.evaluate(() => window.__engineOps)).not.toContain("models.download");
  });

  test("verification names the work being done and omits transfer estimates", async ({ extension }) => {
    const page = await openScripted(extension, "onboarding.html", "verifying");
    await expect(page.getByRole("progressbar")).toHaveAccessibleName("Verifying model files…");
    await expect(page.locator(".component-status")).toHaveText("Verifying model files…");
    await expect(page.locator("#engine-progress")).toHaveText(progressAt45Percent);
  });

  test("Resume counts a partial file toward the model's space requirement", async ({ extension }) => {
    const page = await openScripted(extension, "onboarding.html", "paused_partial", { estimate: { quota: 1.8e9, usage: 9e8 } });
    await page.getByRole("button", { name: "Resume download" }).click();
    await expect.poll(() => page.evaluate(() => window.__engineOps.includes("models.download"))).toBe(true);
  });

  test("the download reads as a bar with its percentage, one line of figures and Pause and Cancel beside it", async ({ extension }) => {
    const page = await openScripted(extension, "onboarding.html", "downloading");
    await painted(page);
    const bar = page.getByRole("progressbar");
    await expect(bar).toHaveAttribute("aria-valuenow", "45");
    const seen = await page.evaluate(() => {
      const bar = document.querySelector("#componentSettings .pbar");
      const row = bar.parentElement;
      const box = bar.getBoundingClientRect();
      const fill = bar.firstElementChild;
      return {
        height: Math.round(box.height),
        radius: getComputedStyle(bar).borderTopLeftRadius,
        striped: getComputedStyle(fill).animationName,
        percent: row.querySelector(".engine-percent")?.textContent,
        buttons: [...row.querySelectorAll("button")].map((b) => b.textContent),
        sameRow: [...row.querySelectorAll("button, .engine-percent")].every((el) => Math.abs(el.getBoundingClientRect().top - box.top) < 30),
        line: document.getElementById("engine-progress")?.textContent,
        source: !!document.querySelector("#engine-progress #engine-source"),
      };
    });
    expect(seen.height).toBeGreaterThanOrEqual(10);
    expect(seen.height).toBeLessThanOrEqual(12);
    expect(parseFloat(seen.radius)).toBeGreaterThanOrEqual(5);
    expect(seen.striped, "the stripe moves while it downloads").toBe("pbar-move");
    expect(seen.percent).toBe("45%");
    expect(seen.buttons).toEqual(["Pause download", "Cancel download"]);
    expect(seen.sameRow).toBe(true);
    expect(seen.line, "bytes of total, and nothing else without a speed yet").toContain(progressAt45Percent);
    expect(seen.source, "a place after the line for the source of the files").toBe(true);
  });

  test("the stripe stands still when paused and under reduced motion", async ({ extension }) => {
    const paused = await openScripted(extension, "onboarding.html", "paused");
    await painted(paused);
    expect(await paused.evaluate(() => getComputedStyle(document.querySelector("#componentSettings .pbar > i")).animationName)).toBe("none");
    const still = await extension.context.newPage();
    await still.emulateMedia({ reducedMotion: "reduce" });
    await scriptEngine(still, "downloading");
    await still.goto(extension.url("onboarding.html"));
    await painted(still);
    expect(await still.evaluate(() => getComputedStyle(document.querySelector("#componentSettings .pbar > i")).animationName)).toBe("none");
  });
});

test.describe("Settings during an engine status check", () => {
  // The real first-run tab also opens. Use a device that waits for a choice
  // so it cannot replace the scripted native engine with an automatic pick.
  test.use({ build: device("linux-cpu"), launch: { args: [NO_MODEL_HOSTS] } });

  for (const [engine, label] of [["inbrowser", "In-browser engine"], ["native", "Local engine"]]) {
    test(`keeps the idle setting selected while polling the ${label.toLowerCase()}`, async ({ extension }) => {
      const page = await openScripted(extension, "options.html", "ready_gpu", { engine });
      await expect(page.locator("#engineLabel")).toHaveText(label);
      await page.locator("#engine-manage").click();
      const idle = page.locator("#idleUnload");
      await expect(idle).toBeVisible();
      await expect(idle).toBeEnabled();
      await page.evaluate(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        let hold = true;
        chrome.runtime.sendMessage = (message, ...args) => {
          if (message.action === "anagram.nativeRequest") {
            if (message.op === "engine.settings") window.submittedIdle = message.payload.idle_unload_s;
            if (message.op === "status" && hold) {
              hold = false;
              return new Promise(resolve => { window.releaseStatus = () => resolve(send(message, ...args)); });
            }
          }
          return send(message, ...args);
        };
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForFunction(() => typeof window.releaseStatus === "function");
      await expect(page.locator("#engineLabel")).toHaveText(label);
      await idle.selectOption("900");
      await page.evaluate(() => window.releaseStatus());
      await expect.poll(() => page.evaluate(() => window.submittedIdle)).toBe(900);
    });
  }
});

test.describe("Settings", () => {
  test.use({ build: device("apple-silicon"), launch: { args: [NO_MODEL_HOSTS] } });

  test("lays settings in a focused column without redundant navigation, with the three reading choices on one line", async ({ extension }) => {
    const page = await openScripted(extension, "options.html", "ready_gpu");
    await painted(page);
    const seen = await page.evaluate(() => {
      const top = (el) => Math.round(el.getBoundingClientRect().top);
      const panels = [...document.querySelectorAll(".settings .panel")];
      return {
        titles: panels.map((p) => p.querySelector("h2").textContent),
        tops: panels.map(top),
        folds: [...document.querySelectorAll("details")].map(el => el.id),
        marks: ["flagFrom", "displayMode", "underline"].map((id) => top(document.getElementById(id))),
        ids: ["analysisScope", "debug", "openReader", "toolbarGuide", "statsPreset", "statsCustomize", "sectionJump", "settingsSections"].filter((id) => document.getElementById(id)),
        text: document.body.innerText,
      };
    });
    expect(seen.titles).toEqual(["Websites", "PDFs", "Paragraph marks", "Reading history", "Saved scores", "In-browser engine"]);
    expect(seen.folds).toEqual(["statsKeep"]);
    expect(seen.tops[0]).toBe(seen.tops[1]);
    expect(seen.tops.slice(2).every((top, i) => top > seen.tops[i + 1])).toBe(true);
    await page.locator("#siteRulesToggle").click();
    const websitesBox = await page.locator("#websites").boundingBox();
    const pdfBox = await page.locator("#pdfs").boundingBox();
    expect(pdfBox.y).toBeGreaterThanOrEqual(websitesBox.y + websitesBox.height - 1);
    await page.locator("#siteRulesToggle").click();
    expect(new Set(seen.marks).size, "Flag, Chips and Underlines side by side").toBe(1);
    expect(seen.ids, "Scope, Debug logging, the PDF reader, the toolbar guide, field-by-field statistics and redundant nav are gone").toEqual([]);
    expect(seen.text).not.toMatch(/Shortcuts|Alt\s*\+\s*Shift|Scope|Include passage|Include page title|Debug logging|Analyze text|In detail/);
    await expect(page.locator(".component-status")).toHaveText("Ready (GPU)");
    await expect(page.getByRole("combobox", { name: "What to record" })).toBeEnabled();
    for (const width of [960, 800, 620, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const selectors of [
        ["#engineLabel", ".component-status", "#engine-manage"],
        ["#statsLabel", "#statsPresets"],
        ["#cacheLabel", "#cacheMode"],
      ]) {
        const boxes = await Promise.all(selectors.map((selector) => page.locator(selector).boundingBox()));
        expect(Math.max(...boxes.map((r) => r.y)), `${width}px: ${selectors.join(", ")} share a row`)
          .toBeLessThan(Math.min(...boxes.map((r) => r.y + r.height)));
      }
      for (const id of ["flagFrom", "displayMode", "underline"]) {
        const [label, menu] = await Promise.all([
          page.locator(`label[for="${id}"]`).boundingBox(),
          page.locator(`#${id}`).boundingBox(),
        ]);
        const gap = Math.max(menu.x - label.x - label.width, menu.y - label.y - label.height);
        expect(gap, `${width}px: ${id} label has room before its menu`).toBeGreaterThanOrEqual(7);
      }
      const headingLines = await page.locator("#statsLabel").evaluate(
        (el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)),
      );
      expect(headingLines, `${width}px: Reading history fits beside its menu`).toBe(1);
      const [history, scores, marks, pdf] = await Promise.all(
        ["#statsPresets", "#cacheMode", "#underline", "#autoOpenPdfs"].map((selector) => page.locator(selector).boundingBox()),
      );
      for (const field of [scores, marks, pdf]) {
        expect(Math.abs(field.x + field.width - history.x - history.width), `${width}px: control right edges align`).toBeLessThan(1);
      }
      expect(Math.abs(history.x - scores.x), `${width}px: data menus share a left edge`).toBeLessThan(1);
      if (width > 320) expect(Math.abs(marks.x - history.x), `${width}px: paragraph and data menus align`).toBeLessThan(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 600, height: 900 });
    const narrow = await page.evaluate(() => [...document.querySelectorAll(".settings .panel")].map((p) => Math.round(p.getBoundingClientRect().left)));
    expect(new Set(narrow).size).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.selectOption("#statsPresets", "daily");
    await expect(page.locator("#openStats")).toBeVisible();
    await page.locator("#statsKeep summary").click();
    const [preset, totals, cache] = await Promise.all(
      ["#statsPresets", "#statsTotals", "#cacheMode"].map((selector) => page.locator(selector).boundingBox()),
    );
    expect(Math.abs(preset.x - cache.x)).toBeLessThan(1);
    expect(Math.abs(totals.x - preset.x)).toBeLessThan(1);
  });

  test("Manage reveals the engine switch, model removal and idle unload; Keep open only while downloading", async ({ extension }) => {
    const ready = await openScripted(extension, "options.html", "ready_gpu");
    await painted(ready);
    // The switch comes once the page has read the device (a GPU-less runner's adapter request
    // takes a while): the line is measured when all three are drawn.
    await expect(ready.locator("#engine-delete")).toBeHidden();
    const manage = ready.locator("#engine-manage");
    await manage.press("Enter");
    await expect(manage).toHaveAttribute("aria-expanded", "true");
    for (const id of ["engine-switch", "engine-delete", "idleUnload"]) await expect(ready.locator(`#${id}`)).toBeVisible();
    const line = await ready.evaluate(() => {
      const ids = ["engine-switch", "engine-delete", "idleUnload"];
      const centre = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return Math.round(r.top + r.height / 2); };
      const box = document.querySelector("#componentSettings .component-inline");
      return { visible: ids.map((id) => document.getElementById(id).getClientRects().length > 0), together: ids.every((id) => box.contains(document.getElementById(id))), buttons: Math.abs(centre(ids[0]) - centre(ids[1])) };
    });
    expect(line.visible).toEqual([true, true, true]);
    expect(line.together, "all three are in the one line of controls").toBe(true);
    expect(line.buttons, "the two buttons share a line").toBeLessThan(12);
    expect(await ready.locator(".engine-keepopen").isVisible()).toBe(false);
    const downloading = await openScripted(extension, "options.html", "downloading");
    await painted(downloading);
    await expect(downloading.locator(".engine-keepopen")).toBeVisible();
  });
});

test.describe("first download with several detector releases", () => {
  test.use({ build: device("linux-cpu"), launch: { args: [NO_MODEL_HOSTS] } });

  test("a delayed release list cannot undo a setup choice in another tab", async ({ extension }) => {
    // The other tab can still write the choice if Chrome stops the worker
    // while this tab is waiting on the catalog.
    const settings = await openScripted(extension, "options.html", "ready_cpu", {engine: null});
    await settings.evaluate(() => chrome.storage.local.set({engine: null}));
    const page = await extension.context.newPage();
    await scriptEngine(page, "ready_cpu", {engine: null});
    await page.addInitScript(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (msg, ...args) => {
        if (msg.action === "detectorCatalog" && msg.setup) return new Promise(resolve => {
          window.finishCatalog = () => resolve({ok: false});
        });
        return send(msg, ...args);
      };
    });
    await page.goto(extension.url("onboarding.html"));
    await page.waitForFunction(() => !!window.finishCatalog);
    await expect(page.locator(".setup-checking")).toBeVisible();
    await settings.evaluate(() => chrome.storage.local.set({engine: "inbrowser"}));
    await expect(page.locator("#tryParagraph")).toBeVisible();
    await page.evaluate(() => window.finishCatalog());
    await expect(page.locator("#setup-model-status")).toHaveText("Couldn’t check the recommended model.");
    await expect(page.locator(".setup-checking")).toHaveCount(0);
    await expect(page.locator("#engine-pick-inbrowser")).toBeHidden();
    await expect(page.locator("#tryParagraph")).toBeVisible();
    expect(await page.evaluate(() => window.__engineOps)).not.toContain("models.download");
  });

  test("shows a pending catalog check and retries a failed model lookup without starting a download", async ({extension}) => {
    const page = await extension.context.newPage();
    const other = { ...release, release: "2026-12-03-200m", revision: "a".repeat(40) };
    await page.addInitScript(({ recommended, other }) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      let reads = 0, catalogs = 0;
      chrome.runtime.sendMessage = (message, ...args) => {
        if (message.action === "getEngine") return Promise.resolve({ engine: null });
        if (message.action === "detectorCatalog") {
          if (message.setup) return new Promise(resolve => {
            catalogs++;
            window.finishCatalog = () => resolve({ ok: true, value: { choices: [recommended, other], recommended, listed: catalogs > 1 } });
          });
          return Promise.resolve(++reads === 1 ? { ok: false } : { ok: true, value: other });
        }
        if (message.action === "setEngine") throw Error("Unexpected automatic installation");
        return send(message, ...args);
      };
    }, { recommended: release, other });
    await page.goto(extension.url("onboarding.html"));
    const checking = page.locator(".setup-checking");
    await expect(checking).toHaveText("Checking which models can run on this device…");
    await expect(checking).toBeVisible();
    await page.getByText("Model options", { exact: true }).click();
    await expect(checking).toBeHidden();
    const row = page.locator(".setup-model");
    await expect(row.getByRole("status")).toHaveText("Checking releases…");
    await expect(row.getByRole("status")).toBeVisible();
    await page.evaluate(() => window.finishCatalog());
    await expect(row.getByRole("status")).toHaveText("Couldn’t check for other models.");
    await expect(checking).toHaveCount(0);
    await row.getByRole("button", { name: "Retry" }).click();
    await expect(row.getByRole("combobox")).toBeDisabled();
    await page.evaluate(() => window.finishCatalog());
    await expect(row.getByRole("combobox")).toBeFocused();
    await row.getByRole("combobox").selectOption(other.revision);
    await expect(row.getByRole("status")).toHaveText("This release could not be loaded.");
    await expect(page.locator("#engine-pick-inbrowser")).toBeDisabled();
    await row.getByRole("button", { name: "Retry" }).click();
    await expect(row.getByRole("status")).toBeEmpty();
    await expect(row.getByRole("button", { name: "Retry" })).toBeHidden();
    await expect(row.getByRole("combobox")).toHaveValue(other.revision);
    await expect(page.locator("#engine-pick-inbrowser")).toBeEnabled();
  });

  test("preselects the Hub default and downloads the version the reader chooses", async ({extension}) => {
    const page = await extension.context.newPage();
    const smaller = {...release, revision: "a".repeat(40), release: "2026-12-01-200m",
      files: release.files.map(f => f.path === "backbone/model.safetensors" ? {...f, size_bytes: 700000000} : f)};
    await page.addInitScript(({recommended, smaller}) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (msg, ...rest) => {
        if (msg.action === "getEngine") return Promise.resolve({engine:null});
        if (msg.action === "detectorCatalog") return Promise.resolve({ok:true, value:msg.setup
          ? {choices:[smaller,recommended], recommended, listed:true} : smaller});
        if (msg.action === "setEngine") { window.chosenRelease = msg.release; return Promise.resolve({ok:true}); }
        return send(msg, ...rest);
      };
    }, {recommended:release, smaller});
    await page.goto(extension.url("onboarding.html"));
    await page.getByText("Model options", {exact:true}).click();
    const select = page.getByLabel("Detector", {exact:true}).filter({visible:true});
    await expect(select).toHaveValue(release.revision);
    await expect(select.locator("selectedcontent")).toHaveText("Recommended (Ettin 400M · 2026-11-14)");
    const files = page.locator(".setup-model").getByRole("link", { name: "View on Hugging Face" });
    await expect(files).toHaveAttribute("href", `https://huggingface.co/${release.repository}/tree/${release.revision}`);
    await expect(page.locator("#setup-download-size")).toHaveText("1.6 GB");
    const download = page.getByRole("button", {name: "Download model", exact: true});
    await expect(download).toBeEnabled();
    await expect(download).toHaveAccessibleDescription("Scan in this browser 1.6 GB");
    await select.selectOption(smaller.revision);
    await expect(select.locator("selectedcontent")).toHaveText("200M · 2026-12-01");
    await expect(files).toHaveAttribute("href", `https://huggingface.co/${smaller.repository}/tree/${smaller.revision}`);
    await expect(page.locator("#setup-download-size")).toHaveText("704 MB");
    await expect(download).toHaveAccessibleDescription("Scan in this browser 704 MB");
    expect(await page.evaluate(() => window.chosenRelease)).toBeUndefined();
    await download.click();
    expect(await page.evaluate(() => window.chosenRelease)).toEqual(smaller);
  });
});

test.describe("model memory in Setup", () => {
  // The install tab sees the offline catalog (one model). Keep it at the engine
  // choice so it cannot start that download as the two-model tab opens.
  test.use({ build: device("linux-cpu"), launch: {args: [NO_MODEL_HOSTS]} });
  test("a 4 GB GPU device can return to the smaller model before any download", async ({ extension }) => {
    const page = await extension.context.newPage();
    await scriptDevice(page, DEVICES["linux-4gb-f16"]);
    const qwen = {...release, revision: "b".repeat(40), release: "2026-11-28-0.8b-qwen3.5_research", minBrowserMemoryGiB: 8};
    await page.addInitScript(({recommended, qwen}) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (msg, ...args) => {
        if (msg.action === "detectorCatalog") return Promise.resolve({ok: true, value: msg.setup
          ? {choices:[recommended,qwen], recommended, listed:true} : qwen});
        if (msg.action === "setEngine") window.started = true;
        return send(msg, ...args);
      };
    }, {recommended:release, qwen});
    await page.goto(extension.url("onboarding.html"));
    await page.getByText("Model options", {exact:true}).click();
    const models = page.locator("#setup-model");
    await models.selectOption(qwen.revision);
    await expect(models.locator("option:checked")).toHaveText("Qwen 3.5 0.8B · 2026-11-28");
    await expect(page.getByText("Choose a smaller model. This one needs more memory.", {exact:true})).toBeVisible();
    await expect(page.locator("#engine-pick-inbrowser")).toBeHidden();
    expect(await page.evaluate(() => window.started)).toBeUndefined();
    await models.selectOption(release.revision);
    await expect(page.locator("#engine-pick-inbrowser")).toBeVisible();
  });
});

test.describe("the popup", () => {
  // Both buttons open a tab and immediately close their own popup. Chromium can
  // report the close before Playwright acknowledges the mouse release.
  async function checkPopupDestination(popup, button, url) {
    const [destination] = await Promise.all([
      popup.context().waitForEvent("page"),
      popup.waitForEvent("close"),
      popup.locator(button).click().catch(error => {
        if (!popup.isClosed()) throw error;
      }),
    ]);
    await expect(destination).toHaveURL(url);
    await destination.waitForLoadState("domcontentloaded");
  }

  test.use({ build: device("linux-cpu"), launch: { args: [NO_MODEL_HOSTS] } });

  test("says to keep the browser open only while the model downloads", async ({ extension }) => {
    for (const [state, shown] of [["downloading", true], ["paused", false], ["needed", false]]) {
      const page = await openScripted(extension, "popup.html", state, {}, { width: 360, height: 600 });
      await page.waitForFunction(() => !document.getElementById("action").disabled, null, { timeout: 10000 });
      expect(await page.locator("#keepOpen").isVisible(), state).toBe(shown);
      if (shown) {
        const status = await page.locator("#status").boundingBox();
        const progress = await page.locator("#action").boundingBox();
        expect(progress.y).toBeLessThan(status.y + status.height);
        expect(progress.x).toBeGreaterThanOrEqual(status.x + status.width);
      }
      await page.close();
    }
  });

  test("a model that needs more memory points to the model picker", async ({extension}) => {
    const message = "Choose a smaller model. This one needs more memory.";
    const setup = await openScripted(extension, "onboarding.html", "detector_memory");
    await expect(setup.getByRole("alert").filter({hasText: message})).toBeVisible();
    await expect(setup.locator("#componentSettings").getByRole("button", {name: "Retry"})).toHaveCount(0);
    const picker = setup.locator("#installedDetector");
    await picker.getByRole("combobox").selectOption(release.release + "@" + release.revision);
    await expect(picker.getByRole("button", {name: /^Download/})).toBeEnabled();
    expect(await setup.evaluate(() => window.__engineOps)).not.toContain("models.select");
    const popup = await openScripted(extension, "popup.html", "detector_memory", {}, {width: 360, height: 600});
    await expect(popup.locator("#status")).toHaveText(message);
    await expect(popup.locator("#action")).toHaveText("Model options");
    const opened = extension.context.waitForEvent("page");
    await popup.locator("#action").click();
    await expect(await opened).toHaveURL(/onboarding\.html#installedDetector$/);
  });

  test("says why a downloaded model did not start, and offers the setup page that has Retry", async ({ extension }) => {
    for (const [state, status] of [["load_failed", "The model couldn't start in this browser"], ["cannot_run", "This device can't run Anagram's model"]]) {
      const page = await openScripted(extension, "popup.html", state, {}, { width: 360, height: 600 });
      await page.waitForFunction(() => !document.getElementById("action").disabled, null, { timeout: 10000 });
      await expect(page.locator("#status"), state).toHaveText(status);
      await expect(page.locator("#action"), state).toHaveText("See why");
      await page.close();
    }
  });

  test("offers a PDF file and Analyze text at its foot, beside the one action", async ({ extension, context, page, pages }) => {
    // The popup reads the ACTIVE tab: a page in front, the popup reloaded behind it.
    pages.serve({ "/plain.html": "<!doctype html><html><head><meta charset=\"utf-8\"><title>plain</title></head><body><p>Nothing to read.</p></body></html>" });
    await page.goto(pages.url("/plain.html"), { waitUntil: "load" });
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 360, height: 600 });
    await scriptEngine(popup, "ready_gpu");
    await popup.goto(extension.url("popup.html"), { waitUntil: "load" });
    await page.bringToFront();
    await popup.reload({ waitUntil: "load" });
    await popup.waitForFunction(() => !document.getElementById("action").disabled, null, { timeout: 10000 });
    await expect(popup.locator("#openReader")).toHaveText("Open a PDF…");
    await expect(popup.locator("#analyzeText")).toHaveText("Analyze text");
    const pdfButton = await popup.locator("#openReader").boundingBox();
    const textButton = await popup.locator("#analyzeText").boundingBox();
    const statsButton = await popup.getByRole("button", { name: "Statistics" }).boundingBox();
    expect(statsButton.y).toBe(pdfButton.y);
    expect(textButton.y).toBe(pdfButton.y);
    expect(textButton.x).toBeGreaterThanOrEqual(pdfButton.x + pdfButton.width);
    expect(await popup.locator(".btn:visible:not([data-variant])").count(), "the new entries are secondary: at most one filled button").toBeLessThanOrEqual(1);

    await checkPopupDestination(popup, "#analyzeText", extension.url("paste.html"));

    // The popup closes itself after a click (here: its tab), so the reader is asked from a fresh one.
    const again = await context.newPage();
    await scriptEngine(again, "ready_gpu");
    await again.goto(extension.url("popup.html"), { waitUntil: "load" });
    await page.bringToFront();
    await again.reload({ waitUntil: "load" });
    await again.waitForFunction(() => !document.getElementById("action").disabled, null, { timeout: 10000 });
    await checkPopupDestination(again, "#openReader", extension.url("reader.html"));
  });

  test("on a page nothing can run on, the one action is the reader and it is not offered twice", async ({ extension }) => {
    const popup = await openScripted(extension, "popup.html", "ready_gpu", {}, { width: 360, height: 600 });
    await popup.waitForFunction(() => !document.getElementById("action").disabled, null, { timeout: 10000 });
    const reader = popup.getByRole("button", { name: "Open a PDF…" });
    await expect(reader).toHaveCount(1);
    expect((await reader.boundingBox()).y).toBe((await popup.locator("#analyzeText").boundingBox()).y);
  });
});
