# Anagram for Chrome · 0.13.0

[Download the Chrome ZIP](https://raw.githubusercontent.com/CoderBak/anagram/main/marketplace/0.13.0/anagram-marketplace-chrome.zip) · [Matching source ZIP](https://raw.githubusercontent.com/CoderBak/anagram/main/marketplace/0.13.0/anagram-source-0.13.0.zip) · [SHA-256 checksums](SHA256SUMS) · [Submission notes](https://github.com/CoderBak/anagram/blob/160adbdae3cc5a45a553394dc8a7701ecd0a1b94/CHROMEWEBSTORE.md) · [Privacy policy](https://github.com/CoderBak/anagram/blob/marketplace/PRIVACY.md)

This Chrome Web Store candidate runs in the browser. It needs Chrome 137 or later and a one-time model download of about 1.6 GB. To try it, extract the Chrome ZIP, enable **Developer mode** in `chrome://extensions` and choose **Load unpacked**. Choose **Download model** and then **Try a sample**. Scores are estimates and can be wrong.

## Listing assets

Upload only **`anagram-marketplace-chrome.zip`** in the package field. Use the [128 × 128 icon](listing/icon-128.png), [440 × 280 promo](listing/small-promo.png) and [1400 × 560 marquee](listing/marquee.png) in their respective image fields.

The following five 1280 × 800 screenshots cover the main features.

1. [Reading an article](screenshots/article.png)
2. [Analyzing pasted text](screenshots/analyze-text.png)
3. [Reading a PDF](screenshots/pdf.png)
4. [Following a website’s dark theme](screenshots/article-dark.png)
5. [First run](screenshots/setup.png)

## Verification

The [source commit](https://github.com/CoderBak/anagram/tree/160adbdae3cc5a45a553394dc8a7701ecd0a1b94) includes [build instructions](https://github.com/CoderBak/anagram/blob/160adbdae3cc5a45a553394dc8a7701ecd0a1b94/README.md). Rebuilding the source ZIP with Node 22 on macOS produced a byte-for-byte match for the tested Chrome ZIP. Its SHA-256 is `565080f5021f94f2b2b98c3d530acd1cedc2a375b8c8a7ccbb615a01d143287c`.

The [unpacked upgrade test](https://github.com/CoderBak/anagram/blob/160adbdae3cc5a45a553394dc8a7701ecd0a1b94/test/marketplace-upgrade.mjs) preserved the extension ID, saved preferences and daily totals when moving from 0.12.3 to 0.13.0 in a temporary Chrome 159 profile.

## Screenshots

These captures come from the packaged extension in a fresh Chrome 159 profile on macOS using sample content. Both available detectors passed local checks for scoring, website theme changes, Back navigation, permission removal, PDF refresh, offline use and clearing data. The smaller toolbar capture is for reference.

[Save the offline gallery](https://raw.githubusercontent.com/CoderBak/anagram/main/marketplace/0.13.0/index.html) as `index.html`. Place the Chrome ZIP next to it to use the download button offline. The gallery embeds all ten images.

### Reading an article

A one-time toolbar action checked this sample article. Passage marks appear beside the text.

[![Reading an article](screenshots/article.png)](screenshots/article.png)

### A website in dark mode

The same marks follow the article’s theme when the website changes its colors.

[![A website in dark mode](screenshots/article-dark.png)](screenshots/article-dark.png)

### Reading a PDF

The same field notes opened from a local PDF and were scored in the reader.

[![Reading a PDF](screenshots/pdf.png)](screenshots/pdf.png)

### First run

A fresh installation offers the browser model and optional automatic reading.

[![First run](screenshots/setup.png)](screenshots/setup.png)

### Adding a website

A reader can enter a single website or choose access to all websites.

[![Adding a website](screenshots/website-access.png)](screenshots/website-access.png)

### Toolbar menu

The Chrome action popup on an ordinary page, before checking it.

[![Toolbar menu](screenshots/toolbar.png)](screenshots/toolbar.png)

### Analyzing pasted text

A real model result for a short passage. The estimate and score details appear together.

[![Analyzing pasted text](screenshots/analyze-text.png)](screenshots/analyze-text.png)

### Settings

The installed model, automatic reading preferences and local storage controls.

[![Settings](screenshots/settings.png)](screenshots/settings.png)

### Statistics on first use

Daily recording is off in a new profile.

[![Statistics on first use](screenshots/statistics-off.png)](screenshots/statistics-off.png)

### Daily totals

Totals recorded during this browser session after saving was enabled.

[![Daily totals](screenshots/statistics.png)](screenshots/statistics.png)

[Previous version and gallery](https://github.com/CoderBak/anagram/tree/main/marketplace/0.12.3#readme)
