# AnagramPlugin

AnagramPlugin checks web pages, PDFs and pasted text on your device.
It labels English passages of at least 50 words as **Human**, **AI-assisted**
or **AI-generated**. These labels are estimates.

[Research report](https://anagram.cal-data-audit.org/#running-anagram-in-your-browser) ·
[Detector code](https://github.com/cal-data-audit/anagram) ·
[Models and datasets](https://huggingface.co/collections/cal-data-audit/anagram) ·
[English guide](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/docs/user-guide.en.md) ·
[中文指南](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/docs/user-guide.zh-CN.md)

## Install AnagramPlugin 0.15.0

### [Download for Chrome](https://github.com/CoderBak/anagram-plugin/releases/download/v0.15.0/anagram-chrome-0.15.0.zip) · Chrome 137+

1. Extract the ZIP to a folder you’ll keep.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`.

### [Download for Firefox](https://github.com/CoderBak/anagram-plugin/releases/download/v0.15.0/anagram-firefox-0.15.0.zip) · Firefox 153+

1. Extract the ZIP and open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select `manifest.json` in the extracted folder.

Firefox removes temporary extensions on restart. Repeat step 2 to load Anagram again.

### Safari 27+ on Mac (experimental)

[Build a temporary extension from source](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/docs/DEVELOPMENT.md#safari).
This build requires WebGPU. There’s no signed Safari app in this release.

## Try it on a passage

1. In setup, choose **In-browser engine** if prompted. Keep the recommended
   model (about 1.6 GB). If the download doesn’t start automatically, click
   **Download model**.
2. When setup says **Ready**, click **Try a sample**, then **Analyze**.
   The sample works without granting access to any website.
3. Open an English article, click Anagram in the browser toolbar and choose
   **Analyze this page**. You can also enable automatic reading for selected sites.

## Read the marks

By default, Anagram shows labels only on flagged passages. The toolbar
counts every passage checked. Hover over a mark to see the score breakdown.

To match the [example in the research report](https://anagram.cal-data-audit.org/#anagram-plugin-demo),
open **Settings → Paragraph marks**. Set **Score labels** to **Every paragraph**
and **Flag** to **AI-assisted or AI-generated**.

Green dots mark passages rated **Human**. Red underlines indicate
**AI-generated** sentences and yellow underlines indicate **AI-assisted** sentences.

<a href="assets/anagram-plugin-paper-demo.png"><img src="assets/anagram-plugin-paper-demo.png" width="620" alt="Anagram marks the prompt and paper quotation with green dots, underlines generated background text in red, and highlights part of the summary in yellow."></a>

[Open the full screenshot](assets/anagram-plugin-paper-demo.png)

## Optional local engine

Both engines run on your device. If analysis is slow in your browser,
try the **Local engine** when setup offers it.

Select **Local engine** and grant the requested permission. Click **View command**
to review the command before running it in your terminal. It installs the
signed package and connects it to your extension.

## Development and licensing

[Release notes, checksums and signatures](https://github.com/CoderBak/anagram-plugin/releases/tag/v0.15.0) ·
[Release source](https://github.com/CoderBak/anagram-plugin/tree/v0.15.0) ·
[Development branch](https://github.com/CoderBak/anagram-plugin/tree/dev) ·
[Report an issue](https://github.com/CoderBak/anagram-plugin/issues)

[Privacy](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/PRIVACY.md) ·
[AGPL v3 or later](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/LICENSE) ·
[Third-party notices](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/THIRD_PARTY_NOTICES.md)
