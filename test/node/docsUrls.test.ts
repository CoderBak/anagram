import { expect, it } from "vitest";
import { detectDocsPage, documentViewUrl, editorUrl, readingViewUrl } from "../../lib/docs";
it.each(["", "u/0/", "u/12/"])("preserves the Docs account path %s and selected tab through fetch, fallback and return", account => {
  const base = "https://docs.google.com/document/" + account + "d/doc-1";
  const editor = new URL(base + "/edit?tab=t.second");
  const doc = detectDocsPage(editor)!;
  expect(documentViewUrl(doc, "mobilebasic", "t.second")).toBe(base + "/mobilebasic?tab=t.second");
  const reading = new URL(readingViewUrl(doc, "t.second"));
  expect(reading.hash).toBe("#anagram-reading");
  expect(editorUrl(detectDocsPage(reading)!, reading.searchParams.get("tab"))).toBe(editor.href);
});
