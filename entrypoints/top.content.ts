import { defineContentScript } from "#imports";
import { startReader } from "../lib/access/startReader";

export default defineContentScript({
  registration: "runtime",
  matches: ["<all_urls>"],
  runAt: "document_end",
  noScriptStartedPostMessage: true,
  main() {
    // An update reuses this same bootstrap in already-open subframes too.
    startReader(window.self === window.top);
  },
});
