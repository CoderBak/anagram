# Changelog

## [0.14.0] — 2026-12-14

- The November 28 Ettin and Qwen models now [use the same weighted score](https://huggingface.co/CoderBak/anagram-detectors/commit/14777ab1a021e07bed73d2883729e3d0b7d4d446) for both verdict boundaries. AI-generated characters count in full and AI-assisted characters count at half weight. Scores up to 10% are Human, scores from 80% are AI-generated, and the extension shows AI-assisted in between.
- The browser and native engines follow this rule for individual passages and combined readings. Anagram ignores earlier cached verdicts and reuses models already on the device.
- When a page is busy, Anagram waits for fast scrolling to settle and skips text that a streaming reply has already replaced.
- Setup, updates, help and source links now use the new `CoderBak/anagram-plugin` repository. The native installers verify the release signature under the new repository name.

## [0.13.1] — 2026-12-14

- Passage marks follow website theme changes. Anagram keeps successful scores visible when you return to a page and retries temporary failures in the background.
- Setup lets you try a sample, choose sites and turn on automatic PDF reading. You can also check the current page once from the toolbar.
- Browser model downloads start faster and can resume after an interruption. Switching conversations during a scan now resumes annotation in the new conversation.

## [0.12.2] — 2026-11-28

- The open annotation card exposes Sentence labels and Copy to screen readers. Space toggles the sentence list, Tab reaches Copy, and Escape dismisses the card.
- Returning to a cached page in Chrome reconnects the extension without logging an unchecked port error.
- The Qwen browser engine stops repeating routine CPU and WebGPU placement warnings during startup. Inference errors still appear in the console.
