import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { dispositionName, pdfFileName, pdfNameFromUrl, safePdfSource } from "../../lib/pdf/source";
import { loaderConnectPolicy, readAuthorizedPdf } from "../../lib/pdf/loader";
import { claimSourceBytes, createSourceBroker, SOURCE_CAP, SOURCE_CLAIM_PORT, SOURCE_LOADER_PORT } from "../../lib/pdf/sourceTransfer";
import { hasPdfSourceAccess } from "../../lib/pdf/sourceAccess";
vi.mock("../../lib/pdf/sourceAccess", () => ({hasPdfSourceAccess: vi.fn(async () => true)}));
const ticks = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };
const bytes = new TextEncoder().encode("%PDF-1.7\nfixture");
beforeEach(() => { fakeBrowser.reset(); vi.mocked(hasPdfSourceAccess).mockResolvedValue(true); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function port(name: string, sender: unknown) {
  const messages: ((v: unknown) => void)[] = [], closes: (() => void)[] = [];
  let closed = false;
  const p = {name, sender, postMessage: vi.fn(), disconnect: vi.fn(() => { if (!closed) { closed = true; for (const f of closes) f(); } }),
    onMessage: {addListener: (f: (v: unknown) => void) => messages.push(f)}, onDisconnect: {addListener: (f: () => void) => closes.push(f)}};
  return {port: p, send: (value: unknown) => messages.forEach((f) => f(value))};
}
function setup() {
  vi.useFakeTimers();
  let connect = (_: never) => {}, navigate = (_: never) => {}, commit = (_: never) => {}, revoke = () => {}, updated = (_id:number,_change:never) => {};
  let current = "https://example.test/document", readerDocument = "reader-1", childParent = 0;
  const frames = new Map<number, string>();
  vi.spyOn(fakeBrowser.runtime.onConnect, "addListener").mockImplementation((f) => { connect = f as never; });
  vi.spyOn(fakeBrowser.webNavigation.onCommitted,"addListener").mockImplementation((f)=>{commit=f as never;});
  vi.spyOn(fakeBrowser.webNavigation.onBeforeNavigate, "addListener").mockImplementation((f) => { navigate = f as never; });
  vi.spyOn(fakeBrowser.tabs.onUpdated,"addListener").mockImplementation((f)=>{updated=f as never;});
  vi.spyOn(fakeBrowser.permissions.onRemoved, "addListener").mockImplementation((f) => { revoke = f as never; });
  vi.spyOn(fakeBrowser.tabs, "get").mockImplementation((async (id: number) => ({id, url: current})) as never);
  const update = vi.spyOn(fakeBrowser.tabs, "update").mockImplementation((async (id: number, details: {url: string}) => {
    current = details.url; navigate({tabId: id, frameId: 0, url: current} as never); navigate({tabId: id, frameId: 0, url: current} as never); commit({tabId:id,frameId:0,url:current} as never); return {id, url: current};
  }) as never);
  vi.spyOn(fakeBrowser.webNavigation, "getFrame").mockImplementation((async ({frameId}: {frameId: number}) =>
    frameId === 0 ? {url: current, parentFrameId: -1, documentId: readerDocument} : {url: frames.get(frameId), parentFrameId: childParent, documentId: "loader-1"}) as never);
  const broker = createSourceBroker((src) => `${fakeBrowser.runtime.getURL("/reader.html")}?src=${encodeURIComponent(src)}`); broker.serve();
  const reader = (overrides = {}) => {
    const p = port(SOURCE_CLAIM_PORT, {id: fakeBrowser.runtime.id, tab: {id: 7}, frameId: 0, documentId: "reader-1", url: current, ...overrides});
    connect(p.port as never); p.send({ticket: new URL(current).searchParams.get("ticket")}); return p;
  };
  let proof = "";
  const loader = (key: string, overrides = {}, providedProof = proof) => {
    const url = `${fakeBrowser.runtime.getURL("/pdf-loader.html")}?ticket=${key}`; frames.set(2, url);
    const p = port(SOURCE_LOADER_PORT, {id: fakeBrowser.runtime.id, tab: {id: 7}, frameId: 2, documentId: "loader-1", url, ...overrides});
    connect(p.port as never); p.send({ticket: key, proof: providedProof}); return p;
  };
  return {broker, update, reader, loader, revoke, loading:(url?:string)=>updated(7,{status:"loading",...(url?{url}:{})} as never), complete:()=>updated(7,{status:"complete"} as never), proof: (value: string) => {proof = value;}, current: () => current, move: (url: string) => { current = url; navigate({tabId: 7, frameId: 0, url} as never); },
    document: (id: string) => { readerDocument = id; }, parent: (id: number) => { childParent = id; }};
}

describe("private PDF source tickets", () => {
  it("retires the completed reader ticket from tab updates when there is no history event", async () => {
    const navigation = fakeBrowser.webNavigation;
    const history = navigation.onHistoryStateUpdated;
    try {
      Reflect.set(navigation, "onHistoryStateUpdated", undefined);
      const remove = vi.spyOn(fakeBrowser.storage.session, "remove");
      const e = setup();
      await e.broker.open(7, "https://example.test/document");
      e.loading(e.current());
      e.loading("https://example.test/reader.html");
      expect(remove).not.toHaveBeenCalled();
      e.loading(fakeBrowser.runtime.getURL("/reader.html"));
      expect(remove).toHaveBeenCalledWith("pdfPendingReader:7");
    } finally {
      Reflect.set(navigation, "onHistoryStateUpdated", history);
    }
  });
  it("discloses only the exact source to an iframe of the live, same-tab reader", async () => {
    const e = setup(); await e.broker.open(7, "https://example.test/document");
    const owner = e.reader(); await ticks();
    const key = owner.port.postMessage.mock.calls[0]![0].load; e.proof(owner.port.postMessage.mock.calls[0]![0].proof);
    expect(owner.port.postMessage).toHaveBeenCalledWith({load: key, proof: expect.stringMatching(/^[a-f0-9]{32}$/)});
    const child = e.loader(key); await ticks();
    expect(child.port.postMessage).toHaveBeenCalledWith({source: "https://example.test/document", cap: SOURCE_CAP});
    owner.port.disconnect(); expect(child.port.disconnect).toHaveBeenCalled();
  });
  it.each([{tab: {id: 8}}, {frameId: 2}, {id: "other-extension"}, {documentId: "stale"}])("refuses forged or stale reader identity %j", async (identity) => {
    const e = setup(); await e.broker.open(7, "https://example.test/document");
    const owner = e.reader(identity); await ticks();
    expect(owner.port.postMessage).not.toHaveBeenCalled(); expect(owner.port.disconnect).toHaveBeenCalled();
  });
  it("consumes the reader ticket once and requires direct-parent iframe identity", async () => {
    const e = setup(); await e.broker.open(7, "https://example.test/document");
    const owner = e.reader(); await ticks(); const key = owner.port.postMessage.mock.calls[0]![0].load; e.proof(owner.port.postMessage.mock.calls[0]![0].proof);
    const replay = e.reader(); await ticks(); expect(replay.port.postMessage).not.toHaveBeenCalled();
    e.parent(1); const child = e.loader(key); await ticks();
    expect(child.port.postMessage).not.toHaveBeenCalled(); expect(child.port.disconnect).toHaveBeenCalled();
  });
  it("revokes unclaimed tickets on a reload of the same reader URL", async () => {
    const e = setup(); await e.broker.open(7, "https://example.test/document");
    e.move(e.current()); const owner = e.reader(); await ticks(); expect(owner.port.postMessage).not.toHaveBeenCalled();
  });
  it("aborts an active loader when its source permission is withdrawn", async () => {
    const e = setup(); await e.broker.open(7, "https://example.test/document");
    const owner = e.reader(); await ticks(); e.proof(owner.port.postMessage.mock.calls[0]![0].proof); const child = e.loader(owner.port.postMessage.mock.calls[0]![0].load); await ticks();
    vi.mocked(hasPdfSourceAccess).mockResolvedValue(false); e.revoke(); await ticks();
    expect(child.port.disconnect).toHaveBeenCalled(); expect(owner.port.disconnect).toHaveBeenCalled();
  });
  it("invalidates a pre-claim reload even when extension navigation details are hidden", async () => {
    const e=setup();await e.broker.open(7,"https://example.test/document");
    e.loading();e.complete();e.loading(); const owner=e.reader();await ticks();expect(owner.port.postMessage).not.toHaveBeenCalled();
  });
  it("keeps the ticket through the late updates of the document the reader replaces", async () => {
    // Firefox tells the tab's updates on a path of its own: an open that follows the commit
    // of a PDF can be told that PDF's "loading" and "complete" after it has asked for the reader.
    const e=setup();await e.broker.open(7,"https://example.test/document");
    e.loading("https://example.test/document");e.complete();e.loading();e.loading();e.complete();
    const owner=e.reader();await ticks();
    expect(owner.port.postMessage).toHaveBeenCalledWith({load:expect.any(String),proof:expect.any(String)});
  });
  it("allows duplicate loading events for one normal extension navigation", async () => {
    const e=setup();await e.broker.open(7,"https://example.test/document");
    e.loading();e.loading();e.complete();const owner=e.reader();await ticks();
    expect(owner.port.postMessage).toHaveBeenCalledWith({load:expect.any(String),proof:expect.any(String)});
  });
  it("uses a separate parent proof when Chromium hides extension URL/frame metadata", async () => {
    const e = setup(); await e.broker.open(7, "https://example.test/document");
    vi.spyOn(fakeBrowser.tabs, "get").mockResolvedValue({id:7} as never);
    vi.spyOn(fakeBrowser.webNavigation, "getFrame").mockResolvedValue(null as never);
    const owner=e.reader(); await ticks(); const reply=owner.port.postMessage.mock.calls[0]![0];
    const forged=e.loader(reply.load,{},"0".repeat(32)); await ticks(); expect(forged.port.postMessage).not.toHaveBeenCalled();
    e.proof(reply.proof);const child=e.loader(reply.load);await ticks();
    expect(child.port.postMessage).toHaveBeenCalledWith({source:"https://example.test/document",cap:SOURCE_CAP});
  });
  it("cannot open a source other than the currently displayed document or without permission", async () => {
    const e = setup(); await e.broker.open(7, "https://example.test/secret.pdf"); expect(e.update).not.toHaveBeenCalled();
    vi.mocked(hasPdfSourceAccess).mockResolvedValue(false); await e.broker.open(7, "https://example.test/document"); expect(e.update).not.toHaveBeenCalled();
  });
  it("bounds all pending/active source transfers to one, and expires them", async () => {
    const e = setup(); await e.broker.open(7, "https://example.test/document");
    vi.spyOn(fakeBrowser.tabs, "get").mockResolvedValueOnce({id: 8, url: "https://example.test/second.pdf"} as never);
    expect(await e.broker.open(8, "https://example.test/second.pdf")).toEqual({ok: false, error: "busy"}); expect(e.update).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(45_001); const owner = e.reader(); await ticks(); expect(owner.port.postMessage).not.toHaveBeenCalled();
  });
});

describe("authorized source reads", () => {
  it.each(["file://server/share/file.pdf", "file:////server/share/file.pdf", "file:///%5c%5cserver/share/file.pdf", "ftp://example.test/a.pdf", "https://u:p@example.test/a.pdf", "data:application/pdf,secret"])("rejects nonlocal or unsafe source %s", (url) => {
    expect(safePdfSource(url)).toBeNull(); expect(loaderConnectPolicy(url)).toBeNull();
  });
  it("narrows network CSP to the authorized origin, or local file scheme", () => {
    expect(loaderConnectPolicy("https://example.test:8443/private/document?q=1")).toBe("connect-src https://example.test:8443");
    expect(loaderConnectPolicy("file:///tmp/a.pdf")).toBe("connect-src file:");
  });
  it("uses one credentialed exact GET and refuses redirects", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(bytes)); vi.stubGlobal("fetch", fetch);
    expect(await readAuthorizedPdf("https://example.test/paper#page=2", new AbortController().signal)).toEqual({bytes, name: null});
    expect(fetch).toHaveBeenCalledWith("https://example.test/paper", expect.objectContaining({credentials: "include", redirect: "error", referrerPolicy: "no-referrer"}));
    const redirected = new Response(bytes); Object.defineProperty(redirected, "redirected", {value: true}); fetch.mockResolvedValue(redirected);
    await expect(readAuthorizedPdf("https://example.test/paper", new AbortController().signal)).rejects.toThrow("read");
  });
  it("keeps the file name the response gives the document, for the reader to save it under", async () => {
    const named = (disposition: string) => new Response(bytes, {headers: {"content-disposition": disposition}});
    const fetch = vi.fn().mockResolvedValue(named('inline; filename="Smith et al. 2024.pdf"')); vi.stubGlobal("fetch", fetch);
    expect(await readAuthorizedPdf("https://example.test/download?id=42", new AbortController().signal)).toEqual({bytes, name: "Smith et al. 2024.pdf"});
    fetch.mockResolvedValue(named("inline; filename=report.pdf; filename*=UTF-8''%E8%AE%BA%E6%96%87.pdf"));
    expect((await readAuthorizedPdf("https://example.test/download?id=43", new AbortController().signal)).name).toBe("论文.pdf");
  });
  it("rejects oversized, non-PDF and aborted responses", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(bytes)); vi.stubGlobal("fetch", fetch);
    await expect(readAuthorizedPdf("https://example.test/paper", new AbortController().signal, 5)).rejects.toThrow("large");
    fetch.mockResolvedValue(new Response("login required"));
    await expect(readAuthorizedPdf("https://example.test/paper", new AbortController().signal)).rejects.toThrow("type");
    await expect(readAuthorizedPdf("https://example.test/paper", AbortSignal.abort())).rejects.toThrow("read");
  });
});

describe("why a private source read came back empty", () => {
  const LOAD = "b".repeat(32), PROOF = "c".repeat(32);
  /** Run the loader page as the reader's iframe, and return what it posts to its parent. */
  async function loaderReply(response: Response): Promise<unknown> {
    vi.resetModules();
    vi.stubGlobal("location", new URL(`${fakeBrowser.runtime.getURL("/pdf-loader.html")}?ticket=${LOAD}`));
    const parent = {postMessage: vi.fn()}, frame = Object.assign(new EventTarget(), {parent});
    vi.stubGlobal("window", frame);
    vi.stubGlobal("document", {createElement: () => ({}), head: {append: vi.fn()}});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const worker = port(SOURCE_LOADER_PORT, undefined);
    vi.spyOn(fakeBrowser.runtime, "connect").mockReturnValue(worker.port as never);
    await import("../../entrypoints/pdf-loader/main");
    frame.dispatchEvent(Object.assign(new Event("message"), {source: parent, origin: location.origin, data: {kind: "anagram-pdf-loader-authorize", ticket: LOAD, proof: PROOF}}));
    worker.send({source: "https://example.test/paper", cap: SOURCE_CAP});
    await vi.waitFor(() => expect(parent.postMessage).toHaveBeenCalledTimes(2));
    frame.dispatchEvent(new Event("pagehide"));
    return parent.postMessage.mock.calls[1]![0];
  }
  /** Claim a source ticket as the reader does, and hand it what the loader posted. */
  function claim(data: object) {
    vi.stubGlobal("location", new URL(fakeBrowser.runtime.getURL("/reader.html")));
    const worker = port(SOURCE_CLAIM_PORT, undefined), page = new EventTarget();
    const iframe = {hidden: false, src: "", contentWindow: {postMessage: vi.fn()}, remove: vi.fn()};
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", {createElement: () => iframe, body: {append: vi.fn()}});
    vi.spyOn(fakeBrowser.runtime, "connect").mockReturnValue(worker.port as never);
    const result = claimSourceBytes(`s-${"a".repeat(32)}`);
    worker.send({load: LOAD, proof: PROOF});
    page.dispatchEvent(Object.assign(new Event("message"), {source: iframe.contentWindow, origin: location.origin, data}));
    return result;
  }
  it.each([
    ["large", new Response(bytes, {headers: {"content-length": String(SOURCE_CAP + 1)}})],
    ["type", new Response("login required")],
    ["read", new Response(bytes, {status: 403})],
  ])("carries the reason \"%s\" from the loader to the reader", async (failure, response) => {
    const reply = await loaderReply(response);
    expect(reply).toEqual({kind: "anagram-pdf-loaded", ticket: LOAD, error: failure});
    expect(await claim(reply as object)).toEqual({failure});
  });
  it("hands over the document itself, and calls bytes that are no PDF not a PDF", async () => {
    expect(await claim({kind: "anagram-pdf-loaded", ticket: LOAD, bytes: bytes.slice().buffer})).toEqual({bytes});
    expect(await claim({kind: "anagram-pdf-loaded", ticket: LOAD, bytes: new TextEncoder().encode("login").buffer})).toEqual({failure: "type"});
    expect(await claim({kind: "anagram-pdf-loaded", ticket: LOAD, error: "anything else"})).toEqual({failure: "read"});
  });
});

describe("bounded local-file XHR", () => {
  function xhrFixture() {
    let xhr: FakeXhr;
    class FakeXhr {
      status=0; response: ArrayBuffer=bytes.slice().buffer; responseURL="file:///tmp/book.pdf";
      responseType=""; timeout=0; onprogress?: (event: {loaded:number;total:number;lengthComputable:boolean})=>void;
      onload?:()=>void; onabort?:()=>void; onerror?:()=>void; ontimeout?:()=>void;
      open=vi.fn(); send=vi.fn(); abort=vi.fn(()=>this.onabort?.());
      constructor(){xhr=this;}
    }
    vi.stubGlobal("XMLHttpRequest",FakeXhr);
    const controller=new AbortController();const result=readAuthorizedPdf("file:///tmp/book.pdf",controller.signal,128);
    return {xhr:xhr!,controller,result};
  }
  it("reads only the authorized local URL and validates its PDF bytes",async()=>{
    const {xhr,result}=xhrFixture();expect(xhr.open).toHaveBeenCalledWith("GET","file:///tmp/book.pdf",true);
    xhr.onload!();expect(await result).toEqual({bytes, name: null});
  });
  it("aborts as soon as progress exceeds the cap",async()=>{
    const {xhr,result}=xhrFixture();xhr.onprogress!({loaded:129,total:0,lengthComputable:false});
    await expect(result).rejects.toThrow("large");expect(xhr.abort).toHaveBeenCalledOnce();
  });
  it("honors cancellation and rejects a changed response URL",async()=>{
    const first=xhrFixture();first.controller.abort();await expect(first.result).rejects.toThrow("read");
    const second=xhrFixture();second.xhr.responseURL="file:///tmp/other.pdf";second.xhr.onload!();
    await expect(second.result).rejects.toThrow("read");
  });
});

describe("the name the reader saves a document under", () => {
  it("is the address's last segment, always as a PDF's file name", () => {
    expect(pdfNameFromUrl("https://example.test/papers/2401.17377v1.pdf")).toBe("2401.17377v1.pdf");
    // arXiv names no extension: pdf.js saved these as "document.pdf".
    expect(pdfNameFromUrl("https://arxiv.org/pdf/2401.17377v2")).toBe("2401.17377v2.pdf");
    expect(pdfNameFromUrl("https://arxiv.org/pdf/2401.17377")).toBe("2401.17377.pdf");
    expect(pdfNameFromUrl("https://example.test/download.php?id=42")).toBe("42.pdf");
    expect(pdfNameFromUrl("https://example.test/download.php")).toBe("example.test.pdf");
    expect(pdfNameFromUrl("https://example.test/Attention%20Is%20All%20You%20Need.PDF")).toBe("Attention Is All You Need.PDF");
    expect(pdfNameFromUrl("https://example.test/")).toBe("example.test.pdf");
    expect(pdfNameFromUrl("file:///Users/me/My%20Paper.pdf")).toBe("My Paper.pdf");
    expect(pdfNameFromUrl("not a url")).toBe("document.pdf");
    // A segment that only says what is served: the query names the document, or a segment up.
    expect(pdfNameFromUrl("https://openreview.net/pdf?id=Hk2aImxAb")).toBe("Hk2aImxAb.pdf");
    expect(pdfNameFromUrl("https://dl.acm.org/doi/pdf/10.1145/3544548.3581225")).toBe("3544548.3581225.pdf");
    expect(pdfNameFromUrl("https://example.test/papers/smith2024/download")).toBe("smith2024.pdf");
    expect(pdfNameFromUrl("https://example.test/view.php?doi=10.1000/xyz123")).toBe("10.1000_xyz123.pdf");
    expect(pdfNameFromUrl("https://example.test/pdf")).toBe("example.test.pdf");
  });
  it("holds no character a file name may not", () => {
    expect(pdfFileName("a/b\\\\c:d*e?.pdf")).toBe("a_b__c_d_e_.pdf");
    expect(pdfFileName("  ..  ")).toBeNull();
    expect(pdfFileName("x".repeat(300))!.length).toBe(204);
  });
  it("reads the file name a response gives, the encoded one first", () => {
    expect(dispositionName('inline; filename="Smith et al. 2024.pdf"')).toBe("Smith et al. 2024.pdf");
    expect(dispositionName("inline; filename=report.pdf")).toBe("report.pdf");
    expect(dispositionName(`attachment; filename="x.pdf"; filename*=UTF-8''%E8%AE%BA%E6%96%87.pdf`)).toBe("论文.pdf");
    expect(dispositionName("inline")).toBeNull();
    expect(dispositionName(null)).toBeNull();
  });
});
