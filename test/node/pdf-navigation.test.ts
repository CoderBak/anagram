import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createPdfNavigation } from "../../lib/pdf/navigation";
import { isInlinePdfResponse } from "../../lib/pdf/route";
const ticks = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
beforeEach(() => fakeBrowser.reset()); afterEach(() => vi.restoreAllMocks());
async function setup(origins = ["https://*/*", "http://*/*"], automatic = true) {
  let before = (_: never) => {}, commit = (_: never) => {}, headers = (_: never) => {}, complete = (_: never) => {};
  let granted = (_: never) => {};
  let current = "https://example.test/document";
  vi.spyOn(fakeBrowser.webNavigation.onBeforeNavigate, "addListener").mockImplementation((f) => { before = f as never; });
  vi.spyOn(fakeBrowser.webNavigation.onCommitted, "addListener").mockImplementation((f) => { commit = f as never; });
  vi.spyOn(fakeBrowser.webNavigation.onCompleted, "addListener").mockImplementation((f) => { complete = f as never; });
  const listen = vi.spyOn(fakeBrowser.webRequest.onHeadersReceived, "addListener").mockImplementation((f) => { headers = f as never; });
  vi.spyOn(fakeBrowser.permissions, "getAll").mockResolvedValue({origins} as never);
  vi.spyOn(fakeBrowser.permissions.onAdded, "addListener").mockImplementation((f) => { granted = f as never; });
  vi.spyOn(fakeBrowser.tabs, "get").mockImplementation((async () => ({id: 7, url: current})) as never);
  vi.spyOn(fakeBrowser.storage.session, "getKeys").mockImplementation(async () => Object.keys(await fakeBrowser.storage.session.get(null)));
  const open = vi.fn(async () => ({ok: true})), access = vi.fn(async () => true), setting = vi.fn(async () => automatic);
  const route = createPdfNavigation({open, access, setting}); route.serve(); await ticks();
  const event = (extra = {}) => ({tabId: 7, frameId: 0, url: current, ...extra}) as never;
  return {route, open, access, setting, listen, grant: (added: string[]) => granted({origins: added} as never), before: (url = current) => { current = url; before(event()); },
    headers: (extra = {}) => headers(event({type: "main_frame", method: "GET", statusCode: 200, responseHeaders: [{name: "Content-Type", value: "application/pdf"}], ...extra})),
    commit: (extra = {}) => commit(event(extra)), complete: () => complete(event()), move: (url: string) => { current = url; }};
}
describe("PDF navigation without content scripts", () => {
  it("opens authorized MIME PDFs with no filename extension after commit", async () => {
    const e = await setup(); e.before(); e.headers(); await ticks(); expect(e.open).not.toHaveBeenCalled();
    e.commit(); await ticks(); expect(e.open).toHaveBeenCalledWith(7, "https://example.test/document", {auto: true});
    expect(await e.route.status(7)).toEqual({pdf: true, source: "https://example.test/document", local: false, authorized: true});
  });
  it("late completion and content-script events cannot repeat a successful takeover", async () => {
    const e = await setup();
    e.before(); e.headers(); e.commit(); await ticks();
    e.complete(); await ticks();
    await e.route.contentPdf(7, "https://example.test/document", "navigate");
    expect(e.open).toHaveBeenCalledTimes(1);
  });
  it("remembers Back reported by the PDF before the worker receives the commit", async () => {
    const e = await setup();
    e.before(); e.headers();
    await e.route.contentPdf(7, "https://example.test/document", "back_forward");
    e.commit(); await ticks(); e.complete(); await ticks();
    expect(e.open).not.toHaveBeenCalled();
  });
  it("recognizes the committed document after worker suspension, including when the URL has no extension", async () => {
    const e = await setup();
    e.setting.mockResolvedValue(false);
    e.before(); e.headers(); e.commit({ documentId: "pdf-id" }); await ticks();
    const restarted = createPdfNavigation({ open: e.open, access: e.access, setting: e.setting });
    const frame = vi.spyOn(fakeBrowser.webNavigation, "getFrame");
    frame.mockResolvedValue({ documentId: "pdf-id", url: "https://example.test/document" } as never);
    expect((await restarted.status(7)).pdf).toBe(true);
    frame.mockResolvedValue({ documentId: "new-id", url: "https://example.test/document" } as never);
    expect((await restarted.status(7)).pdf).toBe(false);
  });
  it("honors a linked PDF request after worker suspension and consumes it once", async () => {
    const first = await setup(undefined, false);
    expect(first.listen).not.toHaveBeenCalled();
    await first.route.want(7, "https://example.test/document");
    expect(first.listen).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks(); // A new worker gets a fresh set of listeners. Session storage survives.
    const e = await setup(undefined, false);
    expect(e.listen).toHaveBeenCalledTimes(1);
    e.before(); e.headers(); e.commit(); await ticks();
    expect(e.open).toHaveBeenCalledWith(7, "https://example.test/document", {auto: false});
    e.before(); e.headers(); e.commit(); await ticks();
    expect(e.open).toHaveBeenCalledTimes(1);
  });
  it("follows a linked PDF's server redirect, and discards a request whose tab instead opened HTML", async () => {
    const e = await setup();
    const link = "https://example.test/link.pdf";
    e.setting.mockResolvedValue(false);
    await e.route.want(7, link);
    e.before(); e.headers(); e.commit({ transitionQualifiers: ["server_redirect"] }); await ticks();
    expect(e.open).toHaveBeenCalledWith(7, "https://example.test/document", {auto: false});
    await e.route.want(7, link);
    e.before("https://example.test/other"); e.commit(); await ticks();
    e.before(link); e.headers(); e.commit(); await ticks();
    expect(e.open).toHaveBeenCalledTimes(1);
  });
  it("keeps native PDF when disabled or not persistently authorized", async () => {
    for (const disabled of ["setting", "access"] as const) {
      const e = await setup(); e[disabled].mockResolvedValue(false); e.before(); e.headers(); e.commit(); await ticks(); expect(e.open).not.toHaveBeenCalled();
    }
  });
  it("routes authorized local PDFs without content injection", async () => {
    const e = await setup(); e.before("file:///tmp/book.pdf"); e.commit(); await ticks();
    expect(e.open).toHaveBeenCalledWith(7, "file:///tmp/book.pdf", {auto: true});
  });
  it("suppresses every event for one Open original navigation, then allows reload", async () => {
    const e = await setup(); await e.route.pass(7, "https://example.test/document"); e.before(); e.headers(); e.commit(); e.complete();
    await e.route.contentPdf(7, "https://example.test/document", "navigate"); await ticks(); expect(e.open).not.toHaveBeenCalled();
    e.before(); e.headers(); e.commit(); await ticks(); expect(e.open).toHaveBeenCalledTimes(1);
  });
  it("keeps the Open original pass through a navigation Firefox announces twice", async () => {
    // Firefox fires onBeforeNavigate again when it moves the load from the extension's
    // process to a web one; the pass is spent when the navigation commits, not before.
    for (const order of [["before", "before", "headers"], ["before", "headers", "before"]] as const) {
      const e = await setup(); await e.route.pass(7, "https://example.test/document");
      for (const step of order) e[step]();
      e.commit(); e.complete(); await ticks(); expect(e.open).not.toHaveBeenCalled();
      e.before(); e.headers(); e.commit(); await ticks(); expect(e.open).toHaveBeenCalledTimes(1);
    }
  });
  it("knows a PDF whose navigation Firefox announces again after its headers", async () => {
    // Firefox delivers webRequest and webNavigation events on paths of their own: the second
    // announcement of a navigation that moved to a web process can come after its headers.
    const e = await setup(); e.before(); e.headers(); e.before(); e.commit(); await ticks();
    expect(e.open).toHaveBeenCalledWith(7, "https://example.test/document", {auto: true});
    expect(await e.route.status(7)).toEqual({pdf: true, source: "https://example.test/document", local: false, authorized: true});
    // A reload is a new load all the same: it is opened when its own headers say PDF.
    e.before(); e.commit(); await ticks(); expect(e.open).toHaveBeenCalledTimes(1);
    e.headers(); await ticks(); expect(e.open).toHaveBeenCalledTimes(2);
  });
  it("leaves back/forward, POST and attachments untouched", async () => {
    const e = await setup(); e.before(); e.headers(); e.commit({transitionQualifiers: ["forward_back"]}); await ticks(); expect(e.open).not.toHaveBeenCalled();
    e.before(); e.headers({method: "POST"}); e.commit(); await e.route.contentPdf(7, "https://example.test/document", "navigate"); await ticks(); expect(e.open).not.toHaveBeenCalled();
    e.before(); e.headers({responseHeaders: [{name: "content-type", value: "application/pdf"}, {name: "content-disposition", value: "attachment; filename=a.pdf"}]}); e.commit(); await ticks(); expect(e.open).not.toHaveBeenCalled();
  });
  it("does not navigate a replacement document after asynchronous authorization", async () => {
    const e = await setup(); let allow!: (v: boolean) => void; e.access.mockImplementation(() => new Promise((r) => { allow = r; }));
    e.before(); e.headers(); e.commit(); await ticks(); e.before("https://example.test/new.html"); allow(true); await ticks(); expect(e.open).not.toHaveBeenCalled();
    expect((await e.route.status(7)).pdf).toBe(false);
  });
});
describe("optional site access", () => {
  it("keeps manual PDF detection without flushing Chrome's page cache on every worker start", async () => {
    const e = await setup(undefined, false);
    e.grant(["https://example.test/*"]);
    expect(e.listen).not.toHaveBeenCalled();
    e.before(); e.commit({ documentId: "extensionless" }); await ticks();
    await e.route.contentPdf(7, "https://example.test/document", "navigate");
    expect((await e.route.status(7)).pdf).toBe(true);
    expect(e.open).not.toHaveBeenCalled();
    e.setting.mockResolvedValue(true);
    await e.route.requestHeaders();
    expect(e.listen).toHaveBeenCalledTimes(1);
    e.complete(); await ticks();
    expect(e.open).not.toHaveBeenCalled(); // the existing document has no known GET
    e.before(); e.headers(); e.commit(); await ticks();
    expect(e.open).toHaveBeenCalledOnce();
  });

  it("observes response headers only once an http(s) site is granted", async () => {
    const e = await setup([]); expect(e.listen).not.toHaveBeenCalled();
    e.grant(["file:///*"]); expect(e.listen).not.toHaveBeenCalled();
    e.grant(["https://example.test/*"]); e.grant(["https://*/*"]); expect(e.listen).toHaveBeenCalledTimes(1);
    e.before(); e.headers(); e.commit(); await ticks(); expect(e.open).toHaveBeenCalledWith(7, "https://example.test/document", {auto: true});
  });
  it("observes response headers once when a grant already exists", async () => {
    const e = await setup(); e.grant(["https://example.test/*"]); expect(e.listen).toHaveBeenCalledTimes(1);
  });
});
describe("response classification", () => {
  it("accepts case-insensitive PDF MIME parameters but not a substring or error response", () => {
    const facts = {method: "GET", statusCode: 200, responseHeaders: [{name: "CONTENT-TYPE", value: "Application/PDF; charset=binary"}]};
    expect(isInlinePdfResponse(facts)).toBe(true);
    expect(isInlinePdfResponse({...facts, statusCode: 404})).toBe(false);
    expect(isInlinePdfResponse({...facts, responseHeaders: [{name: "Content-Type", value: "application/pdf-malicious"}]})).toBe(false);
  });
});
