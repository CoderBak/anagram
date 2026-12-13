# Changelog

## [0.13.1] — 2026-12-14

- Passage marks follow website theme changes. Anagram keeps successful scores visible when you return to a page and retries temporary failures in the background.
- Setup lets you try a sample, choose sites and turn on automatic PDF reading. You can also check the current page once from the toolbar.
- Browser model downloads start faster and can resume after an interruption. Switching conversations during a scan now resumes annotation in the new conversation.
- This full release includes Chrome and Firefox packages with both engines. Setup uses the signed native component from [v0.12.0](https://github.com/CoderBak/anagram/releases/tag/v0.12.0). The [Chrome Marketplace edition](https://github.com/CoderBak/anagram/releases/tag/v0.13.0) runs entirely in Chrome.

## [0.12.2] — 2026-11-28

- The open annotation card exposes Sentence labels and Copy to screen readers. Space toggles the sentence list, Tab reaches Copy, and Escape dismisses the card.
- Returning to a cached page in Chrome reconnects the extension without logging an unchecked port error.
- The Qwen browser engine stops repeating routine CPU and WebGPU placement warnings during startup. Inference errors still appear in the console.
