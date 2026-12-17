# Changelog

## [0.15.0] — 2026-12-17

- Score labels now appear only on flagged passages by default. To see all results, choose **Settings → Paragraph marks → Score labels → Every paragraph**. Anagram keeps your saved choice. Thanks to [@mattf1n](https://github.com/CoderBak/anagram-plugin/pull/2).
- Passage marks follow changing text, page navigation and website themes. Returning to a sleeping tab restores completed readings and retries interrupted work.
- Setup shows which model you selected. Downloads use [cal-data-audit/anagram-detector](https://huggingface.co/cal-data-audit/anagram-detector) and reuse verified files from previous installations.
- After switching to the local engine, you can remove incomplete browser downloads in Settings even if the saved download record is damaged.
- The local engine prepares Ettin weights at startup on Apple silicon to speed up repeated readings.

## [0.14.0] — 2026-12-14

- The November 28 Ettin and Qwen models now [use the same weighted score](https://huggingface.co/cal-data-audit/anagram-detector/blob/3cddedc8c302557c3f4d5c8ec6ae6ce8092f8a34/inference.py) for both verdict boundaries. AI-generated characters count in full and AI-assisted characters count at half weight. Scores up to 10% are Human, scores from 80% are AI-generated, and the extension shows AI-assisted in between.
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
