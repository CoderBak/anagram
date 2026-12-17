# Anagram

Anagram estimates AI writing and editing in English passages on websites, in PDFs and in pasted text. Scores are estimates and cannot establish authorship.

[English guide](docs/user-guide.en.md) · [中文指南](docs/user-guide.zh-CN.md) · [Privacy](PRIVACY.md)

[Download for Chrome](https://github.com/CoderBak/anagram-plugin/releases/download/v0.15.0/anagram-chrome-0.15.0.zip) · [Download for Firefox](https://github.com/CoderBak/anagram-plugin/releases/download/v0.15.0/anagram-firefox-0.15.0.zip) · [Installation and checksums](https://github.com/CoderBak/anagram-plugin/releases/tag/v0.15.0)

## Build the full extension

Use Node 22 and npm on this branch. The browser engine runs locally after a one-time model download. Supported devices can also use the separate native engine.

```sh
npm ci
npm run build
npm run typecheck
npm run test:node
```

In Chrome 137 or later, open `chrome://extensions`, enable **Developer mode**, select **Load unpacked** and choose `output/chrome-mv3`. Choose a model in setup and try a sample. Permanent website access is optional.

For Firefox, Safari on macOS, the native engine and additional tests, see [Development](docs/DEVELOPMENT.md).

## Models and licenses

Both engines verify the selected [detector release](https://huggingface.co/cal-data-audit/anagram-detector) against its revision and file hashes. Check each model’s terms before redistribution.

[AGPL v3 or later](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Release notes](CHANGELOG.md)
