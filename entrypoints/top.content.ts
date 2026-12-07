// Defer the reader on blank dashboards, app shells and short forms. The popup and context
// menu can still inject it directly. Editors, embedded readers and shadow text need no prose gate.
import { browser, defineContentScript } from "#imports";
import { needsTopReader } from "../lib/dom/frameGate";
import { shadowAttachedEvent, shadowRootSeen } from "../lib/dom/shadow";
import { MIN_WORDS } from "../lib/dom/text";
import { ACTIONS } from "../lib/messaging/protocol";

export default defineContentScript({
  registration: "runtime",
  matches: ["<all_urls>"],
  runAt: "document_end",
  noScriptStartedPostMessage: true,
  main() {
    const world = window as unknown as Record<string, unknown>;
    if (world.__anagramContentScript || world.__anagramFrame || window.origin === "null") return;
    world.__anagramFrame = true;
    const shadowEvent = shadowAttachedEvent();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loading = false;
    let failures = 0;
    const observer = new MutationObserver(schedule);
    function stop() {
      observer.disconnect();
      if (timer !== undefined) clearTimeout(timer);
      if (shadowEvent) document.removeEventListener(shadowEvent, schedule, true);
    }
    function schedule() {
      if (timer === undefined && !loading) timer = setTimeout(check, 150);
    }
    async function check() {
      timer = undefined;
      if (world.__anagramContentScript) { stop(); return; }
      if (!shadowRootSeen() && !needsTopReader(MIN_WORDS)) return;
      loading = true;
      const reply = await browser.runtime.sendMessage({ action: ACTIONS.READ_FRAME }).catch(() => null);
      loading = false;
      if (reply?.ok || world.__anagramContentScript) stop();
      else if (++failures <= 3) timer = setTimeout(check, 500 * failures);
      else stop();
    }
    observer.observe(document, {subtree: true, childList: true, characterData: true});
    if (shadowEvent) document.addEventListener(shadowEvent, schedule, true);
    void check();
  },
});
