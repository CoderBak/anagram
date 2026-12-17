// Optional measurements for test/inbrowser.mjs --real --measure-scans. The model is already
// warm. Every measured request uses fresh text so the verdict cache cannot answer it.
import assert from "node:assert/strict";
import release from "../../anagramd/detector-release.json" with { type: "json" };
import { serveHtml } from "../harness.mjs";
import { performance } from "node:perf_hooks";
import { readFileSync } from "node:fs";

// Reuse prose from the reader fixtures. Repeating one paragraph dozens of times
// triggers the repetition filter before inference can start.
const passage = "We spent the morning measuring the flow of the river at the old stone bridge. " +
  "After lunch the team walked upstream to compare the readings with observations from the previous week. " +
  "The rain had stopped overnight, yet the water was moving faster than it had on Friday. " +
  "We carried our equipment back across the fields and agreed to return at first light.";

async function benchmarkText(page) {
  const fixtures = ["news-article", "wordpress-comments", "reddit-thread", "discourse-thread", "recipe-faq"];
  return page.evaluate(pages => pages.flatMap(html => {
    const template = document.createElement("template");
    template.innerHTML = html;
    return [...template.content.querySelectorAll("p")].map(p => p.textContent);
  }).join(" ").replace(/\s+/g, " ").trim(), fixtures.map(name =>
    readFileSync(new URL(`../fixtures/${name}.html`, import.meta.url), "utf8")));
}

// Find a window boundary using the installed tokenizer. The score operation
// independently reports the number of tokens actually sent through inference.
async function atBoundary({ page, session }, long) {
  const count = text => page.evaluate(async ({ text, session }) => {
    const { counts } = await chrome.runtime.sendMessage({ action: "countTokens", session, texts: [text] });
    return { tokens: counts.alone[0], window: counts.window };
  }, { text, session });
  const words = long.split(" ");
  const { window, tokens } = await count(long);
  assert(tokens > window, "The long sample must span multiple windows");
  let low = 0, high = words.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    const n = (await count(words.slice(0, mid).join(" "))).tokens;
    if (n <= window) low = mid;
    else high = mid;
  }
  const prefix = words.slice(0, low).join(" ");
  const gap = window - (await count(prefix)).tokens;
  const sample = prefix + " and".repeat(gap);
  return { window, sample };
}

async function documentSession(context, url) {
  const page = await context.newPage();
  try {
    await page.goto(url);
    const session = await page.evaluate(async () => {
      const id = crypto.randomUUID();
      const port = chrome.runtime.connect({ name: "anagram-document" });
      window.scanBenchmarkPort = port;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Document session timed out")), 10000);
        port.onDisconnect.addListener(() => { clearTimeout(timer); reject(new Error("Document session closed")); });
        port.onMessage.addListener(message => {
          if (message.session === id) { clearTimeout(timer); resolve(); }
        });
        port.postMessage({ session: id });
      });
      return id;
    });
    return { page, session };
  } catch (error) {
    await page.close();
    throw error;
  }
}

async function score({ page, session }, text, priority = "viewport", withLabels = false) {
  const began = performance.now();
  const result = await page.evaluate(async ({ session, text, priority }) => {
    const reply = await chrome.runtime.sendMessage({
      action: "scoreBatch", session,
      req: { v: "3.0", session, priority, blocks: [{ id: crypto.randomUUID(), text }] },
    });
    const first = reply?.results?.[0];
    if (!first?.tokens || !Number.isFinite(first.score) || first.degraded || first.insufficient)
      throw new Error("The model did not score the benchmark passage");
    return { tokens: first.tokens, score: first.score, sentenceLabels: first.sentenceLabels };
  }, { session, text, priority });
  if (!withLabels) delete result.sentenceLabels;
  return { ...result, ms: Math.round(performance.now() - began) };
}

export async function measureScanLatency(context, extensionId, runtime, model) {
  const url = `chrome-extension://${extensionId}/paste.html`;
  const current = await documentSession(context, url);
  try {
    const short = await score(current, passage);
    const long = await benchmarkText(current.page);
    const control = await score(current, long + " The observer recorded measurement 1. Another note.");
    const delayMs = Math.min(450, Math.max(10, Math.floor(control.ms / 12)));
    const replacements = [];
    for (const reading of [1, 9, 17]) {
      const previous = await documentSession(context, url);
      let finished = false;
      const pending = score(previous, long + ` The observer recorded measurement ${reading}.`)
        .then(() => { finished = true; }, error => error);
      try {
        await new Promise(resolve => setTimeout(resolve, delayMs));
        const alreadyFinished = finished;
        const began = performance.now();
        await previous.page.close();
        const measured = await score(current, passage + ` The recorder wrote down reading ${replacements.length}.`);
        const ms = Math.round(performance.now() - began);
        const error = await pending;
        if (error && !/closed|destroyed/i.test(error.message)) throw error;
        replacements.push({ ...measured, ms, oldScanFinishedBeforeClose: alreadyFinished });
      } finally { if (!previous.page.isClosed()) await previous.page.close(); }
    }
    const simultaneous = [];
    const other = await documentSession(context, url);
    try {
      for (const reading of [21, 22, 23]) {
        let finished = false;
        const input = long + ` The observer checked reading ${reading} before lunch.`;
        const background = score(other, input, "background").then(result => { finished = true; return result; });
        await new Promise(resolve => setTimeout(resolve, delayMs));
        const visible = await score(current, passage + ` The recorder checked reading ${reading}.`);
        const beforeBackground = !finished;
        const resumed = await background;
        assert(beforeBackground, "The visible scan waited for the entire background passage");
        simultaneous.push({ visible, resumed });
      }
    } finally { await other.page.close(); }

    assert(replacements.some(r => !r.oldScanFinishedBeforeClose), "No scan was interrupted by closing its tab");
    if (release.release === "2026-11-14-400m-research" && model.ver.startsWith(release.revision)) {
      // Independent PyTorch reference for the bundled November 14 model only.
      const sentence = "At station 0 the team recorded the river level and the wind speed for the survey. " +
        "The observer checked the reading twice and left a note for the crew returning from the stone bridge after lunch.";
      const sample = Array.from({ length: 14 }, (_, i) => sentence + ` This was visit ${i}.`).join(" ").split(" ").slice(0, 477).join(" ");
      for (const text of [sample, sample + " river"]) {
        const reference = await score(current, text, "viewport", true);
        const expected = text === sample ? 0.9163038219641993 : 0.9165057915057915;
        assert(Math.abs(reference.score - expected) < 1e-10, "Score differs from the pinned detector");
        assert.deepEqual(reference.sentenceLabels, [...Array(3).fill(0), ...Array(33).fill(2)]);
      }
    }
    const { window, sample } = await atBoundary(current, long);
    const boundary = [];
    for (const text of [sample, sample + " river"]) {
      const reference = await score(current, text);
      const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
      const server = await serveHtml({ "/": `<!doctype html><html lang="en"><title>Window boundary</title><article><p id="sample">${escaped}</p></article></html>` });
      const webpage = await context.newPage();
      const paste = await context.newPage();
      try {
        await paste.goto(url);
        await paste.fill("#text", text);
        await paste.locator("#analyze").click();
        await paste.locator("#score:visible").waitFor({ timeout: 60000 });
        const shown = Number(await paste.locator("#score").innerText());
        assert.equal(shown, Number(reference.score.toFixed(2)), "Paste and direct paragraph scores differ");
        await webpage.goto(server.url("/"));
        const number = webpage.locator("#sample .pill:not(.pending) .num").first();
        await number.waitFor({ timeout: 60000 });
        const badge = Number(await number.innerText());
        assert.equal(badge, shown, "The webpage badge and Paste scores differ");
        boundary.push({ tokens: reference.tokens, score: reference.score, ms: reference.ms, shown, badge });
      } finally { await webpage.close(); await paste.close(); await server.close(); }
    }
    assert.deepEqual(boundary.map(p => p.tokens), [window, window + 1]);
    return { simultaneous, boundary, browser: context.browser()?.version(), platform: process.platform, runtime, model, delayMs, short, control, replacements };
  } finally { await current.page.close(); }
}
