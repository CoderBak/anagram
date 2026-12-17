# Development

Use [dev](https://github.com/CoderBak/anagram-plugin/tree/dev) for the full extension and [main](https://github.com/CoderBak/anagram-plugin) for download links. Use Node 22. Run `npm ci` after cloning or changing the lockfile. The install and build scripts regenerate the files under `public/vendor/` and the Basecoat stylesheet.

## Builds

| Command | Output |
| --- | --- |
| `npm run build` | `output/chrome-mv3` |
| `npm run build:firefox` | `output/firefox-mv2` |
| `npm run build:safari` | `output/safari-mv3` |
| `npm run build:test` | `output-test/` with fixture permissions. Never distribute this build. |

## Engines

The background worker authorizes page requests and sends batches through `lib/backend/engines.ts`. The [native host](../anagramd/README.md) uses stdio. The in-browser worker in `lib/webengine/` uses WebGPU or WebAssembly. Both use the limits in `anagramd/contract.json`. The [network and storage inventory](footprint.md) and [reading log format](statistics.md) document the data each feature handles.

## Checks

Run tests in temporary homes and profiles. Keep the live browser registrations and `~/.anagram` untouched. Install the Playwright browser with `npx playwright install chromium`.

```sh
npm run typecheck
npm run build
npm run build:firefox
npm run build:safari
npm run build:test
npm run test:node
npm run test:pw
npm run test:network-privacy
```

`npm run check` runs the local suite. Set `ANAGRAM_CHROME` to an installed Chrome executable to run the extension tests in temporary Chrome profiles. Set `ANAGRAM_FIREFOX` to a Firefox 153+ executable and `ANAGRAMD_PYTHON` to a Python 3.12 environment with the dependencies in `anagramd/uv.lock` to include those suites. Use `npm run test:a11y` for accessibility, `npm run test:matrix` for display profiles and `npm run test:inbrowser` for simulated downloads.

After `npm run build`, run `node test/inbrowser.mjs --real-only` with `ANAGRAM_TEST_DETECTOR_DIR` set to a local copy of the detector files. For another revision, set `ANAGRAM_TEST_DETECTOR_PIN` to its manifest in the format of `anagramd/detector-release.json`. Chrome installs the model in a temporary profile, analyzes text, then removes the copy.

## Safari

Safari 27+ on macOS uses WebGPU for browser scoring. Use `npm run test:safari` for the wrapper and bridge checks. `npm run safari:project` generates a browser-only wrapper. For both engines, run `npm run build:safari:app` with Xcode on an Apple Silicon Mac. The full app embeds the XPC service under `native/safari/`. Use `ANAGRAM_SAFARI_HOME` to select an isolated component directory when testing.

## Packaging

`npm run release` replaces `dist/` with unsigned browser and native packages. `npm run source-bundle` builds the Firefox source archive. Keep the native version and installer digests in `native-release.json` synchronized. Verify the signed release pin with `python3 scripts/verify-release.py --check-native-pin <browser-zip>`. Run `node scripts/notices.mjs --check` after dependency changes. See the pinned [PDF viewer](../vendor/pdfjs/README.md) and [document worker](../vendor/document-worker/README.md) for rebuild instructions.
