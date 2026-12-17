// test/pw/kit.mjs — what the page-driving specs (e2e, scenarios-*) share: the fixtures of
// fixtures.mjs plus a few that act as the extension's own worker does, and the conditions
// they wait on. Nothing here sleeps: every wait is for something the page or the fixture
// host shows.
//
//   tell(page, message)  the worker's chrome.tabs.sendMessage to that page's tab (the
//                        context menu, the keyboard commands and the popup's Rescan all
//                        arrive this way; the real key combinations never reach a page)
//   backendUp()          the worker has the fixture host up again (after close()/resume())
//   popupOver(page)      the toolbar menu as it opens over that page's tab (test/harness.mjs);
//                        menuReport(popup) reads what its report says
import { test as base, expect as baseExpect } from "./fixtures.mjs";
import { BADGE_SEL, popupOver, menuReport, settledChips } from "../harness.mjs";

export { BADGE_SEL, popupOver, menuReport, settledChips };

/** A chip waits on a batch, a batch on a host under whatever else this machine runs. */
export const expect = baseExpect.configure({ timeout: 20_000 });

/** Terminate the MV3 worker without navigating the tab or closing offscreen documents. */
export async function stopReadingWorker(page, extension) {
  await extension.worker().evaluate(() => { globalThis.priorWorker = true; });
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
  } finally { await cdp.detach(); }
}

/** A settled score on a chip: ".42" or "1.0". */
export const SCORE = /^(\.\d\d|1\.0)$/;

/** How long a check that something does NOT happen watches for it, once what would have
 *  caused it is known to have happened: there is no signal for a chip that never comes. */
export const ABSENCE_MS = 2500;

export const test = base.extend({
  tell: async ({ extension }, use) => {
    /** Resolves to the content script's answer, if it gives one. */
    await use(async (page, message) => {
      const url = page.url();
      // The worker may not see an extension tab's URL. The reader knows its
      // own tab ID even as it replaces the opening ticket in its address.
      const reader = url.split(/[?#]/, 1)[0] === extension.url("reader.html");
      const readerTabId = reader ? await page.evaluate(async () => (await chrome.tabs.getCurrent()).id) : undefined;
      const { found, reply } = await extension.worker().evaluate(async ({ url, message, readerTabId }) => {
        const id = readerTabId ?? (await chrome.tabs.query({})).find((t) => t.url === url)?.id;
        if (id == null) return { found: false };
        try {
          if (readerTabId != null) {
            return { found: true, reply: await chrome.runtime.sendMessage({ ...message, readerTabId }) };
          }
          return { found: true, reply: await chrome.tabs.sendMessage(id, message) };
        } catch {
          return { found: true, reply: null }; // most of these are answered by nobody
        }
      }, { url, message, readerTabId });
      expect(found, `a tab showing ${url}`).toBe(true);
      return reply;
    });
  },

  backendUp: async ({ extension }, use) => {
    await use(() =>
      expect
        .poll(
          () => extension.worker().evaluate(async () => (await chrome.runtime.sendMessage({ action: "getBackendStatus", probe: true }).catch(() => null))?.active).catch(() => null),
          { message: "the worker has the engine up", timeout: 30_000 },
        )
        .toBe("server"),
    );
  },
});

/** "Unavailable" also ends the spinner. It must never count as a successful verdict. */
export const chipCounts = (page, scope = "") =>
  page.evaluate(
    ({ sel, scope }) => {
      const pills = [...document.querySelectorAll(`${scope} ${sel}`.trim())].map((h) => h.shadowRoot?.querySelector(".pill")).filter(Boolean);
      return {
        chips: pills.length,
        scored: pills.filter(p => p.matches(".scored")).length,
        pending: pills.filter(p => p.matches(".pending")).length,
        unavailable: pills.filter(p => p.matches(".band-unknown:not(.pending)")).length,
      };
    },
    { sel: BADGE_SEL, scope },
  );

/** Wait until exactly `n` chips (under `scope`) carry a verdict and none is pending. */
export const chipsSettle = (page, n, scope = "") =>
  expect.poll(() => chipCounts(page, scope), { message: `${n} settled chips${scope ? ` in ${scope}` : ""}` }).toEqual({ chips: n, scored: n, pending: 0, unavailable: 0 });

/** Every range the page's marks are drawn over, as text. */
export const marked = async (page) => {
  // Only the marks near the screen are registered (lib/render/highlight.ts): the page is read
  // a screen at a time, as a reader would see it, and put back where it was.
  const registered = () => page.evaluate(() => {
    const out = [];
    for (const h of CSS.highlights?.values() ?? []) for (const r of h) out.push(r.toString());
    return out;
  });
  const { height, screen, start } = await page.evaluate(() => ({ height: document.documentElement.scrollHeight, screen: innerHeight, start: scrollY }));
  const seen = new Set(await registered());
  for (let y = 0; y < height; y += screen) {
    await page.evaluate((y) => window.scrollTo(0, y), y);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30)))));
    for (const text of await registered()) seen.add(text);
  }
  await page.evaluate((y) => window.scrollTo(0, y), start);
  return [...seen];
};


/** A paragraph long enough to be scored alone, opening on `tag`. */
export const PARA = (tag) => `${tag} paragraph is long enough to be scored on its own because it carries well over seventy-five ordinary English words describing nothing in particular except the fact that a self-rewriting page must still end up with chips after it replaces its own document element, which is what legacy challenge pages and some old single-page frameworks do, and the extension then has to find the new document, walk it again from the top and read every paragraph in it as if the page had only just loaded.`;

/** A paragraph long enough to be scored alone. With the four KEY_TAGS, the fake host's
 *  text-seeded scores put it in the FLAGGED band (AI-generated, .91 to .95). */
export const KEY_PARA = (tag) => `${tag} paragraph is long enough to be scored on its own because it carries well over seventy-five ordinary English words describing nothing in particular except the fact that a keyboard user must be able to walk the flagged paragraphs of a page without ever reaching for a mouse, which is what the next and previous commands are for, and each of them has to bring the next verdict into view and say which paragraph it belongs to before the reader moves on.`;
export const KEY_TAGS = ["FLAG-3", "FLAG-2", "FLAG-22", "FLAG-37"];

/** A plain page: a title and a body, in the one layout every fixture uses. */
export const PAGE = (title, body, lang = "en") =>
  `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${title}</title></head><body style="max-width:720px;margin:24px auto;font:15px/1.6 system-ui">
${body}
</body></html>`;
