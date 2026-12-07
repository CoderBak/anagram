// The engine takes longer than the UI's edit cadence. Time the last change to its own
// settled score, including capture, queueing, inference and rendering.
import { test, expect, BADGE_SEL, PAGE } from "./kit.mjs";

const passMs = 1200;
const prose = "The council asked its librarian to keep a ledger of the books requested by readers. Each morning the staff reviewed the entries and checked which titles were already on order. A student researching the old railway found that the county archive still held a timetable from the last summer of passenger service.";
const result = (high) => ({
  bucket: high ? 2 : 0, probs: high ? [0, 0, 1] : [1, 0, 0], score: high ? 1 : 0,
  sentenceLabels: Array(4).fill(high ? 2 : 0), tokens: 79, lang: "en", lang_prob: 0.99, truncated: false,
});
test.use({ tracing: false, nativeFixtureOptions: {
  interleavesPasses: true, model: { id: "stream-test", ver: "1", calibration: "anagram-detector/1" },
  rules: [
    { contains: "Ledger revision 12.", delayMs: passMs, result: result(true) },
    { contains: "Ledger revision", delayMs: passMs, result: result(false) },
  ],
} });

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
