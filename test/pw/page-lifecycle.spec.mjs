// Open shadow roots in the test build let these checks follow the same chip across
// appearance changes and real Chrome back/forward cache restores.
import { readFileSync } from "node:fs";
import { test, expect, BADGE_SEL, PAGE, PARA, chipsSettle, popupOver, stopReadingWorker } from "./kit.mjs";

const paragraph = tag => `<section><h2>Section ${tag}</h2><p id="${tag}">${PARA(tag)}</p></section>`;
const miss = contains => ({contains, result:{bucket:0, score:0, probs:[.25,.25,.25,.25], degraded:true}});
// Headless Chromium keeps background tabs visible. Send the same event to
// the extension's isolated world that changing tabs would in a window.
const hide = (page, extension, hidden) => extension.worker().evaluate(async ({url, hidden}) => {
  const [tab] = await chrome.tabs.query({url});
  await chrome.scripting.executeScript({
    target: {tabId: tab.id},
    func: hidden => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    }, args: [hidden],
  });
}, {url:page.url(), hidden});
const themes = page => page.locator(BADGE_SEL).evaluateAll(hosts => hosts.map(h => h.classList.contains("pg-dark")));
const palette = page => page.evaluate(() => {
  for (const sheet of document.adoptedStyleSheets) {
    const rules = sheet.cssRules[0]?.cssRules;
    if (rules?.[0]?.selectorText?.includes("anagram-")) return rules[0].style.textDecorationColor;
  }
  return null;
});

test("site theme changes recolor existing marks and a pinned card without scoring again", async ({ page, pages, nativeHost }) => {
  pages.serve({ "/themes": PAGE("Themes", `
    <style>
      body { transition: background-color 180ms; background: white; color: black }
      html[data-theme=night] body, .panel { background: #111; color: white }
    </style>
    <script>document.documentElement.dataset.theme = "night"</script>
    ${paragraph("first")}${paragraph("second")}`) });
  await page.goto(pages.url("/themes"));
  await chipsSettle(page, 2);
  const count = nativeHost.textMark();
  expect(await themes(page)).toEqual([true, true]);
  const dark = await palette(page);
  expect(dark).toBeTruthy();
  const first = page.locator("#first .hit-area");
  await first.click();
  const card = page.locator("#first .card");
  await expect(card).toBeVisible();
  const old = await card.elementHandle();
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
  await expect.poll(() => themes(page), {timeout: 3000}).toEqual([false, false]);
  await expect.poll(() => palette(page)).not.toBe(dark);
  await expect(card).toHaveCSS("background-color", "rgb(255, 255, 255)");
  expect(await old.evaluate(n => n.isConnected)).toBe(true);
  await page.evaluate(() => document.querySelector("#second").parentElement.classList.add("panel"));
  await expect.poll(() => themes(page), {timeout: 3000}).toEqual([false, true]);
  await page.evaluate(() => document.documentElement.dataset.theme = "night");
  await expect.poll(() => themes(page), {timeout: 3000}).toEqual([true, true]);
  await expect.poll(() => palette(page)).toBe(dark);
  await expect(card).toBeVisible();
  expect(nativeHost.textMark()).toBe(count);
});

test("the backdrop can depend on any attribute of a passage ancestor", async ({ page, pages, nativeHost }) => {
  pages.serve({ "/attributes": PAGE("Custom CSS", `<style>
    body { background: white }
    html[data-v="2"] body, [data-current="b"] { background: black }
    #panel[reversed] { background: white }
    </style><main id="panel" data-current="b">${paragraph("nested")}</main>${paragraph("outside")}`) });
  await page.goto(pages.url("/attributes"));
  await chipsSettle(page, 2);
  const mark = nativeHost.textMark();
  const chip = await page.locator("#nested .pill.scored").elementHandle();
  expect(await themes(page)).toEqual([true, false]);
  await page.locator("main").evaluate(el => el.removeAttribute("data-current"));
  await expect.poll(() => themes(page), {timeout: 2500}).toEqual([false, false]);
  await page.evaluate(() => document.documentElement.dataset.v = "2");
  await expect.poll(() => themes(page), {timeout: 2500}).toEqual([true, true]);
  await page.locator("main").evaluate(el => {
    for (let i = 0; i < 200; i++) el.dataset.counter = String(i);
    el.toggleAttribute("reversed");
  });
  await expect.poll(() => themes(page), {timeout: 2500}).toEqual([false, true]);
  expect(await chip.evaluate(el => el.isConnected)).toBe(true);
  expect(nativeHost.textMark()).toBe(mark);
});

test("a CSS-only theme control updates existing tags without changing an attribute", async ({page, pages, nativeHost}) => {
  pages.serve({"/theme-control": PAGE("Theme switch", `
    <style>
      article { color-scheme: light; color: light-dark(#111, white); background: light-dark(white, #111) }
      article:has(:checked) { color-scheme: dark }
    </style>
    <article><form><label><input type="checkbox" checked>Night</label><button type="reset">Reset</button></form>
      ${paragraph("inside")}</article>${paragraph("outside")}`)});
  await page.goto(pages.url("/theme-control"));
  await chipsSettle(page, 2);
  expect(await themes(page)).toEqual([true, false]);
  const count = nativeHost.textMark();
  await page.getByRole("checkbox").uncheck();
  await expect.poll(() => themes(page), {timeout: 2500}).toEqual([false, false]);
  await page.getByRole("button", {name: "Reset"}).click();
  await expect.poll(() => themes(page), {timeout: 2500}).toEqual([true, false]);
  expect(nativeHost.textMark()).toBe(count);
});

test("the palette follows the final frame of a site's background animation", async ({page, pages, nativeHost}) => {
  pages.serve({"/theme-animation": PAGE("Animated theme", `
    <style>
      @keyframes morning { from { background: #111 } to { background: white } }
      article { background: #111 }
      article.day { animation: morning 350ms both }
    </style>
    <article>${paragraph("animated")}</article>`)});
  await page.goto(pages.url("/theme-animation"));
  await chipsSettle(page, 1);
  expect(await themes(page)).toEqual([true]);
  const count = nativeHost.textMark();
  await page.locator("article").evaluate(el => el.classList.add("day"));
  await expect.poll(() => themes(page), {timeout: 2500}).toEqual([false]);
  expect(nativeHost.textMark()).toBe(count);
});

test("a faint tint follows the underlying page while stronger tints keep their own palette", async ({page, pages, nativeHost}) => {
  pages.serve({"/tinted": PAGE("Tinted cards", `
    <style>
      body { background: white }
      body.night { background: #151515; color: white }
      section { background: rgb(0 0 0 / 15%) }
      #white { background: rgb(255 255 255 / 15%) }
      #panel { background: oklch(0 0 0 / 85%); color: white }
      #paper { background: rgb(255 255 255 / 85%); color: black }
    </style>
    ${paragraph("black")}${paragraph("white")}${paragraph("panel")}${paragraph("paper")}`)});
  await page.goto(pages.url("/tinted"));
  await chipsSettle(page, 4);
  const count = nativeHost.textMark();
  expect(await themes(page)).toEqual([false, false, true, false]);
  await page.evaluate(() => document.body.classList.add("night"));
  await expect.poll(() => themes(page)).toEqual([true, true, true, false]);
  await page.evaluate(() => document.body.classList.remove("night"));
  await expect.poll(() => themes(page)).toEqual([false, false, true, false]);
  expect(nativeHost.textMark()).toBe(count);
});

test("deep transparent passages follow the canvas scheme and ignore a dark OS on white paper", async ({page, pages, nativeHost}) => {
  pages.serve({ "/system": PAGE("System", `<style>:root { color-scheme: light dark } #paper { background: white }</style>
     ${"<div>".repeat(12)}${paragraph("deep")}${"</div>".repeat(12)}
     <div id="paper">${paragraph("white")}</div>`) });
  await page.emulateMedia({colorScheme: "light"});
  await page.goto(pages.url("/system"));
  await chipsSettle(page, 2);
  const count = nativeHost.textMark();
  expect(await themes(page)).toEqual([false, false]);
  await page.emulateMedia({colorScheme: "dark"});
  await expect.poll(() => themes(page), {timeout: 3000}).toEqual([true, false]);
  await page.emulateMedia({colorScheme: "light"});
  await expect.poll(() => themes(page), {timeout: 3000}).toEqual([false, false]);
  expect(nativeHost.textMark()).toBe(count);
});

test("a site can restyle a shadow host or replace its stylesheet without replacing the marks", async ({ page, pages, nativeHost }) => {
  pages.serve({"/component": PAGE("Component", `
    <div id="island"></div>
    <script>
      const island = document.querySelector("#island");
      island.attachShadow({mode:"open"}).innerHTML = ${JSON.stringify(paragraph("inside"))};
      window.sheet = document.head.appendChild(document.createElement("style"));
      sheet.textContent = "body { background: white } #island[data-theme=night] { background: black }";
    </script>`) });
  await page.goto(pages.url("/component"));
  const chip = page.locator("#island .pill.scored");
  await expect(chip).toBeVisible();
  const count = nativeHost.textMark();
  const original = await chip.elementHandle();
  const dark = page.locator("#island .pg-dark");
  await page.locator("#island").evaluate(el => el.dataset.theme = "night");
  await expect(dark).toHaveCount(1, {timeout: 2500});
  await page.evaluate(() => { window.sheet.textContent = "body { background: white }"; });
  await expect(dark).toHaveCount(0, {timeout: 2500});
  // Changes within a component can finish a transition that the document
  // never hears. There is no concurrent page-wide refresh in these steps.
  await page.locator("#island").evaluate(el => {
    const style = document.createElement("style");
    style.textContent = "#inside {background: black; transition: background-color 180ms} #inside.paper {background: white}";
    el.shadowRoot.prepend(style);
  });
  await expect(dark).toHaveCount(1);
  await page.locator("#inside").evaluate(el => el.classList.add("paper"));
  await expect(dark).toHaveCount(0);
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
  expect(nativeHost.textMark()).toBe(count);
});

test("a nested site switch, moving the paragraph and a local stylesheet all update the same chip", async ({page, pages, nativeHost}) => {
  pages.serve({"/move": PAGE("Move", `<style>body {background:white} [data-mode=night] {background:black}</style>
    <main data-mode="night">${paragraph("text")}</main><section id="paper"></section>`)});
  await page.goto(pages.url("/move"));
  await chipsSettle(page, 1);
  const chip = await page.locator("#text .pill.scored").elementHandle();
  const mark = nativeHost.textMark();
  const dark = page.locator("#text .pg-dark");
  await expect(dark).toHaveCount(1);
  await page.locator("main").evaluate(el => el.removeAttribute("data-mode"));
  await expect(dark).toHaveCount(0);
  await page.locator("main").evaluate(el => el.dataset.mode = "night");
  await expect(dark).toHaveCount(1);
  await page.evaluate(() => document.querySelector("#paper").append(document.querySelector("#text")));
  await expect(dark).toHaveCount(0);
  await page.locator("#paper").evaluate(el => {
    const style = document.createElement("style");
    style.textContent = "#paper{background:black}";
    el.prepend(style);
  });
  await expect(dark).toHaveCount(1);
  await page.locator("#paper style").evaluate(style => style.textContent = "#paper{background:white}");
  await expect(dark).toHaveCount(0);
  expect(await chip.evaluate(el => el.isConnected)).toBe(true);
  expect(nativeHost.textMark()).toBe(mark);
});

test("Back after a full navigation uses saved scores without waking an idle detector", async ({ page, pages, extension, nativeHost }) => {
  pages.serve({
    "/read": PAGE("Read", `<a href="/away">Away</a>${paragraph("known")}
      <script>addEventListener("pageshow", e => document.body.dataset.restored = e.persisted)</script>`),
    "/away": PAGE("Away", "Away"),
  });
  await page.goto(pages.url("/read"));
  await expect(page.locator("#known .pill.scored")).toHaveCount(1);
  const mark = nativeHost.textMark();
  await page.getByRole("link", {name:"Away"}).click();
  await page.waitForURL(pages.url("/away"));
  const {component} = nativeHost.state();
  nativeHost.setState({component:{...component, state:"idle", runtime:{...component.runtime, state:"idle", active_id:null}}});
  const settings = await page.context().newPage();
  await settings.goto(extension.url("options.html"));
  const status = await settings.evaluate(() => chrome.runtime.sendMessage({action:"getBackendStatus", probe:true}));
  expect(status.active).toBe("idle");
  await settings.close();
  await page.goBack();
  await expect(page.locator("body")).toHaveAttribute("data-restored", "false");
  await expect(page.locator("#known .pill.scored")).toHaveCount(1);
  expect(nativeHost.textMark()).toBe(mark);
  expect(nativeHost.state().component.state).toBe("idle");
});

test("a hidden tab holds retries across a cache clear and drops edited or removed passages", async ({page, pages, nativeHost, extension, storage, tell}) => {
  // A flagged result stays on screen in both display modes.
  const flagged = {contains:"kept", result:{bucket:3, score:1, probs:[0,0,0,1], tokens:110}};
  nativeHost.setState({latency:[25,25], rules:[miss("RETRY-"), flagged]});
  pages.serve({"/edit": PAGE("Edits", ["kept","RETRY-late","RETRY-edited","RETRY-removed"].map(paragraph).join(""))});
  await page.goto(pages.url("/edit"));
  await expect(page.locator("#kept .pill.scored")).toBeAttached();
  await expect(page.locator(".pill.pending")).toHaveCount(3);
  await hide(page, extension, true);
  const mark = nativeHost.textMark();
  const saved = await page.locator("#kept .pill").elementHandle();
  await tell(page, {action:"cacheCleared"});
  await storage.set({displayMode:"flagged"});
  await expect(page.locator(".pill.pending")).toHaveCount(0);
  await page.evaluate(text => {
    document.querySelector("#RETRY-removed").remove();
    // A site can also rewrite a paragraph as soon as the tab returns,
    // before the debounced walk has seen the edit.
    document.addEventListener("visibilitychange", () => {
      document.querySelector("#RETRY-edited").textContent = text;
    }, {once:true});
  }, PARA("changed"));
  await page.waitForTimeout(1400); // past the first deadline while hidden
  expect(nativeHost.textsSince(mark)).toEqual([]);
  nativeHost.setState({rules:[]});
  await storage.set({displayMode:"all"});
  await hide(page, extension, false);
  await expect(page.locator(".pill.scored")).toHaveCount(3);
  expect(await saved.evaluate(p => p.isConnected)).toBe(true);
  expect(nativeHost.textsSince(mark).map(t => t.split(" ")[0]).sort()).toEqual(["RETRY-late", "changed"]);
  expect((await tell(page, {action:"getTabState", reportOffset:0})).report.counts).toMatchObject({read:3, unavailable:0, pending:0});
});

test("a deliberate engine Retry in another tab restarts passages waiting for a slower retry", async ({page, pages, nativeHost, extension, storage, tell}) => {
  await storage.set({debug:true});
  nativeHost.setState({rules:[miss("broken")]});
  pages.serve({"/retry": PAGE("Retry", `<main>${paragraph("known")}${paragraph("broken")}</main>`)});
  await page.goto(pages.url("/retry"));
  await expect(page.locator("#known .pill.scored")).toHaveCount(1);
  const tries = tag => nativeHost.textsSince().filter(text => text.includes(tag)).length;
  await expect.poll(() => tries("broken")).toBe(3);
  await expect(page.locator("#broken .pill:not(.pending) .num")).toHaveText("Will retry");
  // A separate failure stops dispatch. Both passages must recover when the
  // user has repaired the engine, including the one already in backoff.
  const settings = await page.context().newPage();
  await settings.goto(extension.url("options.html"));
  const probe = () => settings.evaluate(() => chrome.runtime.sendMessage({action:"getBackendStatus", probe:true}));
  const {component} = nativeHost.state();
  nativeHost.setState({component:{...component, state:"missing"}});
  expect((await probe()).active).toBe("down");
  await page.bringToFront();
  const paused = page.waitForEvent("console", {predicate: m => m.text().includes("dispatch paused"), timeout: 10_000});
  await page.locator("main").evaluate((main, html) => main.insertAdjacentHTML("beforeend", html), paragraph("offline"));
  await paused;
  await expect(page.locator("#offline .pill")).toHaveCount(0);
  expect((await tell(page, {action:"getTabState", reportOffset:0})).report.counts).toMatchObject({read:1, unavailable:1, pending:1});
  nativeHost.setState({component, rules:[]});
  expect((await probe()).active).toBe("server");
  await expect(page.locator("#offline .pill.scored")).toHaveCount(1);
  await expect(page.locator("#broken .pill.scored")).toHaveCount(1, {timeout: 3000});
  expect(tries("known")).toBe(1);
  expect(tries("broken")).toBe(4);
});

test.describe("Worker restart in a live document", () => {
  // Chrome also delivers the document port to the offscreen engine. Keep that
  // real second receiver alive while the fixture host supplies deterministic scores.
  test.beforeEach(async ({ extension }) => {
    await extension.worker().evaluate(() => chrome.offscreen.createDocument({
      url: "engine.html", reasons: ["WORKERS"], justification: "Keep the engine alive across a worker restart",
    }));
  });

  test("X timeline: Show more, Back and a recycled post survive idle workers", async ({ page, pages, extension, nativeHost }) => {
    // One scored post, one truncated post and a short reply. Use the site's flex
    // wrappers, inline text and own Show more link from the walker fixture.
    const timeline = readFileSync(new URL("../fixtures/x-timeline.html", import.meta.url), "utf8");
    pages.serve({ "/home": timeline.replace("</body>", `
      <script>
        const feed = document.querySelector('[aria-label^="Timeline:"]');
        const original = feed.cloneNode(true);
        const cell = name => original.querySelector('[data-voice=' + name + ']').closest('[data-testid=cellInnerDiv]').cloneNode(true);
        const home = () => feed.replaceChildren(cell("erin"), cell("judy"), cell("bob"));
        home();
        feed.onclick = e => {
          if (!e.target.closest('[data-testid=tweet-text-show-more-link]')) return;
          e.preventDefault();
          history.pushState({}, "", "/judy/status/1");
          const post = cell("judy"), reply = cell("bob");
          post.querySelector('[data-testid=tweet-text-show-more-link]').remove();
          post.querySelector('[data-voice=judy] span').append(" " + ${JSON.stringify(PARA("expanded"))});
          reply.querySelector('[data-voice=bob] span').textContent = ${JSON.stringify(PARA("reply"))};
          feed.replaceChildren(post, reply, cell("erin"));
        };
        onpopstate = home;
      </script></body>`) });
    await page.goto(pages.url("/home"));
    await expect(page.locator(".pill.scored")).toHaveCount(1);
    const more = page.getByRole("link", { name: "Show more" });
    await page.evaluate(selector => {
      // Catch even one frame of Unavailable, including on newly mounted posts.
      const check = () => {
        if ([...document.querySelectorAll(selector)].some(host => host.shadowRoot?.querySelector(".pill.band-unknown:not(.pending)")))
          window.sawFailure = true;
        window.watchMarks = requestAnimationFrame(check);
      };
      check();
    }, BADGE_SEL);
    const mark = nativeHost.textMark();
    await stopReadingWorker(page, extension);
    await more.click();
    await expect(page).toHaveURL(pages.url("/judy/status/1"));
    await expect(page.locator(".pill.scored")).toHaveCount(3);
    expect(await extension.worker().evaluate(() => Boolean(globalThis.priorWorker))).toBe(false);
    await page.goBack();
    await expect(more).toBeVisible();
    await expect(page.locator(".pill.scored")).toHaveCount(1);
    await stopReadingWorker(page, extension);
    await page.locator("[data-voice=bob] span").evaluate((span, text) => { span.textContent = text; }, PARA("recycled"));
    await expect(page.locator(".pill.scored")).toHaveCount(2);
    expect(await extension.worker().evaluate(() => Boolean(globalThis.priorWorker))).toBe(false);
    expect(await page.evaluate(() => {
      cancelAnimationFrame(window.watchMarks);
      return Boolean(window.sawFailure);
    })).toBe(false);
    const sent = nativeHost.textsSince(mark);
    expect(sent).toHaveLength(3);
    for (const label of ["expanded", "reply", "recycled"])
      expect(sent.some(text => text.includes(label + " paragraph"))).toBe(true);
  });

  test("returning to a hidden tab retries only unchanged failures", async ({page, pages, extension, nativeHost, tell}) => {
    nativeHost.setState({rules:[miss("missed-")]});
    pages.serve({"/asleep": PAGE("Overnight", ["known","missed-here","missed-edit","missed-gone"].map(paragraph).join(""))});
    await page.goto(pages.url("/asleep"));
    await expect(page.locator(".pill.band-unknown:not(.pending)")).toHaveCount(3);
    const saved = await page.locator("#known .pill.scored").elementHandle();
    const mark = nativeHost.textMark();
    await page.evaluate(text => {
      let away = false;
      document.addEventListener("visibilitychange", () => {
        if (!away) { away = true; return; }
        document.querySelector("#missed-edit").textContent = text;
        document.querySelector("#missed-gone").remove();
      });
    }, PARA("replacement"));
    await hide(page, extension, true);
    await stopReadingWorker(page, extension);
    nativeHost.setState({rules:[]});
    expect(nativeHost.textsSince(mark)).toEqual([]);
    await hide(page, extension, false);
    await expect(page.locator(".pill.scored")).toHaveCount(3, {timeout:5500});
    expect(await saved.evaluate(el => el.isConnected && el.classList.contains("scored"))).toBe(true);
    expect(nativeHost.textsSince(mark).sort()).toEqual([PARA("missed-here"), PARA("replacement")].sort());
    expect((await tell(page, {action:"getTabState", reportOffset:0})).report.counts).toMatchObject({read:3,pending:0,unavailable:0});
  });

  test("an open page keeps trying a prolonged failure without re-reading its neighbors", async ({page, pages, nativeHost}) => {
    nativeHost.setState({rules:[miss("prolonged")]});
    pages.serve({"/wait": PAGE("Wait", paragraph("done") + paragraph("prolonged"))});
    await page.goto(pages.url("/wait"));
    const failed = page.locator("#prolonged .pill.band-unknown:not(.pending)");
    await expect(failed).toHaveCount(1);
    const held = await failed.elementHandle();
    const known = await page.locator("#done .pill.scored").elementHandle();
    expect(nativeHost.textsSince().filter(t => t.includes("prolonged"))).toHaveLength(3);
    const mark = nativeHost.textMark();
    nativeHost.setState({rules:[]});
    await expect(page.locator("#prolonged .pill.scored")).toHaveCount(1, {timeout:21000});
    expect(await held.evaluate(el => el.isConnected && el.classList.contains("scored"))).toBe(true);
    expect(await known.evaluate(el => el.isConnected)).toBe(true);
    expect(nativeHost.textsSince(mark)).toEqual([PARA("prolonged")]);
  });

  test("toolbar Retry repairs a failed passage after the worker sleeps", async ({ page, pages, extension, nativeHost }) => {
    nativeHost.setState({rules: [miss("offline paragraph")]});
    pages.serve({ "/post": PAGE("Post", paragraph("read") + paragraph("offline")) });
    await page.goto(pages.url("/post"));
    await expect(page.locator("#offline .pill:not(.pending) .num")).toHaveText("Will retry");
    const known = await page.locator("#read .pill.scored").elementHandle();
    const mark = nativeHost.textMark();
    const popup = await popupOver(page);
    const retry = popup.getByRole("button", {name: "Retry", exact: true});
    await expect(retry).toBeVisible();
    nativeHost.setState({rules: []});
    await stopReadingWorker(page, extension);
    await retry.click();
    await expect(page.locator("#offline .pill.scored")).toHaveCount(1);
    expect(await known.evaluate(el => el.isConnected)).toBe(true);
    expect(nativeHost.textsSince(mark)).toEqual([PARA("offline")]);
  });
});

test.describe("Back while reading", () => {
  test.use({ launch: {ignoreDefaultArgs: ["--disable-back-forward-cache"]}, tracing: false });
  test("Back rechecks a passage after both quick retries were spent", async ({page, pages, nativeHost, extension}) => {
    nativeHost.setState({rules:[miss("unfinished")]});
    pages.serve({
      "/early": PAGE("Earlier", `<a href="/later">Next</a>${paragraph("success")}${paragraph("unfinished")}
        <script>addEventListener("pageshow", e => document.body.dataset.restored = e.persisted)</script>`),
      "/later": PAGE("Later", "Next page"),
    });
    await page.goto(pages.url("/early"));
    await expect(page.locator("#unfinished .pill.band-unknown:not(.pending)")).toHaveCount(1);
    await page.evaluate(sel => { window.original = document.querySelector("#success " + sel); }, BADGE_SEL);
    const mark = nativeHost.textMark();
    await page.getByRole("link", {name:"Next"}).click();
    await page.waitForURL(pages.url("/later"));
    await stopReadingWorker(page, extension);
    nativeHost.setState({rules:[]});
    await page.goBack({waitUntil:"commit"});
    await expect(page.locator("body")).toHaveAttribute("data-restored","true");
    await expect(page.locator(".pill.scored")).toHaveCount(2, {timeout:5500});
    expect(await page.evaluate(() => window.original.isConnected)).toBe(true);
    expect(nativeHost.textsSince(mark)).toEqual([PARA("unfinished")]);
  });

  test("Back resumes a scheduled retry without restarting the passage or its neighbors", async ({page, pages, nativeHost, tell}) => {
    nativeHost.setState({latency:[25,25], rules:[miss("waiting")]});
    pages.serve({
      "/read": PAGE("Reading", `<a href="/away">Next</a>${paragraph("answered")}${paragraph("waiting")}
        <script>addEventListener("pageshow", e => document.body.dataset.restored = e.persisted)</script>`),
      "/away": PAGE("Next", "Next page"),
    });
    await page.goto(pages.url("/read"));
    await expect(page.locator("#answered .pill.scored")).toBeAttached();
    await expect(page.locator("#waiting .pill.pending")).toBeAttached();
    await page.evaluate(sel => {
      window.chips = [...document.querySelectorAll(sel)];
      window.sawFailure = false;
      function check() {
        if (window.chips.some(el => el.shadowRoot.querySelector(".pill.band-unknown:not(.pending)"))) window.sawFailure = true;
        requestAnimationFrame(check);
      }
      check();
    }, BADGE_SEL);
    await page.getByRole("link", {name:"Next"}).click();
    await page.waitForURL(pages.url("/away"));
    await page.waitForTimeout(1300);
    expect(nativeHost.textsSince()).toHaveLength(2);
    nativeHost.setState({rules:[]});
    await page.goBack({waitUntil:"commit"});
    await expect(page.locator("body")).toHaveAttribute("data-restored","true");
    await expect(page.locator(".pill.scored")).toHaveCount(2);
    expect(await page.evaluate(() => window.chips.every(c => c.isConnected) && !window.sawFailure)).toBe(true);
    expect(nativeHost.textsSince().filter(t => t.includes("waiting paragraph"))).toHaveLength(2);
    expect((await tell(page, {action:"getTabState", reportOffset:0})).report.counts).toMatchObject({read:2, unavailable:0, pending:0});
  });

  test("Back distinguishes a failed permission read from access withdrawn while frozen", async ({page, pages, extension, nativeHost, tell, storage}) => {
    pages.serve({
      "/article": PAGE("Article", `<a href="/away">Away</a>${paragraph("restore")}
        <script>let n=0; addEventListener("pageshow", e => { if (e.persisted) document.body.dataset.restored = ++n; });</script>`),
      "/away": PAGE("Away", "Away"),
    });
    await page.goto(pages.url("/article"));
    await chipsSettle(page, 1);
    const count = nativeHost.textMark();
    for (const attempt of [1, 2]) {
      await page.getByRole("link", {name:"Away"}).click();
      await page.waitForURL(pages.url("/away"));
      // The automation build has a required host permission. Supply the
      // answers that the optional grant would give in a shipping build.
      await extension.worker().evaluate(n => {
        self.checkedRestore = false;
        chrome.permissions.getAll = async () => {
          self.checkedRestore = true;
          if (n === 1) throw new Error("temporarily unavailable");
          return {permissions: [], origins: []};
        };
      }, attempt);
      await page.goBack({waitUntil:"commit"});
      await expect(page.locator("body")).toHaveAttribute("data-restored", String(attempt));
      await expect.poll(() => extension.worker().evaluate(() => self.checkedRestore)).toBe(true);
      if (attempt === 1) await expect(page.locator(".pill.scored")).toHaveCount(1);
    }
    await expect(page.locator(BADGE_SEL)).toHaveCount(0);
    await storage.set({enabled:false});
    await storage.set({enabled:true});
    await expect.poll(async () => (await tell(page, {action:"getTabState"}))?.enabled).toBe(false);
    expect(nativeHost.textMark()).toBe(count);
  });

  test("repeated restores survive a stopped worker, an offline detector and a new paragraph", async ({ page, extension, pages, nativeHost }) => {
    pages.serve({
      "/read": PAGE("Read", `<a href="/away">Away</a><main>${paragraph("read")}</main>
        <script>let times = 0; addEventListener("pageshow", e => { if (e.persisted) document.body.dataset.returns = ++times; });</script>`),
      "/away": PAGE("Away", "Away"),
    });
    await page.goto(pages.url("/read"));
    await expect(page.locator(".pill.scored")).toHaveCount(1);
    await page.evaluate(() => { window.saved = document.querySelector('[data-anagram="host"]'); });
    await page.getByRole("link", {name:"Away"}).click();
    await page.waitForURL(pages.url("/away"));
    await nativeHost.close();
    await stopReadingWorker(page, extension);
    await page.goBack({waitUntil:"commit"});
    await expect(page.locator("body")).toHaveAttribute("data-returns", "1");
    await expect(page.locator("#read .pill.scored")).toHaveCount(1);
    expect(await page.evaluate(() => window.saved.isConnected)).toBe(true);
    await nativeHost.resume();
    await page.goForward({waitUntil:"commit"});
    await expect(page).toHaveURL(pages.url("/away"));
    await page.goBack({waitUntil:"commit"});
    await expect(page.locator("body")).toHaveAttribute("data-returns", "2");
    await page.locator("main").evaluate((main, html) => main.insertAdjacentHTML("beforeend", html), paragraph("fresh"));
    await expect(page.locator(".pill.scored")).toHaveCount(2);
    expect(await page.evaluate(() => window.saved.isConnected)).toBe(true);
    expect(await extension.worker().evaluate(() => Boolean(globalThis.priorWorker))).toBe(false);
    expect(nativeHost.textsSince().filter(t => t.includes("read paragraph"))).toHaveLength(1);
  });

  test("Back does not renew a one-page run on a disabled site", async ({ page, pages, storage, tell, nativeHost }) => {
    await storage.set({ enabled: false });
    pages.serve({
      "/once": PAGE("Read once", `<a href="/away">Away</a><main>${paragraph("once")}</main>
        <script>addEventListener("pageshow", e => document.body.dataset.restored = e.persisted)</script>`),
      "/away": PAGE("Away", "Away"),
    });
    await page.goto(pages.url("/once"));
    const enabled = async () => (await tell(page, {action: "getTabState"}))?.enabled;
    await expect.poll(enabled).toBe(false);
    await tell(page, {action:"analyzePage"});
    await expect(page.locator(".pill.scored")).toHaveCount(1);
    const mark = nativeHost.textMark();
    await page.getByRole("link", {name:"Away"}).click();
    await page.waitForURL(pages.url("/away"));
    await page.goBack({waitUntil:"commit"});
    await expect(page.locator("body")).toHaveAttribute("data-restored", "true");
    await expect.poll(enabled).toBe(false);
    await expect(page.locator(BADGE_SEL)).toHaveCount(0);
    expect(nativeHost.textMark()).toBe(mark);
  });

  test("Back uses reading and site preferences changed while the article was away", async ({page, pages, storage, tell, nativeHost}) => {
    nativeHost.setState({rules: [{contains: "human", result: {bucket: 0, probs: [1,0,0,0], score: 0, tokens: 110}}]});
    await storage.set({displayMode: "all"});
    pages.serve({
      "/article": PAGE("Read", `<a href="/away">Away</a>${paragraph("human")}
        <script>addEventListener("pageshow", e => document.body.dataset.restored = e.persisted)</script>`),
      "/away": PAGE("Away", "Away"),
    });
    await page.goto(pages.url("/article"));
    await expect(page.locator(".pill.band-human")).toHaveCount(1);
    const mark = nativeHost.textMark();
    const changeAway = async prefs => {
      await page.getByRole("link", {name:"Away"}).click();
      await page.waitForURL(pages.url("/away"));
      await storage.set(prefs);
      await page.goBack({waitUntil:"commit"});
      await expect(page.locator("body")).toHaveAttribute("data-restored", "true");
    };
    await changeAway({displayMode:"flagged"});
    await expect(page.locator(BADGE_SEL)).toHaveCount(0, {timeout: 3000});
    await expect.poll(async () => (await tell(page, {action:"getTabState"}))?.scored).toBe(1);
    await changeAway({displayMode:"all"});
    await expect(page.locator(".pill.band-human")).toHaveCount(1, {timeout: 3000});
    await changeAway({enabled:false});
    await expect.poll(async () => (await tell(page, {action:"getTabState"}))?.enabled).toBe(false);
    await expect(page.locator(BADGE_SEL)).toHaveCount(0);
    expect(nativeHost.textMark()).toBe(mark);
  });

  test("a cached document keeps finished scores and resumes an interrupted batch without flashing Unavailable", async ({page, pages, nativeHost}) => {
    pages.serve({
      "/article": PAGE("Article", `<a href="/next">Next</a><main>${paragraph("finished")}</main>
        <script>addEventListener("pageshow", e => document.body.dataset.restored = e.persisted)</script>`),
      "/next": PAGE("Next", "Next page"),
    });
    await page.goto(pages.url("/article"));
    await chipsSettle(page, 1);
    nativeHost.setState({latency:[4000,4000]});
    await page.locator("main").evaluate((main, html) => {
      window.original = main.querySelector('[data-anagram="host"]');
      main.insertAdjacentHTML("beforeend",html);
    }, paragraph("interrupted"));
    await expect(page.locator("#interrupted .pill.pending")).toBeAttached();
    await page.evaluate(() => {
      const pill = document.querySelector('#interrupted [data-anagram="host"]').shadowRoot.querySelector(".pill");
      window.sawFailure = false;
      new MutationObserver(() => {
        if (pill.matches(".band-unknown:not(.pending)")) window.sawFailure = true;
      }).observe(pill, {attributes:true,attributeFilter:["class"]});
    });
    await page.getByRole("link",{name:"Next"}).click();
    await page.waitForURL(pages.url("/next"));
    nativeHost.setState({latency:[50,50]});
    await page.goBack({waitUntil:"commit"});
    await expect(page.locator("body")).toHaveAttribute("data-restored","true");
    await expect(page.locator(".pill.scored")).toHaveCount(2);
    expect(await page.evaluate(() => ({same:window.original.isConnected, failed:window.sawFailure}))).toEqual({same:true, failed:false});
    expect(nativeHost.textsSince().filter(t => t.includes("finished paragraph"))).toHaveLength(1);
  });
});

test.describe("Sentence detector while a tab is away", () => {
  test.use({ nativeFixtureOptions: {
    model: { id: "fake-detector", ver: "test", calibration: "anagram-detector/1" },
    rules: [{ contains: "paragraph", result: {
      bucket: 2, probs: [0, 0, 1], score: 1, sentenceLabels: [2],
      lang: "en", lang_prob: 0.99, tokens: 110, truncated: false,
    } }],
  } });

  test("a background edit and a failed token count preserve a completed joint passage", async ({ page, pages, extension, nativeHost }) => {
    pages.serve({ "/feed": PAGE("Feed", `<main><p>These words need the next paragraph for context.</p><p id="known">${PARA("SAVED")}</p></main>`) });
    await page.goto(pages.url("/feed"));
    const known = page.locator("#known .pill.scored");
    await expect(known).toBeAttached();
    const original = await known.elementHandle();
    expect(nativeHost.textsSince()[0]).toContain("\n\n");
    const mark = nativeHost.textMark();

    // A cold worker may have no saved scores. Clear them without disturbing live marks.
    const options = await page.context().newPage();
    await options.goto(extension.url("options.html"));
    expect(await options.evaluate(() => chrome.runtime.sendMessage({action:"clearCache"}))).toEqual({ok:true});
    await options.close();
    await hide(page, extension, true);
    const ready = nativeHost.state().component;
    nativeHost.setState({component:{...ready, state:"missing"}});
    const requests = nativeHost.requests().length;
    await page.locator("main").evaluate((main, html) => main.insertAdjacentHTML("beforeend", html), paragraph("new").replace('<p id=', '<p>Another short introduction.</p><p id='));
    await page.waitForTimeout(800); // allow the debounced mutation drain while the document is hidden
    expect(nativeHost.textMark()).toBe(mark);
    await hide(page, extension, false);
    await expect.poll(() => nativeHost.requests().slice(requests).some(r => r.op === "tokens")).toBe(true);
    await expect(known).toBeAttached({timeout: 1500});
    expect(await original.evaluate(e => e.isConnected)).toBe(true);
    nativeHost.setState({component:ready});
    await expect(page.locator("#new .pill.scored")).toBeAttached();
    expect(await original.evaluate(e => e.isConnected)).toBe(true);
    expect(nativeHost.textsSince(mark).filter(t => t.includes("SAVED"))).toEqual([]);
  });
});

test.describe("Score labels on a fresh profile", () => {
  test.use({ launch: { initialDisplayMode: null } });

  test("only flagged passages get labels until the reader opts into every paragraph", async ({ page, pages, nativeHost, storage, tell }) => {
    nativeHost.setState({ rules: [
      { contains: "original paragraph", result: { bucket: 0, score: 0, probs: [1, 0, 0, 0], tokens: 110 } },
      { contains: "generated paragraph", result: { bucket: 3, score: 1, probs: [0, 0, 0, 1], tokens: 110 } },
    ] });
    pages.serve({ "/labels": PAGE("Labels", paragraph("original") + paragraph("generated")) });
    await page.goto(pages.url("/labels"));
    await expect.poll(async () => {
      const tab = await tell(page, { action: "getTabState", reportOffset: 0 });
      return tab?.report.counts;
    }).toMatchObject({ read: 2, pending: 0, unavailable: 0 });
    await expect(page.locator("#generated .pill.scored")).toHaveCount(1);
    await expect(page.locator("#original " + BADGE_SEL)).toHaveCount(0);
    expect(await storage.get(["displayMode"])).toEqual({});
    const mark = nativeHost.textMark();
    await storage.set({ displayMode: "all" });
    await expect(page.locator(".pill.scored")).toHaveCount(2);
    expect(nativeHost.textsSince(mark)).toEqual([]);
    await page.reload();
    await expect(page.locator(".pill.scored")).toHaveCount(2);
  });
});
