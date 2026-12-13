/** Only the background may send inference/control requests to an engine document. */
export function engineOwner(sender: { id?: string; url?: string; tab?: unknown } | undefined, id: string, root: string): boolean {
  if (sender?.id !== id || sender.tab !== undefined) return false;
  // Safari 27 identifies its generated background page by the bare origin
  // (without a trailing slash). Extension tabs and named pages stay excluded.
  if (root.startsWith("safari-web-extension://") && sender.url + "/" === root) return true;
  // Chromium's service-worker sender may omit its URL.
  return !sender.url || ["background.js", "background.html", "_generated_background_page.html"].some((path) => sender.url === root + path);
}
