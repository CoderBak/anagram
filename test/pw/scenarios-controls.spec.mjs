// The controls around the page: the setup page following the engine's lifecycle, clearing
// cached verdicts, "Analyze this page" from the menu, the popup's button and the toggle
// shortcut on a page Anagram is off for, and the popup's one action per state.
//
//   npx playwright test scenarios-controls
import { test, expect, BADGE_SEL, ABSENCE_MS, PARA, PAGE, chipCounts, chipsSettle } from "./kit.mjs";

/** Three paragraphs nothing else has scored, on a page of their own. */
const CONTROLS_PAGE = (tag) => PAGE(`${tag} fixture`, `<p id="p1">${PARA(`${tag}-ONE`)}</p>
<p id="p2">${PARA(`${tag}-TWO`)}</p>
<p id="p3">${PARA(`${tag}-THREE`)}</p>`);
const chips = async (page) => (await chipCounts(page)).chips;
/** The content script is up on `page` and says whether it runs there. */
const runsHere = (page, tell, enabled) =>
  expect.poll(async () => (await tell(page, { action: "getTabState" }))?.enabled, { message: `the page's content script says it is ${enabled ? "on" : "off"}` }).toBe(enabled);
/** What the settings say: on or off, and the sites with a rule of their own. */
const stored = async (storage) => {
  const s = await storage.get(["enabled", "siteOverrides"]);
  return { enabled: s.enabled, rules: Object.keys(s.siteOverrides ?? {}) };
};

// ---- the setup page's status card follows the engine (native-browser.mjs covers install
// copying and the destructive actions) --------------------------------------------------------
const readCard = (page) =>
  page.evaluate(() => {
    const txt = (sel) => document.querySelector(sel)?.textContent ?? null;
    return {
      status: txt("#componentSettings .component-status"),
      access: txt("#siteStatus"),
      install: document.getElementById("install")?.hidden === false ? txt("#install-cmd") : null,
      primary: document.getElementById("component-primary")?.hidden === false ? txt("#component-primary") : null,
      update: [...document.querySelectorAll("button")].some((b) => !b.hidden && b.textContent === "Update engine"),
      error: document.querySelector(".component-error")?.textContent ?? null,
    };
  });
const cardReady = (page, message) =>
  expect.poll(async () => (await readCard(page)).status, { message }).toBe("Ready");

test("the setup page says Ready, offers the scoped installer when the engine is gone, and follows it back without a reload", async ({ page, extension, nativeHost }) => {
  await page.goto(extension.url("onboarding.html"), { waitUntil: "load" });
  const up = "the setup page says Ready, the site grant and no install command";
  await cardReady(page, up);
  const ready = await readCard(page);
  // The test build already grants every site.
  expect.soft({ access: ready.access, install: ready.install, primary: ready.primary, error: !!ready.error }, up)
    .toEqual({ access: "All websites allowed", install: null, primary: null, error: false });

  await nativeHost.close();
  await page.reload({ waitUntil: "load" });
  const down = "the setup page offers a scoped installer and does not claim Ready when disconnected";
  await expect.poll(async () => (await readCard(page)).status, { message: down }).toBe("Not installed");
  const gone = await readCard(page);
  expect.soft({ primary: gone.primary }, down).toEqual({ primary: null });
  expect.soft(gone.install, down).toContain(extension.extId);
  expect.soft(gone.install, down).toContain("/releases/download/v");

  await nativeHost.resume();
  const back = "the setup page follows engine recovery without a reload";
  await cardReady(page, back);
  const recovered = await readCard(page);
  expect.soft({ install: recovered.install }, back).toEqual({ install: null });
});

test("an incompatible local engine offers updating as its next action", async ({ page, extension, nativeHost }) => {
  await page.goto(extension.url("options.html"), { waitUntil: "load" });
  await cardReady(page, "Settings starts Ready");
  const healthy = nativeHost.state().component;
  nativeHost.setState({ component: { ...healthy, state: "error", error: { code: "incompatible", message: "Fixture component requires update" } } });
  const broken = "an incompatible engine offers an update";
  // A ready page polls every 15 s, so the change is seen on the next tick.
  await expect.poll(async () => (await readCard(page)).status, { message: broken, timeout: 40_000 }).toBe("Needs attention");
  const card = await readCard(page);
  expect.soft({ update: card.update, primary: card.primary, install: card.install }, broken).toEqual({ update: true, primary: "Update engine", install: null });
  expect.soft(card.error, broken).toBeTruthy();
  nativeHost.setState({ component: healthy });
  await expect.poll(async () => (await readCard(page)).status, { message: `${broken} (and Ready again once mended)`, timeout: 40_000 }).toBe("Ready");
});

for (const view of ["onboarding", "options"]) test(`${view} offers the matching engine update and confirms its version after reconnection`, async ({ page, extension, nativeHost }) => {
  const healthy = nativeHost.state().component;
  nativeHost.setState({ component: { ...healthy, version: "0.1.0" } });
  await page.goto(extension.url(`${view}.html`));
  const info = page.locator(".component-version");
  const update = page.getByRole("button", { name: "Update engine", exact: true });
  await expect(info).toContainText(`Version 0.1.0 installed. Update to ${healthy.version}.`);
  await update.click();
  await expect(page.locator(".component-status")).toContainText("Updating");
  nativeHost.setState({ component: healthy });
  await expect(info).toHaveText(`Updated to ${healthy.version}`);
  await expect(update).toHaveCount(0);
});

test("an older host that refuses a versioned update gets the pinned installer", async ({page, extension, nativeHost}) => {
  const version = nativeHost.state().component.version;
  nativeHost.setState({component: {...nativeHost.state().component, version: "0.1.0"}});
  await page.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.updateTargets = [];
    chrome.runtime.sendMessage = (message, ...rest) => {
      if (message?.op !== "component.update") return send(message, ...rest);
      window.updateTargets.push(message.payload);
      return Promise.resolve({v: 1, id: "legacy", ok: false, status: 422,
        error: {code: "invalid_request", message: "Unknown field version"}});
    };
  });
  await page.goto(extension.url("options.html"));
  await page.getByRole("button", {name: "Update engine", exact: true}).click();
  await expect(page.locator("#install-cmd")).toBeVisible();
  await expect(page.locator("#install-cmd")).toContainText("/v" + version + "/install.sh");
  expect(await page.evaluate(() => window.updateTargets)).toEqual([{version}]);
});

// A rescan of an unchanged page is answered from the worker's cache and the host never hears
// about it; once "Clear" (Settings, Cache) has run, the same rescan has to
// reach the host again.
test("cached verdicts: a rescan is answered from the worker cache, the options page counts them, and once cleared the rescan asks the fixture again", async ({ context, page, pages, extension, nativeHost, tell }) => {
  pages.serve({ "/cached.html": CONTROLS_PAGE("CACHED") });
  const opt = await context.newPage();
  await opt.goto(extension.url("options.html"));
  await expect(opt.locator("#cacheMode")).toHaveValue("session");
  await opt.selectOption("#cacheMode", "persistent");
  await expect(opt.locator("#cacheMode")).toBeEnabled();
  const asked = () => ({ requests: nativeHost.stats.requests, blocks: nativeHost.stats.blocks });
  // Exactly what the popup's Rescan does: the chips go at once (the handler drops them
  // before it returns) and come back with their verdicts; a host asked is asked before that.
  const rescan = async () => {
    await tell(page, { action: "rescan" });
    await chipsSettle(page, 3);
  };
  await page.goto(pages.url("/cached.html"), { waitUntil: "load" });
  await chipsSettle(page, 3);
  const before = asked();
  await rescan();
  const cached = "cached verdicts: a rescan is answered from the worker cache, and asks the fixture again once cleared";
  expect.soft(asked(), `${cached} (from the cache)`).toEqual(before);

  const counted = "cached verdicts: the options page says how many are stored, and says zero once they are cleared";
  // The worker writes its verdicts to the disk a moment after it has them, and the page
  // counts the disk once, when it opens: it is opened again once the three are there.
  await expect
    .poll(() => opt.evaluate(async () => (await chrome.runtime.sendMessage({ action: "getCacheCount" }))?.entries), { message: `${counted} (on the disk)` })
    .toBeGreaterThanOrEqual(3);
  const keys = await opt.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("anagram-scores");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction("scores").objectStore("scores").getAllKeys();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  });
  expect(keys.length).toBeGreaterThanOrEqual(3);
  for (const key of keys) expect(key).toMatch(/^[a-zA-Z0-9+/]{43}=$/);
  await opt.reload({ waitUntil: "load" });
  await expect(opt.locator("#cacheCount"), counted).toHaveText(/^[\d,]+ entr(y|ies)$/);
  await expect(opt.locator("#cacheCount"), counted).not.toHaveText("0 entries");
  await expect(opt.locator("#cacheCount")).toBeVisible();
  await opt.click("#clearCache");
  await expect(opt.locator("#cacheStatus"), cached).toContainText("Cleared");
  await expect(opt.locator("#cacheCount"), counted).toHaveText("0 entries");
  await expect(opt.locator("#cacheCount")).toBeHidden();
  await opt.close();

  await rescan();
  const after = asked();
  expect.soft(after.requests, `${cached} (asked again)`).toBeGreaterThan(before.requests);
  expect.soft(after.blocks, `${cached} (all three)`).toBeGreaterThanOrEqual(before.blocks + 3);
});

// With Anagram off everywhere the page stays bare; the menu's action analyzes it once, and
// because nothing is written, a reload is bare again and the settings are exactly as they were.
test("analyze this page: one run on a switched-off site, gone after a reload, nothing written", async ({ page, pages, storage, tell }) => {
  pages.serve({ "/oneshot.html": CONTROLS_PAGE("ONESHOT") });
  await storage.set({ enabled: false });
  await page.goto(pages.url("/oneshot.html"), { waitUntil: "load" });
  const once = "analyze this page: one run on a switched-off site, gone after a reload, nothing written";
  await runsHere(page, tell, false);
  expect(await chips(page), `${once} (off at first)`).toBe(0);
  await tell(page, { action: "analyzePage" }); // what contextMenus.onClicked sends for the page entry
  await chipsSettle(page, 3);
  await page.reload({ waitUntil: "load" });
  await runsHere(page, tell, false);
  expect(await chips(page), `${once} (bare after a reload)`).toBe(0);
  expect(await stored(storage), `${once} (nothing written)`).toEqual({ enabled: false, rules: [] });
});

// The popup cannot reach a page that holds no content script (a site nothing was granted
// for), so it asks the worker, which injects with `activeTab` and then says what the menu
// entry says. Sent here from an extension page of ours, exactly as the popup sends it.
test("analyze this page from the popup's button: the worker starts one run in the named tab, nothing written", async ({ context, page, pages, extension, storage, tell }) => {
  pages.serve({ "/oneshot-popup.html": CONTROLS_PAGE("ONESHOTPOPUP") });
  await storage.set({ enabled: false });
  await page.goto(pages.url("/oneshot-popup.html"), { waitUntil: "load" });
  const popup = "analyze this page from the popup's button: the worker starts one run in the named tab, nothing written";
  await runsHere(page, tell, false);
  expect(await chips(page), `${popup} (off at first)`).toBe(0);
  const tabId = await extension.worker().evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id ?? null, page.url());
  expect(tabId, popup).not.toBeNull();
  const ours = await context.newPage();
  await ours.goto(extension.url("popup.html"), { waitUntil: "load" });
  await ours.evaluate((id) => chrome.runtime.sendMessage({ action: "analyzeTab", tabId: id }), tabId);
  await ours.close();
  await page.bringToFront();
  await chipsSettle(page, 3);
  expect(await stored(storage), `${popup} (nothing written)`).toEqual({ enabled: false, rules: [] });
});

// There is no overlay to show or hide on a page Anagram is off for, and the key used to do
// nothing whatsoever there, which on a fresh install, where no site is granted, is every page.
test("the toggle shortcut analyzes a switched-off page once instead of doing nothing, and writes nothing", async ({ page, pages, storage, tell }) => {
  pages.serve({ "/oneshot-key.html": CONTROLS_PAGE("ONESHOTKEY") });
  await storage.set({ enabled: false });
  await page.goto(pages.url("/oneshot-key.html"), { waitUntil: "load" });
  const key = "the toggle shortcut analyzes a switched-off page once instead of doing nothing, and writes nothing";
  await runsHere(page, tell, false);
  expect(await chips(page), `${key} (off at first)`).toBe(0);
  await tell(page, { action: "toggleOverlay" }); // what commands.onCommand sends for "toggle-overlay"
  await chipsSettle(page, 3);
  expect(await stored(storage), `${key} (nothing written)`).toEqual({ enabled: false, rules: [] });
});

// The same run on a site whose rule ALREADY says "off", the likeliest page to ask for one. An
// unrelated rule written while it runs must leave it alone.
test("analyze this page: an already-off site keeps its run through an unrelated rule", async ({ page, pages, storage, tell }) => {
  pages.serve({ "/turnoff.html": CONTROLS_PAGE("TURNOFF") });
  await storage.set({ enabled: true, siteOverrides: { localhost: "off" } });
  await page.goto(pages.url("/turnoff.html"), { waitUntil: "load" });
  const off = "analyze this page: an already-off site keeps its run through an unrelated rule";
  await runsHere(page, tell, false);
  expect(await chips(page), `${off} (off at first)`).toBe(0);
  await tell(page, { action: "analyzePage" });
  await chipsSettle(page, 3);
  // Someone else's rule: the watch fires, this site is still off by the same rule it was off
  // by when the run started, and the run must not notice.
  await storage.set({ siteOverrides: { localhost: "off", "example.org": "off" } });
  await page.waitForTimeout(ABSENCE_MS);
  expect(await chips(page), `${off} (kept through an unrelated rule)`).toBe(3);
  expect((await storage.get("siteOverrides")).siteOverrides?.localhost, off).toBe("off");
});

// ---- the popup leads with ONE action, the right one for the tab under it ------------------
// The popup reads the ACTIVE tab, so each state is produced the way the popup meets it: the
// page is brought to the front and the popup, a background tab of the same window, is
// reloaded, which is when it asks which tab is active. Opened as its own active tab it sees
// ITSELF, which is the "nothing can run here" state.
const popupSays = (popup) =>
  popup.evaluate(() => {
    const button = document.querySelector("#action:not([hidden]), #pageAction:not([hidden])") ?? document.getElementById("openReader");
    return {
      status: document.getElementById("status")?.textContent ?? "",
      button: button.textContent.trim(),
      primary: !button.hasAttribute("data-variant"),
      engine: document.getElementById("backend")?.hidden === false ? document.getElementById("backend")?.textContent : null,
      fabricatedCommand: /~\/.anagram\/bin\/anagram|curl -fsSL/.test(document.body.innerText),
      filled: [...document.querySelectorAll(".btn:not([data-variant])")].filter(b => b.checkVisibility()).length,
    };
  });
async function popupOver(context, extension, page) {
  const popup = await context.newPage();
  await popup.goto(extension.url("popup.html"), { waitUntil: "load" });
  if (page) {
    await page.bringToFront();
    await popup.reload({ waitUntil: "load" });
  }
  return popup;
}
const ONE_ACTION = "the popup offers one action per state, names the engine's state, and an unavailable engine opens Settings without a terminal command";

test("the popup on a page being read offers Rescan next to the result and omits routine status", async ({ context, page, pages, extension }) => {
  pages.serve({ "/popup-state.html": CONTROLS_PAGE("POPUPSTATE") });
  await page.goto(pages.url("/popup-state.html"), { waitUntil: "load" });
  await chipsSettle(page, 3);
  const popup = await popupOver(context, extension, page);
  await expect.poll(() => popupSays(popup), { message: `${ONE_ACTION} (running)` }).toMatchObject({ button: "Rescan", primary: false, engine: null });
  await expect(popup.locator(".report-heading #action")).toBeVisible();
  await expect(popup.locator("#siteRuleNote")).toBeHidden();
  await expect(popup.locator("body")).not.toContainText("localhost", { useInnerText: true });
  const seen = await popupSays(popup);
  expect.soft(seen.status, `${ONE_ACTION} (running)`).toMatch(/passages analyzed/);
  expect.soft(seen.filled, `${ONE_ACTION} (running)`).toBeLessThanOrEqual(1);
  const rescan = popup.locator("#action");
  await rescan.focus();
  await rescan.press("Enter");
  await expect(popup.locator(".report-heading #action")).toBeVisible();
  await expect(rescan).toBeFocused();
});

test("the toolbar retries only unavailable passages and preserves a good score and its card", async ({ context, page, pages, extension, nativeHost, tell }) => {
  nativeHost.setState({rules:[{contains:"RETRY-TWO", result:{bucket:0, score:0, probs:[.25,.25,.25,.25], degraded:true}}]});
  pages.serve({ "/retry.html": CONTROLS_PAGE("RETRY") });
  await page.goto(pages.url("/retry.html"));
  const tries = part => nativeHost.textsSince().filter(text => text.includes("RETRY-" + part)).length;
  await expect.poll(() => tries("TWO")).toBe(3);
  await expect(page.locator("#p2 .pill:not(.pending) .num")).toHaveText("Unavailable");
  await page.locator("#p1 .hit-area").click();
  const card = page.locator("#p1 .card");
  await expect(card).toBeVisible();
  const original = await card.elementHandle();
  const popup = await popupOver(context, extension, page);
  const retry = popup.getByRole("button", {name:"Retry", exact:true});
  await expect(retry).toBeVisible();
  await expect(retry).toHaveAccessibleDescription(/1 unavailable/);
  await expect(popup.locator("#action")).toHaveText("Rescan");
  nativeHost.setState({rules:[]});
  // The same tab can already be a different document by the time a menu action arrives.
  expect(await tell(page, {action:"retryBackend", documentId:"old"})).toEqual({ok:false});
  await retry.focus();
  await expect(retry).toBeFocused();
  // A successful reply can close the popup before Playwright releases Enter.
  await popup.keyboard.press("Enter").catch((error) => {
    if (!popup.isClosed() || !error.message.includes("Target page, context or browser has been closed")) throw error;
  });
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(page.locator("#p2 .pill.scored")).toHaveCount(1);
  await expect(card).toBeVisible();
  expect(await original.evaluate(node => node.isConnected)).toBe(true);
  expect(["ONE","TWO","THREE"].map(tries)).toEqual([1,4,1]);
  const updated = await popupOver(context, extension, page);
  await expect(updated.locator(".report-heading #action")).toHaveText("Rescan");
  await expect(updated.getByRole("button", {name:"Retry", exact:true})).toHaveCount(0);
});

test("the popup on a page Anagram is off for offers to analyze it", async ({ context, page, pages, extension, storage, tell }) => {
  pages.serve({ "/popup-state.html": CONTROLS_PAGE("POPUPSTATE") });
  await storage.set({ enabled: false });
  await page.goto(pages.url("/popup-state.html"), { waitUntil: "load" });
  await runsHere(page, tell, false);
  const popup = await popupOver(context, extension, page);
  await expect.poll(() => popupSays(popup), { message: `${ONE_ACTION} (off)` }).toMatchObject({ button: "Analyze this page", primary: true, status: "" });
  await expect(popup.locator("#action")).toHaveAccessibleDescription("Check this page once, or turn on automatic scans for localhost.");
  const title = await popup.locator("h1").boundingBox();
  const action = await popup.locator("#action").boundingBox();
  expect(action.x).toBeGreaterThanOrEqual(title.x + title.width);
  expect(action.y).toBeLessThan(title.y + title.height);
  expect.soft((await popupSays(popup)).filled, `${ONE_ACTION} (off)`).toBeLessThanOrEqual(1);
});

test("the popup on a PDF tab offers the reader", async ({ context, page, pages, extension }) => {
  // The popup decides a PDF tab from its URL; what the tab holds is the reading mode's
  // problem, and a real PDF tab cannot be driven here.
  pages.serve({ "/popup-state.pdf": CONTROLS_PAGE("POPUPPDF") });
  await page.goto(pages.url("/popup-state.pdf"), { waitUntil: "load" });
  const popup = await popupOver(context, extension, page);
  await expect.poll(() => popupSays(popup), { message: `${ONE_ACTION} (pdf)` }).toMatchObject({ button: "Read this PDF", primary: true, status: "" });
  expect.soft((await popupSays(popup)).filled, `${ONE_ACTION} (pdf)`).toBeLessThanOrEqual(1);
});

test("the popup where nothing can run offers a PDF file from this computer", async ({ context, extension }) => {
  const popup = await popupOver(context, extension, null);
  await expect.poll(() => popupSays(popup), { message: `${ONE_ACTION} (nothing)` }).toMatchObject({ button: "Open a PDF…", primary: false, status: "Not available on this page." });
  expect.soft((await popupSays(popup)).filled, `${ONE_ACTION} (nothing)`).toBeLessThanOrEqual(1);
});

test("the popup with the engine gone opens Settings, and offers no terminal command", async ({ context, page, pages, extension, nativeHost }) => {
  pages.serve({ "/popup-state.html": CONTROLS_PAGE("POPUPSTATE") });
  await nativeHost.close(); // the native pipe breaks
  await page.goto(pages.url("/popup-state.html"), { waitUntil: "load" });
  const popup = await popupOver(context, extension, null);
  // An idle native disconnect invalidates the old Ready result even when every paragraph is
  // cached: the ordinary status path says so, without a probe.
  await expect
    .poll(() => popup.evaluate(async () => (await chrome.runtime.sendMessage({ action: "getBackendStatus", probe: false }))?.active), { message: `${ONE_ACTION} (down: the worker knows)` })
    .toBe("down");
  await page.bringToFront();
  await popup.reload({ waitUntil: "load" });
  const down = `${ONE_ACTION} (down)`;
  await expect.poll(() => popupSays(popup), { message: down }).toMatchObject({ button: "Open Settings", primary: true, status: "Local engine is not ready", engine: null, fabricatedCommand: false });
  expect.soft((await popupSays(popup)).filled, down).toBeLessThanOrEqual(1);
  // Settings runs in its own extension page, so native setup has a trusted top-level sender.
  await popup.click("#action");
  const settingsUrl = extension.url("options.html#engineGroup");
  await expect.poll(() => context.pages().some((p) => p.url() === settingsUrl), { message: `${down}: Settings opens` }).toBe(true);
  await expect(context.pages().find((p) => p.url() === settingsUrl).locator("#engineLabel"), `${down}: engine controls are in view`).toBeInViewport();
});

test("a site preference read failure leaves the other popup controls usable", async ({ context, pages, page, extension }) => {
  pages.serve({"/article": CONTROLS_PAGE("storage")});
  await page.goto(pages.url("/article"));
  const menu = await context.newPage();
  const errors = [];
  menu.on("pageerror", error => errors.push(error.message));
  await menu.addInitScript(() => {
    const get = chrome.storage.local.get.bind(chrome.storage.local);
    chrome.storage.local.get = (keys, ...args) => [keys].flat().includes("siteOverrides")
      ? Promise.reject(new Error("Cannot read site rules")) : get(keys, ...args);
  });
  await page.bringToFront();
  await menu.goto(extension.url("popup.html"));
  await expect(menu.locator("#siteError")).toBeVisible();
  await expect(menu.locator("#siteEnabled")).toBeDisabled();
  await expect(menu.locator("#action")).toBeEnabled();
  const opened = context.waitForEvent("page");
  await menu.locator("#analyzeText").click();
  await expect(await opened).toHaveURL(extension.url("paste.html"));
  expect(errors).toEqual([]);
});

test.describe("Optional website access", () => {
  test.use({ build: "shipping" });

  test("the real toolbar action checks an ungranted page once without saving a rule", async ({ context, page, pages, extension, storage }) => {
    pages.serve({ "/toolbar": CONTROLS_PAGE("TOOLBAR") });
    const settings = await context.newPage();
    await settings.goto(extension.url("options.html"));
    await page.goto(pages.url("/toolbar"));
    await page.bringToFront();
    const origins = () => settings.evaluate(async () => (await chrome.permissions.getAll()).origins);
    const initial = await stored(storage);
    expect(await origins()).toEqual([]);
    const cdp = await context.browser().newBrowserCDPSession();
    try {
      // Chrome grants activeTab when it opens this popup. The protocol needs
      // the tab target itself, not the page target Playwright attaches to.
      const { targetInfos } = await cdp.send("Target.getTargets", { filter: [{ type: "tab" }, { exclude: true }] });
      const { targetId } = targetInfos.find(t => t.url === page.url());
      await cdp.send("Extensions.triggerAction", { id: extension.extId, targetId });
      await expect.poll(() => settings.evaluate(() => {
        const [menu] = chrome.extension.getViews({ type: "popup" });
        return menu?.document.querySelector("#onceHint")?.checkVisibility();
      })).toBe(true);
      await settings.evaluate(() => chrome.extension.getViews({ type: "popup" })[0].document.querySelector("#action").click());
      await expect.poll(() => settings.evaluate(async url => {
        const tab = (await chrome.tabs.query({})).find(t => t.url === url);
        return tab && (await chrome.tabs.sendMessage(tab.id, { action: "getTabState" }).catch(() => null))?.scored;
      }, page.url())).toBe(3);
      expect(await origins()).toEqual([]);
      expect(await stored(storage)).toEqual(initial);
    } finally {
      await cdp.detach();
    }
  });

  async function scriptPermissionPrompt(page, initial) {
    // Playwright cannot click the browser-owned permission prompt. Keep its answer pending
    // until the test accepts or declines it, retaining the browser's real user activation check.
    await page.addInitScript(initial => {
      let origins = [...initial];
      window.requestedOrigins = [];
      chrome.permissions.getAll = async () => ({ origins: [...origins], permissions: [] });
      chrome.permissions.contains = async ({ origins: requested }) => requested?.every(origin => origins.includes(origin)) ?? false;
      chrome.permissions.request = ({ origins: requested }) => {
        if (!navigator.userActivation.isActive) return Promise.reject(new Error("Missing user gesture"));
        window.requestedOrigins.push(requested);
        return new Promise(resolve => {
          window.answerPrompt = accepted => {
            if (accepted) origins.push(...requested);
            resolve(accepted);
          };
        });
      };
      chrome.permissions.remove = async ({ origins: removed }) => {
        origins = origins.filter(origin => !removed.includes(origin));
        return true;
      };
    }, initial);
  }

  for (const close of [false, true]) test(`a grant changes an off rule only after approval, with the popup ${close ? "closed" : "open"}`, async ({ context, pages, page, extension, storage }) => {
    pages.serve({"/grant": CONTROLS_PAGE("grant")});
    await page.goto(pages.url("/grant"));
    const host = new URL(page.url()).hostname;
    await storage.set({siteOverrides: {[host]: "off"}});
    const menu = await context.newPage();
    // Keep the browser's answer pending in the same place it will arrive,
    // so we can close the menu without dropping the permission result.
    const worker = extension.worker();
    await worker.evaluate(() => {
      self.prompts = [];
      chrome.permissions.request = ({ origins }) => new Promise(resolve => {
        self.prompts.push(origins);
        self.answer = resolve;
      });
    });
    // A real toolbar click grants activeTab, so the popup can read this URL
    // even though the extension has no ongoing host permission.
    await menu.addInitScript(url => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (...args) => (await query(...args)).map(tab => ({ ...tab, url }));
      chrome.permissions.contains = async () => !!window.approved;
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (msg, ...rest) => {
        if (msg.action === "enableSite" && !navigator.userActivation.isActive) throw new Error("Missing user gesture");
        return send(msg, ...rest);
      };
    }, page.url());
    await page.bringToFront();
    await menu.goto(extension.url("popup.html"));
    const toggle = menu.locator("#siteEnabled");
    await expect(toggle).toBeEnabled();
    await menu.locator("label[for=siteEnabled]").click();
    await expect(toggle).toBeDisabled();
    const requested = () => worker.evaluate(() => self.prompts);
    await expect.poll(requested).toEqual([["http://localhost/*"]]);
    await worker.evaluate(() => self.answer(false));
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toBeChecked();
    await expect(menu.locator("#siteError")).toBeVisible();
    expect((await storage.get("siteOverrides")).siteOverrides).toEqual({[host]: "off"});
    await menu.locator("label[for=siteEnabled]").click();
    await expect.poll(requested).toHaveLength(2);
    if (close) await menu.close();
    else await menu.evaluate(() => window.approved = true);
    await worker.evaluate(() => self.answer(true));
    await expect.poll(async () => (await storage.get("siteOverrides")).siteOverrides).toEqual({[host]: "on"});
    if (!close) {
      await expect(toggle).toBeChecked();
      await expect(menu.locator("#siteError")).toBeHidden();
    }
  });

  test("setup asks only for the chosen website and keeps the PDF choice available after a grant", async ({ page, extension }) => {
    await scriptPermissionPrompt(page, []);
    await page.goto(extension.url("onboarding.html"));
    const all = page.getByRole("button", { name: "Allow all sites" });
    const add = page.getByRole("button", { name: "Add a website" });
    await expect(add).toBeVisible();
    await add.click();
    const address = page.getByRole("textbox", { name: "Website address" });
    await address.fill("*.example.org");
    await address.press("Enter");
    expect(await address.evaluate(el => el.validity.valid)).toBe(false);
    await expect(address).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("#grantMessage")).toBeVisible();
    expect(await page.evaluate(() => window.requestedOrigins)).toEqual([]);

    await address.fill("example.org/article?source=https://example.com");
    await expect(address).not.toHaveAttribute("aria-invalid", "true");
    await address.press("Enter");
    expect(await page.evaluate(() => window.requestedOrigins)).toEqual([["https://example.org/*"]]);
    await expect(all).toBeDisabled();
    await page.evaluate(() => window.answerPrompt(false));
    await expect(page.locator("#grantMessage")).toBeVisible();
    await expect(page.locator("#siteStatus")).toBeEmpty();
    await address.press("Enter");
    await page.evaluate(() => window.answerPrompt(true));
    await expect(page.locator("#siteStatus")).toHaveText("Allowed on https://example.org");
    await expect(page.locator("#whereCard .step-toggle")).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("switch", { name: "Open PDFs automatically on allowed sites" }).check();
    await expect.poll(() => extension.sw.evaluate(async () => (await chrome.storage.local.get("autoOpenPdfs")).autoOpenPdfs)).toBe(true);
    await all.click();
    expect(await page.evaluate(() => window.requestedOrigins.at(-1))).toEqual(["https://*/*", "http://*/*"]);
    await page.evaluate(() => window.answerPrompt(true));
    await expect(page.locator("#siteStatus")).toHaveText("All websites allowed");
    await expect(all).toBeHidden();
    await expect(page.getByRole("link", { name: "Manage access" })).toHaveAttribute("href", "/options.html#websites");
  });

  test("the all-sites switch waits for permission and keeps individual sites visible when off", async ({ page, extension }) => {
    await scriptPermissionPrompt(page, ["https://example.org/*"]);
    await page.goto(extension.url("options.html"));
    const toggle = page.getByRole("switch", { name: "Allow all sites" });
    const removeSites = page.getByRole("button", { name: "Remove access" });
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toBeChecked();
    await expect(removeSites).toBeVisible();

    await page.locator('label[for="accessAll"]').click();
    await expect(toggle).toBeDisabled();
    await expect(toggle).not.toBeChecked();
    await page.evaluate(() => window.answerPrompt(false));
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toBeChecked();
    await expect(removeSites).toBeVisible();
    await expect(page.locator("#site-access [role=alert]")).toBeVisible();

    await toggle.focus();
    await page.keyboard.press("Space");
    await page.evaluate(() => window.answerPrompt(true));
    await expect(toggle).toBeChecked();
    await expect(page.locator("#site-access [role=alert]")).toBeHidden();
    await expect(removeSites).toBeHidden();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(removeSites).toBeVisible();
    await removeSites.click();
    await expect(removeSites).toBeHidden();
  });
});

test("a session verdict survives a stopped worker and reload, and Clear forgets it", async ({ page, context, extension, pages, nativeHost }) => {
  const text = PARA("SessionReload");
  pages.serve({ "/session": PAGE("Read", `<p>${text}</p>`) });
  const calls = () => nativeHost.textsSince().filter(t => t.includes("SessionReload")).length;
  await page.goto(pages.url("/session"));
  await chipsSettle(page, 1);
  expect(calls()).toBe(1);
  expect(await extension.worker().evaluate(async () =>
    Object.keys(await chrome.storage.session.get(null)).some(key => key.startsWith("anagram:session-score:")))).toBe(true);
  await extension.worker().evaluate(() => { globalThis.testWorkerMarker = true; });
  const cdp = await context.newCDPSession(page);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await page.reload();
  await chipsSettle(page, 1);
  expect(await extension.worker().evaluate(() => Boolean(globalThis.testWorkerMarker))).toBe(false);
  expect(calls()).toBe(1);
  const options = await context.newPage();
  await options.goto(extension.url("options.html"));
  await options.evaluate(() => chrome.runtime.sendMessage({action: "clearCache"}));
  await page.reload();
  await chipsSettle(page, 1);
  expect(calls()).toBe(2);
});

test.describe("sentence marks and keyboard inspection", () => {
  test.use({nativeFixtureOptions: {
    model: {id: "sentence-fixture", ver: "1", calibration: "anagram-detector/1"},
    rules: [
      {contains: "Control", result: {bucket: 2, score: 1, probs: [0, 0, 1], sentenceLabels: [2, 2]}},
      {contains: "Affected", result: {bucket: 2, score: 1, probs: [0, 0, 1], sentenceLabels: [2, 2]}},
      {contains: "Human", result: {bucket: 0, score: 0, probs: [1, 0, 0], sentenceLabels: [0]}},
    ],
  }});
  test("an em dash keeps its underline and a human mark is keyboard accessible with one tab stop", async ({page, pages}) => {
    const paragraph = (tag, dash) => PARA(tag).slice(0, -1) + "!" + dash + "the librarian said.";
    pages.serve({"/keyboard-marks": PAGE("Passages", `<button id="before">Before</button><article><p>${paragraph("Control", " —")}</p><p>${paragraph("Affected", "—")}</p><p>${PARA("Human")}</p></article><button id="after">After</button>`)});
    await page.goto(pages.url("/keyboard-marks"));
    await chipsSettle(page, 3);
    const marks = () => page.evaluate(() => Array.from(CSS.highlights.values()).flatMap(h => [...h].map(r => r.toString())).join(" "));
    await expect.poll(marks).toContain("Affected");
    expect(await marks()).toContain("Control");
    const buttons = page.locator(".hit-area");
    await expect(page.locator(".hit-area[tabindex='0']")).toHaveCount(1);
    await page.locator("#before").focus();
    await page.keyboard.press("Tab");
    const selected = () => page.locator(".hit-area:focus");
    await expect(selected()).toHaveCount(1);
    const human = buttons.filter({visible: true}).and(page.getByRole("button", {name: /^Inspect passage: Human/}));
    for (let i = 0; i < 3 && !(await human.evaluate(el => el.matches(":focus"))); i++) await page.keyboard.press("ArrowDown");
    await expect(human).toBeFocused();
    await page.keyboard.press("Space");
    await expect(human).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByRole("group", {name: "Passage verdict"})).toContainText("½ AI-assisted");
    await page.keyboard.press("Escape");
    await expect(human).toBeFocused();
    await expect(human).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Tab");
    await expect(page.locator("#after")).toBeFocused();
  });
});
