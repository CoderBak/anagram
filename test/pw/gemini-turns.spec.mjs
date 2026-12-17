// Gemini's reply structure matches the captured markup in test/unit.mjs. A delayed
// score lets the next turn arrive while Anagram is still reading the previous one.
import { test, expect, BADGE_SEL, PAGE } from "./kit.mjs";

const prose = "At the town library the morning staff turn on the reading lamps and open the doors to the garden. Several neighbors have brought books to exchange and a student is collecting interviews for a history project. After breakfast the volunteers make room for another shelf beside the window and write the new titles in their ledger.";
test.use({
  nativeFixtureOptions: {
    model: { id: "chat-fixture", ver: "1", calibration: "anagram-detector/1" },
    rules: [
      { contains: "Mismatched reply", result: { bucket: 0, score: 0, probs: [.25, .25, .25, .25], degraded: true } },
      {
        contains: "Library reply",
        delayMs: 600,
        result: { bucket: 2, score: 1, probs: [0, 0, 1], sentenceLabels: [2, 2, 2], tokens: 120, lang: "en", lang_prob: .99 },
      },
    ],
  },
});

test("a granted canvas-only page loads the reader when the first chat passage arrives", async ({page, pages, extension}) => {
  pages.serve({"/empty-chat": PAGE("Conversation", '<canvas></canvas><button>Play</button><main id="conversation"></main>')});
  const url = pages.url("/empty-chat");
  await page.goto(url);
  const flags = () => extension.sw.evaluate(async url => {
    const [tab] = await chrome.tabs.query({url});
    const [result] = await chrome.scripting.executeScript({target: {tabId: tab.id},
      func: () => [!!window.__anagramFrame, !!window.__anagramContentScript]});
    return result.result;
  }, url);
  await expect.poll(flags).toEqual([true, false]);
  await page.locator("main").evaluate((main, text) => {
    const p = document.createElement("p");
    p.textContent = text;
    main.append(p);
  }, "Library reply one. " + prose);
  await expect(page.locator(BADGE_SEL + " .pill.scored")).toHaveCount(1);
  expect(await flags()).toEqual([true, true]);
});

test("later streamed Gemini turns settle in a scrolling conversation with an active editor", async ({ page, pages, nativeHost }) => {
  const turn = (number, text) => `<div class="conversation-container">
    <user-query>Tell me more about library ${number}.</user-query>
    <model-response><message-content><div class="markdown markdown-main-panel" id="reply${number}" aria-live="polite"><p>${text}</p></div></message-content></model-response>
  </div>`;
  pages.serve({ "/app": PAGE("Conversation", `<main>
    <div id="xap-skip-link-target" class="main-content" style="height:260px;overflow:auto">${turn(1, "Library reply one. " + prose)}</div>
    <div contenteditable="true" role="textbox" id="draft"><p></p></div>
  </main>`) });
  await page.goto(pages.url("/app"));
  const settled = number => page.locator(`#reply${number} ${BADGE_SEL} .pill.scored`);
  await expect(settled(1)).toHaveCount(1);

  const laterTurns = [2, 3, 4, 5];
  await page.evaluate(async ({ turns, prose }) => {
    const pane = document.querySelector(".main-content");
    const draft = document.querySelector("#draft p");
    for (const { number, html } of turns) {
      pane.insertAdjacentHTML("beforeend", html);
      const message = document.querySelector("#reply" + number);
      for (let count = 1; count <= 6; count++) {
        // The page redraws its Markdown while the user edits their next message.
        message.innerHTML = Array.from({ length: count }, (_, index) =>
          `<p>Library reply ${number} paragraph ${index}. ${prose}</p>`).join("");
        draft.textContent = "UNSENT DRAFT " + prose + " ".repeat(count);
        pane.scrollTop = pane.scrollHeight;
        await new Promise(resolve => setTimeout(resolve, 95));
      }
    }
  }, { turns: laterTurns.map(number => ({ number, html: turn(number, "") })), prose });
  for (const number of laterTurns) await expect(settled(number)).not.toHaveCount(0, { timeout: 15_000 });

  // Gemini can keep the page's text nodes when it finalizes Markdown, while
  // replacing their siblings. Restoring the mark must not use another model request.
  const first = page.locator("#reply1 p");
  const firstScores = () => nativeHost.textsSince().filter(text => text.startsWith("Library reply one.")).length;
  const before = firstScores();
  await first.evaluate(p => p.replaceChildren(...[...p.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)));
  await expect(settled(1)).toHaveCount(1, { timeout: 5_000 });
  expect(firstScores()).toBe(before);

  await first.evaluate(p => { p.contentEditable = "true"; });
  await expect(settled(1)).toHaveCount(0);
  await first.evaluate((p, text) => { p.textContent = text; }, "UNSENT DRAFT " + prose);
  await first.evaluate((p, text) => {
    p.textContent = text;
    p.contentEditable = "false";
  }, "Library reply edited. " + prose);
  await expect(settled(1)).toHaveCount(1);
  expect(nativeHost.textsSince().some(text => text.includes("UNSENT DRAFT"))).toBe(false);
});

test("a malformed score backs off while a later reply still finishes", async ({ page, pages, nativeHost }) => {
  pages.serve({ "/app": PAGE("Conversation", `<main><model-response><p>Mismatched reply. ${prose}</p></model-response></main>`) });
  await page.goto(pages.url("/app"));
  const attempts = () => nativeHost.textsSince().filter(text => text.startsWith("Mismatched reply.")).length;
  await expect.poll(attempts, { timeout: 12_000 }).toBe(3);
  await page.evaluate(text => {
    const reply = document.createElement("model-response");
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    reply.append(paragraph);
    document.querySelector("main").append(reply);
  }, "Library reply after failure. " + prose);
  await expect(page.locator("model-response").last().locator(".pill.scored")).toBeVisible();
  // Allow a further retry interval, including any healthy status probes.
  await page.waitForTimeout(1800);
  expect(attempts()).toBe(3);
  const failed = page.locator("model-response").first();
  await failed.locator(".pill.band-unknown:not(.pending)").click();
  const card = failed.locator(".card:popover-open");
  await expect(card.locator(".head .verdict")).toHaveText("Will retry");
  await expect(card.getByRole("button", { name: "Copy text" })).toBeVisible();
  await expect(card.locator(".big, .dist")).toHaveCount(0);
  await expect(card.locator(".foot")).toHaveText("Anagram will try again automatically. To try now, choose Retry in the toolbar menu.");
});
