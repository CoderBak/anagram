# Anagram

Check English passages on websites, in PDFs, or in pasted text for signs of AI writing and editing. Anagram runs on your device. Scores are estimates and cannot establish who wrote a passage.

[**Project and demo**](https://anagram.cal-data-audit.org/#running-anagram-in-your-browser) · [**Models and datasets**](https://huggingface.co/collections/cal-data-audit/anagram) · [**Research code**](https://github.com/cal-data-audit/anagram) · [**English guide**](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/docs/user-guide.en.md) · [**中文指南**](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/docs/user-guide.zh-CN.md)

## Install Anagram 0.15.0

### [Download for Chrome](https://github.com/CoderBak/anagram-plugin/releases/download/v0.15.0/anagram-chrome-0.15.0.zip) · Chrome 137+

1. Extract the ZIP into a folder you’ll keep. The folder should contain `manifest.json`.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the extracted folder. Leave it in place after installation.

### [Download for Firefox](https://github.com/CoderBak/anagram-plugin/releases/download/v0.15.0/anagram-firefox-0.15.0.zip) · Firefox 153+

1. Extract the ZIP and open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select `manifest.json` inside the extracted folder.

This is a temporary installation. Repeat step 2 after restarting Firefox.

**Safari 27+ on Mac** is experimental. See the [developer instructions](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/docs/DEVELOPMENT.md#safari) for a temporary build. There’s no signed Safari app in this release.

## Try it on a passage

1. In setup, choose **In-browser engine** if prompted, keep the recommended model, and select **Download model**. Allow about 1.6 GB for the first download. No installation script is needed.
2. When setup says **Ready**, click **Try a sample**, then **Analyze**. This works without granting access to any website.
3. Open an English article, click Anagram in the browser toolbar, and choose **Analyze this page**. You can also allow automatic reading on sites you select.

## Read the marks

By default, Anagram shows labels only on flagged passages. The toolbar still counts every passage checked. To match the example below, open **Settings → Paragraph marks** and set **Score labels** to **Every paragraph** and **Flag** to **AI-assisted or AI-generated**.

In this example from the [project article](https://anagram.cal-data-audit.org/#anagram-plugin-demo), the model marks the prompt and quotation with green dots. It underlines the generated background in red and parts of the summary in yellow.

<a href="assets/anagram-plugin-paper-demo.png"><img src="assets/anagram-plugin-paper-demo.png" width="620" alt="Anagram marks the prompt and paper quotation with green dots, underlines generated background text in red, and highlights part of the summary in yellow."></a>

[Open the full screenshot](assets/anagram-plugin-paper-demo.png)

## Optional local engine

On supported computers, select **Local engine** in setup, grant the requested permission, and review **View command**. Run the command shown for your installation. It downloads the matching signed package and connects it to your extension.

[Release notes, checksums and signatures](https://github.com/CoderBak/anagram-plugin/releases/tag/v0.15.0) · [Privacy](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/PRIVACY.md) · [Report an issue](https://github.com/CoderBak/anagram-plugin/issues)

[Release source](https://github.com/CoderBak/anagram-plugin/tree/v0.15.0) · [Development branch](https://github.com/CoderBak/anagram-plugin/tree/dev) · [AGPL v3 or later](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/LICENSE) · [Third-party notices](https://github.com/CoderBak/anagram-plugin/blob/v0.15.0/THIRD_PARTY_NOTICES.md)
