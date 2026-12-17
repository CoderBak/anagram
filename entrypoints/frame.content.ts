import { defineContentScript } from "#imports";
import { startReader } from "../lib/access/startReader";

export default defineContentScript({
  registration: "runtime",
  matches: ["<all_urls>"],
  runAt: "document_end",
  allFrames: true,
  noScriptStartedPostMessage: true,
  main() {
    if (window.self !== window.top) startReader(false);
  },
});
