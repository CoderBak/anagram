<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/icon-dark.svg">
  <img src="assets/icon-light.svg" alt="" width="64" height="64">
</picture>

# Anagram

Anagram marks English prose as human, AI-assisted or AI-generated. The selected detector
runs on your computer, inside the browser or in a local engine. On mixed passages, the
underline follows each sentence’s label.

[User guide](docs/user-guide.en.md) · [中文指南](docs/user-guide.zh-CN.md) · [Privacy](PRIVACY.md)

## Install

1. For the in-browser engine on Chrome 137 or later, download **anagram-chrome-0.12.2.zip**
   from the [browser release](https://github.com/CoderBak/anagram/releases/tag/v0.12.2).
   For the optional local engine, use the extension and installer from the
   [signed v0.12.0 release](https://github.com/CoderBak/anagram/releases/tag/v0.12.0).
2. Unzip it into a folder you will keep: Chrome runs the extension from there.
3. Open `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked**
   and choose that folder.
4. The setup page opens with three numbered steps, each ticked off once it is done. First
   choose a detector if several are available. Setup preselects the recommended model and shows its download size.
   Setup prefers the in-browser engine on a compatible GPU. On supported CPU-only desktops,
   choose the in-browser engine or the local engine. The local engine's install command sets up a private Python runtime,
   registers the extension and downloads the model files. You can switch engines in Settings.
5. Choose **Add a website** or **Allow all sites** to check future pages automatically.
   You can also pin Anagram to the toolbar. Without a grant, **Analyze this page** in the toolbar
   menu reads the page in front of you once.

Apple Silicon Macs are the tested platform. Linux and Windows installers exist but have
not been exercised on real machines. Firefox 153+ has a build but is not the focus.

The Safari version targets **Mac computers with Safari 27+**. It shares the recommended
**In-browser engine** and optional **Local engine** with Chrome and Firefox.
The browser engine needs a compatible WebGPU adapter and uses a pinned engine tab;
the separate engine needs a full Safari app build and an Apple Silicon Mac. Build and
real-Mac verification instructions are in [Development](docs/DEVELOPMENT.md#safari).
Safari runtime verification is pending.

## Use

A paragraph’s chip shows its dominant label. Hover or activate a passage mark to see the share of
text in each class. Tab to a mark, move between marks with the up and down arrows,
and press Enter or Space to inspect it. Escape returns to the mark. Colored underlines show the labeled text. The score adds the AI-generated
share and half the AI-assisted share. Human is green, AI-assisted is amber and
AI-generated is crimson.

Open the toolbar menu for the page summary and flagged paragraphs. Select a paragraph
to jump to it. On Google Docs, choose **Analyze document** to open the reading view.
PDFs open in the built-in reader. Settings controls site access, marks, history and the engine.
Older reading history keeps its original lightly edited and heavily edited labels.

## Develop

```sh
npm ci
npm run build          # output/chrome-mv3
npm run typecheck
npm run test:node
```

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for the code map, the full check list
and open work.

## Model and license

Anagram's code is licensed under the [GNU AGPL v3.0 or later](LICENSE). The third-party
work it ships or adapts keeps its own licences, listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Models are published in [CoderBak/anagram-detectors](https://huggingface.co/CoderBak/anagram-detectors).
Setup reads the recommended detector from the Hugging Face `default` branch. Settings → Engine → Check for models lists dated branches and tags, for example
`2026-11-14-400m-research`. Choose a release to download it. Each engine verifies its files and runs locally.
The detector was inspired by Pangram 4. Its reading card shows the share of text in each authorship class.
The initial release reads English passages of at least 50 words and reports the shares labeled human,
AI-assisted and AI-generated.

On web pages and in Google Docs, Anagram reads neighboring short paragraphs together when
they share a section and fit the selected detector's token window. Headings, quotations and
nested lists separate passages. The original paragraphs stay visible, and highlights show
where the detector placed each sentence.

To publish another checkpoint, use a dated branch or tag such as `2026-11-28-400m-ettin_research` or
`2026-11-28-0.8b-qwen3.5_research`. Keep the matching release’s `anagram-detector/1` file layout,
tokenizer, three heads and CRF. Both engines read the original safetensors directly. They support the
ModernBERT FP32 backbone used by Ettin and the Qwen3.5 0.8B text backbone with BF16 weights and two copies of each window.
Point the Hugging Face `default` branch at the checkpoint you want setup to recommend.
Open the model link in Settings to see the files, documentation and terms published for that revision.
