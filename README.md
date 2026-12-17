# Anagram

Check English passages on websites, in PDFs, or in pasted text for signs of AI writing and editing. Anagram runs on your device. Scores are estimates and cannot establish who wrote a passage.

[**Project and demo**](https://anagram.cal-data-audit.org/#running-anagram-in-your-browser) · [**Models and datasets**](https://huggingface.co/collections/cal-data-audit/anagram) · [**Research code**](https://github.com/cal-data-audit/anagram) · [**English guide**](docs/user-guide.en.md) · [**中文指南**](docs/user-guide.zh-CN.md)

## Install Anagram 0.15.0

### [Download for Chrome](https://github.com/CoderBak/anagram-plugin/releases/download/v0.15.0/anagram-chrome-0.15.0.zip) · Chrome 137+

1. Extract the ZIP into a folder you’ll keep. The folder should contain `manifest.json`.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the extracted folder. Leave it in place after installation.

### [Download for Firefox](https://github.com/CoderBak/anagram-plugin/releases/download/v0.15.0/anagram-firefox-0.15.0.zip) · Firefox 153+

1. Extract the ZIP and open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select `manifest.json` inside the extracted folder.

This is a temporary installation. Repeat step 2 after restarting Firefox.

**Safari 27+ on Mac** is experimental. See the [developer instructions](docs/DEVELOPMENT.md#safari) for a temporary build. There’s no signed Safari app in this release.

## Try it on a passage

1. In setup, choose **In-browser engine** if prompted, keep the recommended model, and select **Download model**. Allow about 1.6 GB for the first download. No installation script is needed.
2. When setup says **Ready**, click **Try a sample**, then **Analyze**. This works without granting access to any website.
3. Open an English article, click Anagram in the browser toolbar, and choose **Analyze this page**. You can also allow automatic reading on sites you select.

By default, Anagram labels only flagged passages. The toolbar counts every passage it checks. To show the green dots and scores in this example, choose **Settings → Paragraph marks → Score labels → Every paragraph**.

<a href="assets/anagram-plugin-paper-demo.png"><img src="assets/anagram-plugin-paper-demo.png" width="620" alt="Anagram marks the prompt and paper quotation with green dots, underlines generated background text in red, and highlights part of the summary in yellow."></a>

[See the example in the article](https://anagram.cal-data-audit.org/#anagram-plugin-demo) · [Open the full screenshot](assets/anagram-plugin-paper-demo.png)

## Optional local engine

On supported computers, select **Local engine** in setup, grant the requested permission, and review **View command**. Run the command shown for your installation. It downloads the matching signed package and connects it to your extension.

[Release notes, checksums and signatures](https://github.com/CoderBak/anagram-plugin/releases/tag/v0.15.0) · [Privacy](PRIVACY.md) · [Report an issue](https://github.com/CoderBak/anagram-plugin/issues)

## Build from source

Use Node.js 22. The following commands build the full Chrome extension in `output/chrome-mv3`.

```sh
npm ci
npm run build
npm run typecheck
npm run test:node
```

For Firefox, Safari, native engine tests, and packaging, see [Development](docs/DEVELOPMENT.md).
Both engines verify [detector files](https://huggingface.co/cal-data-audit/anagram-detector) against their revision and file hashes. Check each model’s terms before redistribution.

[AGPL v3 or later](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Change history](CHANGELOG.md)
