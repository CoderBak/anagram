import { browser } from "#imports";
import { needsReader } from "../dom/frameGate";
import { shadowAttachedEvent } from "../dom/shadow";
import { MIN_WORDS } from "../dom/text";
import { ACTIONS } from "../messaging/protocol";

/** One bootstrap per granted document. A sleeping worker may miss a request,
 * including in an iframe. Bound retries, then wait for the next visit to the tab. */
export function startReader(top: boolean): void {
  const world = window as unknown as Record<string, unknown>;
  const running = () => world.__anagramContentScript === true;
  if (running() || world.__anagramFrame === true || window.origin === "null") return;
  world.__anagramFrame = true;
  const events = new AbortController();
  const { signal } = events;
  const observer = new MutationObserver(schedule);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loading = false;
  let failures = 0;

  function stop() {
    observer.disconnect();
    events.abort();
    clearTimeout(timer);
  }
  function schedule() {
    if (!signal.aborted && !document.hidden && !loading && timer === undefined && failures <= 3)
      timer = setTimeout(check, top ? 150 : 500);
  }
  function wake() {
    if (document.hidden || loading) return;
    failures = 0;
    schedule();
  }
  async function check() {
    timer = undefined;
    if (running()) return stop();
    if (document.hidden || !needsReader(top, MIN_WORDS)) return;
    loading = true;
    try {
      // The worker rechecks the current document and grant before injection.
      const reply = await browser.runtime.sendMessage({ action: ACTIONS.READ_FRAME });
      if (reply?.ok || running()) return stop();
    } catch { /* The worker may still be starting up. */ }
    finally { loading = false; }
    if (++failures <= 3) timer = setTimeout(check, 500 * failures);
  }
  observer.observe(document, { subtree: true, childList: true, characterData: true });
  if (!top) window.addEventListener("resize", schedule, { signal });
  const attached = shadowAttachedEvent();
  if (attached) document.addEventListener(attached, schedule, { capture: true, signal });
  window.addEventListener("pageshow", wake, { signal });
  document.addEventListener("visibilitychange", wake, { signal });
  void check();
}
