// The engine takes longer than the UI's edit cadence. Time the last change to its own
// settled score, including capture, queueing, inference and rendering.
import { test, expect, BADGE_SEL, PAGE, stopReadingWorker } from "./kit.mjs";

const passMs = 1200;
const prose = "The council asked its librarian to keep a ledger of the books requested by readers. Each morning the staff reviewed the entries and checked which titles were already on order. A student researching the old railway found that the county archive still held a timetable from the last summer of passenger service.";
const result = (high) => ({
  bucket: high ? 2 : 0, probs: high ? [0, 0, 1] : [1, 0, 0], score: high ? 1 : 0,
  sentenceLabels: Array(4).fill(high ? 2 : 0), tokens: 79, lang: "en", lang_prob: 0.99, truncated: false,
});

// No website-specific markup. An article, a live status and a separate draft.
const replyPage = body => PAGE("Conversation", `<main style="height:460px;overflow:auto">
  <article id="answer">${body}</article><time>1 minute ago</time>
  </main><div contenteditable="true" role="textbox"><p></p></div>`);

test.use({ tracing: false, nativeFixtureOptions: {
  interleavesPasses: true, model: { id: "stream-test", ver: "1", calibration: "anagram-detector/1" },
  rules: [
    { contains: "Ledger revision 12.", delayMs: passMs, result: result(true) },
    { contains: "Ledger revision", delayMs: passMs, result: result(false) },
  ],
} });

test.describe("Live Markdown", () => {
  test.use({ nativeFixtureOptions: {
    interleavesPasses: true, model: { id: "live", ver: "1", calibration: "anagram-detector/1" },
    rules: [
      { contains: "last stop.", result: result(true) },
      { contains: "Slow draft", delayMs: passMs, result: result(false) },
      { contains: "", result: result(false) },
    ],
  } });

  for (const edit of ["inline spans", "text", "replace paragraph", "redraw siblings", "remove and append"]) {
    test(`no score in the middle of a growing answer — ${edit}`, async ({page, pages, nativeHost, tell}) => {
      const liveBody = edit === "redraw siblings" ? '<section><h2>Route</h2><p id="live"></p></section>' : '<p id="live"></p>';
      pages.serve({"/chat":replyPage(`<p id="done">Earlier. ${prose}</p>${liveBody}`)});
      await page.goto(pages.url("/chat"));
      await expect(page.locator("#done " + BADGE_SEL + " .scored")).toHaveCount(1);
      const finished = await page.locator("#done " + BADGE_SEL).elementHandle();
      const prefix = "Route update. " + prose;
      const end = " The council has asked the archivist to check the full spelling of the village at the last stop.";
      const early = await page.evaluate(async ({edit, prefix, end, sel}) => {
        const answer = document.getElementById("answer");
        const editor = document.querySelector("[contenteditable] p");
        let seen = false;
        const observer = new MutationObserver(() => {
          seen ||= !!document.querySelector("#live " + sel);
        });
        observer.observe(answer, {childList:true, subtree:true});
        document.getElementById("live").textContent = prefix;
        for (let i = 0; i < end.length; i += 6) {
          const p = document.getElementById("live");
          const chunk = end.slice(i, i + 6);
          if (edit === "inline spans") {
            const span = document.createElement(i % 12 ? "strong" : "span");
            span.textContent = chunk;
            p.append(span);
          } else if (edit === "text") p.firstChild.appendData(chunk);
          else {
            const next = document.createElement("p");
            next.id = "live";
            next.textContent = prefix + end.slice(0, i + 6);
            if (edit === "redraw siblings") {
              p.parentElement.replaceChildren(p.previousElementSibling.cloneNode(true), next);
            } else if (edit === "remove and append") {
              p.remove();
              answer.append(next);
            } else p.replaceWith(next);
          }
          if (i === 12) history.replaceState({}, "", "/c/new-chat");
          document.querySelector("time").textContent = i + " minutes ago";
          editor.textContent = "Private unsent note. " + prefix + i;
          await new Promise(resolve => setTimeout(resolve, i === 24 ? 530 : 100));
        }
        observer.disconnect();
        return seen;
      }, {edit, prefix, end, sel: BADGE_SEL});
      const live = page.locator("#live " + BADGE_SEL);
      await expect(live.locator(".num")).toHaveText("1.0");
      expect(await page.locator("#live").evaluate(p => p.textContent)).toBe(prefix + end);
      expect(await live.evaluate(el => !el.nextSibling)).toBe(true);
      expect(await finished.evaluate(el => el.isConnected)).toBe(true);
      expect((await tell(page,{action:"getTabState",reportOffset:0})).report.counts).toMatchObject({read:2,pending:0,unavailable:0});
      expect(nativeHost.textsSince()).toEqual(["Earlier. " + prose, prefix + end]);
      expect(early).toBe(false);
    });
  }

  test("unmarked live blocks settle independently of a continuously updated neighbour", async ({page, pages, nativeHost}) => {
    pages.serve({"/bulletin": PAGE("Bulletin", `<main><p id="ready">Earlier. ${prose}</p>
      <section></section><blockquote></blockquote><live-copy style="display:block"></live-copy>
      <dl><dt>Departure</dt><dd></dd></dl><aside role="status"></aside></main>`)});
    await page.goto(pages.url("/bulletin"));
    await expect(page.locator("#ready .scored")).toHaveCount(1);
    const expected = await page.evaluate(async body => {
      const blocks = [...document.querySelectorAll("section,blockquote,live-copy,dd")];
      const lines = blocks.map((_, i) => "Notice " + i + ". " + body);
      for (let i = 0; i < 20; ++i) {
        blocks.forEach((el, k) => {
          lines[k] += " station " + i;
          if (k % 2 || !i) el.textContent = lines[k];
          else el.firstChild.data = lines[k];
        });
        document.querySelector("aside").textContent = String(i);
        await new Promise(resolve => setTimeout(resolve, 95));
      }
      return lines;
    }, prose);
    await expect(page.locator("section .scored,blockquote .scored,live-copy .scored,dd .scored")).toHaveCount(4);
    expect(nativeHost.textsSince().filter(t => t.startsWith("Notice ")).sort()).toEqual(expected.sort());
  });

  test("a delayed result cannot land on newer text while another paragraph finishes", async ({page, pages, nativeHost}) => {
    pages.serve({"/chat":replyPage(`<p id="live">Slow draft. ${prose}</p>`)});
    await page.goto(pages.url("/chat"));
    await expect.poll(() => nativeHost.textsSince().length).toBe(1);
    const seen = await page.evaluate(async ({sel, prose}) => {
      const p = document.getElementById("live");
      const other = document.createElement("p");
      other.id = "other";
      other.textContent = "The schedule. " + prose;
      p.before(other);
      let stale = false, earlier = false;
      p.firstChild.data = "New draft. " + prose;
      for (let i = 0; i < 22; i++) {
        p.firstChild.appendData(" route " + i);
        await new Promise(resolve => setTimeout(resolve, 105));
        stale ||= !!p.querySelector(sel);
        earlier ||= !!other.querySelector(sel)?.shadowRoot.querySelector(".scored");
      }
      p.firstChild.appendData(" last stop.");
      return {stale, earlier};
    }, {sel:BADGE_SEL, prose});
    await expect(page.locator("#live " + BADGE_SEL + " .num")).toHaveText("1.0");
    expect(seen).toEqual({stale:false, earlier:true});
    expect(nativeHost.textsSince().filter(t => t.startsWith("New draft."))).toHaveLength(1);
  });

  test("a busy live region can pause without publishing a partial result", async ({page, pages, nativeHost}) => {
    pages.serve({"/chat":replyPage('<p id="live"></p>')});
    await page.goto(pages.url("/chat"));
    const text = "Delayed connection. " + prose;
    await page.locator("#answer").evaluate((answer, text) => {
      answer.setAttribute("aria-busy", "true");
      answer.querySelector("p").textContent = text;
    }, text);
    await page.waitForTimeout(1700);
    expect(nativeHost.textsSince()).toEqual([]);
    await page.locator("#answer").evaluate(answer => {
      answer.querySelector("p").firstChild.appendData(" last stop.");
      answer.setAttribute("aria-busy", "false");
    });
    await expect(page.locator("#live .num")).toHaveText("1.0");
    expect(nativeHost.textsSince()).toEqual([text + " last stop."]);
  });

  test("a busy tail followed by controls waits even inside a shadow tree", async ({page, pages, nativeHost}) => {
    const text = "In progress. " + prose;
    pages.serve({"/bulletin": PAGE("Updates", `<news-view><template shadowrootmode="open">
      <section aria-busy="true"><p id="done">Finished. ${prose}</p><p id="live">${text}</p>
      <span role="status">Working</span><button>Cancel</button></section></template></news-view>`)});
    await page.goto(pages.url("/bulletin"));
    await expect(page.locator("#done .scored")).toHaveCount(1);
    await page.waitForTimeout(1200);
    expect(nativeHost.textsSince()).toEqual(["Finished. " + prose]);
    await page.locator("#live").evaluate(p => {
      p.firstChild.appendData(" last stop.");
      p.parentElement.setAttribute("aria-busy", "false");
    });
    await expect(page.locator("#live .num")).toHaveText("1.0");
    expect(nativeHost.textsSince()).toEqual(["Finished. " + prose, text + " last stop."]);
  });

  for (const scenario of ["inserted article", "shadow host"]) {
    test(`only the unfinished tail waits in a busy region (${scenario})`, async ({page, pages, nativeHost}) => {
      const body = `<p id="early">Earlier. ${prose}</p><p id="tail">Partial. ${prose}</p><button>Stop</button>`;
      const shadow = scenario === "shadow host";
      pages.serve({"/live": replyPage(shadow
        ? `<live-update aria-busy="true"><template shadowrootmode="open">${body}</template></live-update>`
        : `<p id="first">Before. ${prose}</p>`)});
      await page.goto(pages.url("/live"));
      if (!shadow) {
        await expect(page.locator("#first .scored")).toHaveCount(1);
        await page.locator("#answer").evaluate((el, body) => {
          const section = document.createElement("section");
          section.setAttribute("aria-busy", "true");
          section.innerHTML = body;
          el.append(section);
        }, body);
      }
      await expect(page.locator("#early .scored")).toHaveCount(1, {timeout: 3500});
      await page.waitForTimeout(1200);
      expect(nativeHost.textsSince().some(t => t.startsWith("Partial."))).toBe(false);
      await page.locator("[aria-busy]").evaluate(el => el.removeAttribute("aria-busy"));
      await expect(page.locator("#tail .scored")).toHaveCount(1, {timeout: 3000});
      expect(nativeHost.textsSince().filter(t => t.startsWith("Partial."))).toEqual(["Partial. " + prose]);
    });
  }

  test("an initially busy region keeps earlier paragraphs readable and cannot defer its tail forever", async ({page, pages, nativeHost}) => {
    const text = "Still growing. " + prose;
    pages.serve({"/chat":replyPage(`<div aria-busy="true"><p id="done">Finished. ${prose}</p><p id="live">${text}</p></div>`)});
    await page.goto(pages.url("/chat"));
    await expect(page.locator("#done .scored")).toHaveCount(1);
    const requests = () => nativeHost.textsSince().filter(t => t.startsWith("Still growing."));
    expect(requests()).toEqual([]);
    await page.locator("#live").evaluate(p => p.firstChild.appendData(" last stop."));
    // Some renderers keep the indicator after the network stream has closed.
    await expect(page.locator("#live .num")).toHaveText("1.0", {timeout:9000});
    expect(requests()).toEqual([text + " last stop."]);
  });

  test("a Markdown cursor and whitespace beside a completed paragraph leave its mark in place", async ({page, pages, nativeHost}) => {
    pages.serve({"/chat":replyPage(`<p id="done">Finished. ${prose}</p>`)});
    await page.goto(pages.url("/chat"));
    await expect(page.locator("#done .scored")).toHaveCount(1);
    const mark = await page.locator("#done " + BADGE_SEL).elementHandle();
    await page.locator("#answer").evaluate(answer => {
      answer.append("\n", document.createElement("span"));
    });
    await page.waitForTimeout(400);
    expect(await mark.evaluate(el => el.isConnected)).toBe(true);
    expect(nativeHost.textsSince()).toHaveLength(1);
  });

  test("replacing just the text node after a pause retires the old mark before the next frame", async ({page, pages, nativeHost}) => {
    pages.serve({"/chat":replyPage(`<p id="live">${prose}</p>`)});
    await page.goto(pages.url("/chat"));
    await expect(page.locator("#live .scored")).toHaveCount(1);
    const retained = await page.locator("#live").evaluate(async (p, sel) => {
      const mark = p.querySelector(sel);
      p.firstChild.replaceWith(document.createTextNode(p.firstChild.data + " last stop."));
      await new Promise(resolve => requestAnimationFrame(resolve));
      return mark.isConnected;
    }, BADGE_SEL);
    expect(retained).toBe(false);
    await expect(page.locator("#live .num")).toHaveText("1.0");
    expect(nativeHost.textsSince()).toEqual([prose, prose + " last stop."]);
  });

  test("the same chat recovers from worker sleep and a transient miss during a rewrite", async ({page, pages, extension, nativeHost, tell}) => {
    pages.serve({"/chat":replyPage(`<p id="done">Earlier. ${prose}</p><p id="live"></p>`)});
    await page.goto(pages.url("/chat"));
    await expect(page.locator("#done .scored")).toHaveCount(1);
    const prior = await page.locator("#done " + BADGE_SEL).elementHandle();
    await extension.worker().evaluate(() => chrome.offscreen.createDocument({
      url: "engine.html", reasons: ["WORKERS"], justification: "Keep the engine alive across a worker restart",
    }));
    await stopReadingWorker(page, extension);
    const miss = {bucket:0, score:0, probs:[.25,.25,.25,.25], degraded:true};
    nativeHost.setState({rules:[{contains:"Interrupted", result:miss}]});
    const text = "Interrupted reply. " + prose;
    const answer = page.locator("#live");
    await answer.evaluate((p, {text, sel}) => {
      window.unavailable = false;
      const check = () => {
        window.unavailable ||= !!p.querySelector(sel)?.shadowRoot?.querySelector(".band-unknown:not(.pending)");
        window.watch = requestAnimationFrame(check);
      };
      check();
      p.textContent = text;
    }, {text, sel:BADGE_SEL});
    const attempts = () => nativeHost.textsSince().filter(t => t.startsWith("Interrupted"));
    await expect.poll(attempts).toEqual([text]);
    expect((await tell(page, {action:"getTabState", reportOffset:0})).report.counts).toMatchObject({pending:1, unavailable:0});
    await answer.evaluate(p => p.firstChild.appendData(" last stop."));
    await expect(answer.locator(BADGE_SEL)).toHaveCount(0);
    const final = text + " last stop.";
    await expect.poll(attempts).toEqual([text, final]);
    nativeHost.setState({rules:[{contains:"last stop.", result:result(true)}]});
    await expect(answer.locator(".num")).toHaveText("1.0");
    expect(attempts()).toEqual([text, final, final]);
    expect(await prior.evaluate(el => el.isConnected)).toBe(true);
    expect(await page.evaluate(() => {
      cancelAnimationFrame(window.watch);
      return window.unavailable;
    })).toBe(false);
    expect(await extension.worker().evaluate(() => Boolean(globalThis.priorWorker))).toBe(false);
    expect((await tell(page, {action:"getTabState", reportOffset:0})).report.counts).toMatchObject({read:2, pending:0, unavailable:0});
  });
});

for (const [edit, interval] of [["characters", 35], ["characters", 320], ["text node", 320], ["paragraph", 320], ["message", 320]]) {
  test(`a streaming reply replacing its ${edit} every ${interval} ms stays within the scoring budget`, async ({page, pages, nativeHost}) => {
    const text = (n) => `Ledger revision ${String(n).padStart(2, "0")}. ${prose}`;
    pages.serve({ "/chat": PAGE("Conversation", `<main><article data-message-author-role="assistant"><p id="reply">${text(0)}</p></article></main>`) });
    // The fixture records reply IDs when its crash tracing is enabled. Use zero crashes.
    if (edit === "message") nativeHost.setState({ crash: { times: 0 } });
    const requests = () => nativeHost.textsSince().filter(t => t.startsWith("Ledger revision"));
    await page.goto(pages.url("/chat"));
    await expect.poll(() => requests().length).toBe(1);
    const lastEdit = await page.evaluate(async ({edit, interval, revisions}) => {
      for (const value of revisions) {
        await new Promise(resolve => setTimeout(resolve, interval));
        const p = document.getElementById("reply");
        if (edit === "paragraph" || edit === "message") {
          const next = document.createElement("p");
          next.id = p.id;
          next.textContent = value;
          if (edit === "message") {
            const message = document.createElement("article");
            message.dataset.messageAuthorRole = "assistant";
            message.append(next);
            p.closest("article").replaceWith(message);
          } else p.replaceWith(next);
        } else if (edit === "text node") p.firstChild.replaceWith(document.createTextNode(value));
        else p.firstChild.data = value;
      }
      return performance.now();
    }, {edit, interval, revisions: Array.from({length: 12}, (_, i) => text(i + 1))});
    const shown = await page.waitForFunction(sel => {
      const number = document.querySelector("#reply " + sel)?.shadowRoot?.querySelector(".num");
      return number?.textContent.trim() === "1.0" && performance.now();
    }, BADGE_SEL, { timeout: 22_000 });
    const latency = Math.round(await shown.jsonValue() - lastEdit);
    const revisions = requests().map(t => Number(/revision (\d+)/.exec(t)[1]));
    console.log(JSON.stringify({edit, interval, passMs, latency, revisions}));
    if (edit === "message") {
      // Both the paragraph and its identifying wrapper were replaced. Already admitted
      // scores can finish out of order. The current passage must keep its own result.
      expect(latency).toBeLessThan(6500);
      await expect.poll(() => {
        const log = nativeHost.requests();
        const replies = new Set(log.filter(r => r.op === "__reply").map(r => r.pid + "/" + r.id));
        return log.filter(r => r.op === "score" && r.payload.blocks.some(b => b.text.startsWith("Ledger revision")))
          .every(r => replies.has(r.pid + "/" + r.id));
      }).toBe(true);
      expect(requests().length).toBeLessThanOrEqual(10);
      await expect(page.locator("#reply " + BADGE_SEL + " .num")).toHaveText("1.0");
      return;
    }
    expect(revisions.at(-1)).toBe(12);
    expect(revisions.length).toBeLessThanOrEqual(interval === 35 ? 2 : 6);
    // The active score may have just started. Allow two full model turns plus
    // 800 ms for capture, transport and painting on this isolated page.
    expect(latency).toBeLessThan(2 * passMs + 800);
  });
}
