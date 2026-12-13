# Anagram for Chrome

Public edition planning draft, updated 2026-12-12. The release target is a browser-only engine with automatic reading on permitted websites and optional automatic PDF opening.

## Proposed listing

**Single purpose.** Estimate how much of an English passage appears AI-written or AI-edited, on the reader's own device.

**Short description.** Check English passages for signs of AI writing or editing in your browser.

**Description.** Try a sample without granting website access, check a single English article from the toolbar, or choose websites to check automatically. Anagram marks passages with an estimate of AI writing or editing. You can also open PDFs or paste your own text. The first use downloads a model. Passage scoring runs on your device.

## Proposed permissions and justifications

| Required permission | Dashboard justification |
| --- | --- |
| `activeTab` | Gives Anagram temporary access to the tab where the reader invoked the extension. |
| `scripting` | Runs the page script that extracts visible passages and displays their scores in the selected tab. |
| `storage` | Saves setup and display preferences and keeps the session cache of verdicts. |
| `offscreen` | Hosts the local inference worker so that checks can finish after the toolbar popup closes. |
| `unlimitedStorage` | Stores the verified model in Chrome's extension storage for offline use. The default review model is a 1.58 GB download. |
| `contextMenus` | Offers the one-off reading and selection actions when the reader right-clicks. |
| `webNavigation` | Tracks document changes so a page grant or PDF handoff applies to the correct document across navigation and refresh. |
| `webRequest` | Checks response headers for main-frame PDFs, including links with no PDF filename, to open eligible documents in the reader. |

| Optional host permission | Dashboard justification |
| --- | --- |
| `https://*/*`, `http://*/*` | Websites are chosen by the reader. **Add a website** requests a single host on the selected scheme. **Allow all sites** requests both web patterns. Persistent grants let Anagram check future pages and open PDFs without repeated clicks. |
| `file:///*` | Readers can enable automatic handling of PDFs on their computer in Settings. Chrome also controls access to local file URLs. The reader offers a file picker as an alternative. |

The shipping Chrome manifest starts with zero required host permissions. The PDF preference applies to allowed sources and starts off. Browser setup asks for website access only on a reader's click, independently of the model download and local files. [Chrome's permission guidance](https://developer.chrome.com/docs/webstore/program-policies/permissions)

## Release scope

- **Native engine.** The reviewer ZIP already omits `nativeMessaging`. Carry that browser-only configuration into the public Store package, with public help, privacy and corresponding source links.
- **Reading statistics.** The proposed Store offering is Off and opt-in local daily totals. The current full build also supports detailed recording. Align the actual recorder, settings, export path, handling of existing configurations and disclosures before listing this reduced scope.
- **Chrome warning.** Chromium 149 reports **Read your browsing history** for the current permission set because of `webNavigation`. Explain how navigation keeps automatic reading and PDF handoffs attached to the right document. Document any saved reading statistics separately. [Chrome permission warnings](https://developer.chrome.com/docs/extensions/reference/permissions-list)

## Privacy and reviewer notes

- Publish a privacy policy for the actual store edition. Explain the page and document content processed locally, preferences, verdict caching, optional daily totals and deletion. State what the model host receives during setup. If the final build fetches a document again from its original website, describe that request too. Use the same disclosures in the dashboard. Chrome requires disclosure even for on-device data handling. [User Data FAQ, question 3](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)
- Ship the JavaScript, workers and WebAssembly in the extension package. Limit network downloads to the pinned model weights and declarative data, verified against their hashes. Explain the distinction in the review notes. [Chrome guidance on remotely hosted code](https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code)
- **Suggested reviewer walkthrough.** On Chrome 137 or later, finish model setup. Choose Try a sample, then Analyze. Confirm that no website grant was needed. Open an English article and choose Analyze this page in the toolbar. Switch the site's theme and navigate away and back. Add one site, approve the browser prompt and enable automatic PDF opening. Verify automatic checks on two articles, then open an online PDF from that origin and refresh the reader. Revoke access in Settings and revisit the original site. Repeat with all-site access from a fresh profile. Confirm the behavior with the final public ZIP.
- **Listing assets.** The 128-pixel icon is in [public/icons/icon-128.png](public/icons/icon-128.png). Use a screenshot from the final public build showing a verdict on an article. Verify the publisher contact, public policy URL and working source link in the submission.

## Version history

- **Unreleased dev changes, 2026-12-12.** Guided first check, optional sample, live theme updates, improved Back navigation and clearer failed-save messages. Refresh setup, toolbar, Settings and text analysis screenshots using the final Store build. The existing release scope and permissions are unchanged.
