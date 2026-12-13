# Anagram

Anagram estimates AI writing and editing in English passages on websites, in PDFs and in pasted text. Scores are estimates and cannot establish authorship.

[English guide](docs/user-guide.en.md) · [中文指南](docs/user-guide.zh-CN.md) · [Privacy](PRIVACY.md) · [Chrome review edition](https://github.com/CoderBak/anagram/tree/marketplace)

[Download for Chrome](https://github.com/CoderBak/anagram/releases/download/v0.13.1/anagram-chrome-0.13.1.zip) · [Download for Firefox](https://github.com/CoderBak/anagram/releases/download/v0.13.1/anagram-firefox-0.13.1.zip) · [Installation and checksums](https://github.com/CoderBak/anagram/releases/tag/v0.13.1)

## Build the full extension

Use Node 22 and npm on this branch. The browser engine runs locally after a one-time model download. Supported devices can also use the separate native engine.

```sh
npm ci
npm run build
npm run typecheck
npm run test:node
```

In Chrome 137 or later, open `chrome://extensions`, enable **Developer mode**, select **Load unpacked** and choose `output/chrome-mv3`. Choose a model in setup and try a sample. Permanent website access is optional.

For Firefox, Safari on macOS, the native engine and additional tests, see [Development](docs/DEVELOPMENT.md). The [Chrome review package](https://github.com/CoderBak/anagram/tree/main/marketplace/0.13.0#readme) has its own browser-only build.

## Models and licenses

Both engines verify the selected [detector release](https://huggingface.co/CoderBak/anagram-detectors) against its revision and file hashes. Check each model’s terms before redistribution.

[AGPL v3 or later](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Release notes](CHANGELOG.md)
