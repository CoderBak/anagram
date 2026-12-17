import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createDocumentAuthority } from "../../lib/access/authority";
import { callerRole,ONE_PAGE_SESSION,parseWorkerMessage,permitsMessage,SESSION_PORT,type AccessSender } from "../../lib/access/messages";
import { ACTIONS } from "../../lib/messaging/protocol";

beforeEach(()=>{fakeBrowser.reset();vi.useFakeTimers();});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});
function environment(origins:string[]=["https://top.test/*","https://frame.test/*"]) {
  let connect:(port:never)=>void=()=>{};
  vi.spyOn(fakeBrowser.runtime.onConnect,"addListener").mockImplementation((fn)=>{connect=fn as typeof connect;});
  vi.spyOn(fakeBrowser.permissions,"getAll").mockImplementation(async()=>({origins,permissions:[]}));
  const sent=vi.spyOn(fakeBrowser.tabs,"sendMessage").mockResolvedValue(undefined);
  const authority=createDocumentAuthority();authority.install();
  const open=(sender:AccessSender,session=crypto.randomUUID())=>{
    let receive:(v:unknown)=>void=()=>{},disconnect=()=>{};
    const port={name:SESSION_PORT,sender,onMessage:{addListener:(fn:typeof receive)=>receive=fn},onDisconnect:{addListener:(fn:typeof disconnect)=>disconnect=fn},postMessage:vi.fn(),disconnect:vi.fn(()=>disconnect())};
    connect(port as never);receive({session});return {session,port,close:()=>disconnect(),say:(value:unknown)=>receive(value)};
  };
  return {authority,open,sent,withdraw:(origin:string)=>{origins=origins.filter((x)=>x!==origin);authority.revoke([origin]);}};
}
function sender(frameId=0,url="https://top.test/article",documentId:string|undefined="doc-top"):AccessSender {
  return {id:fakeBrowser.runtime.id,url,origin:new URL(url).origin,frameId,documentId,tab:{id:7,url:"https://top.test/article"}};
}
describe("document-scoped authorization",()=>{
  it("invites a missing granted document to reconnect but authorizes it only after a handshake", async () => {
    const {authority, open} = environment(), source = sender(), session = crypto.randomUUID();
    expect(await authority.canReconnect(source, session)).toBe(true);
    expect(await authority.authorize(source, session)).toBeNull();
    const port = open(source, session);
    const record = await authority.authorize(source, session);
    expect(record).toMatchObject({documentId: source.documentId, session});
    expect(await authority.canReconnect(source, session)).toBe(false);
    expect(await authority.canReconnect(source, crypto.randomUUID())).toBe(false);
    expect(await authority.canReconnect({...source, documentId: "replaced"}, session)).toBe(false);
    expect(port.port.disconnect).not.toHaveBeenCalled();
    port.close();
    expect(await authority.canReconnect(source, session)).toBe(true);
    open(source, session);
    expect((await authority.authorize(source, session))?.documentKey).not.toBe(record!.documentKey);
  });
  it("never recovers foreign, inactive or ungranted senders, or an expired activeTab grant", async () => {
    const {authority, open, withdraw} = environment(), source = sender(), session = crypto.randomUUID();
    expect(await authority.canReconnect(source, undefined)).toBe(false);
    for (const bad of [{...source, id: "foreign"}, {...source, documentLifecycle: "cached"},
      {...source, origin: "null"}, {...source, frameId: undefined}, sender(1, "https://other.test/")])
      expect(await authority.canReconnect(bad, session)).toBe(false);
    withdraw("https://top.test/*");
    expect(await authority.canReconnect(source, session)).toBe(false);
    authority.grantOnce({tabId: 7, frameId: 0, documentId: source.documentId, url: source.url!, session});
    expect(await authority.canReconnect(source, session)).toBe(true);
    expect(await authority.canReconnect({...source, documentId: "later"}, session)).toBe(false);
    open(source, session).close();
    expect(await authority.canReconnect(source, session)).toBe(false);
  });
  it("rechecks access when a site is revoked during a reconnect", async () => {
    const {authority, withdraw} = environment(), source = sender(), session = crypto.randomUUID();
    const read = Promise.withResolvers<{origins: string[], permissions: []}>();
    vi.mocked(fakeBrowser.permissions.getAll).mockImplementationOnce(() => read.promise);
    const pending = authority.canReconnect(source, session);
    withdraw("https://top.test/*");
    read.resolve({origins: ["https://top.test/*"], permissions: []});
    expect(await pending).toBe(false);
    expect(await authority.canReconnect(source, session)).toBe(false);
  });
  it("shares a transient permission read retry and does not cache an outage as a denial", async () => {
    const {authority} = environment(), source = sender(), session = crypto.randomUUID();
    const read = vi.mocked(fakeBrowser.permissions.getAll);
    const fail = async () => { throw new Error("permissions temporarily unavailable"); };
    read.mockImplementationOnce(fail);
    const check = () => authority.canReconnect(source, session);
    expect(await Promise.all([check(), check(), check()])).toEqual([true, true, true]);
    expect(read).toHaveBeenCalledTimes(2);
    authority.grantsAdded();
    read.mockImplementationOnce(fail).mockImplementationOnce(fail);
    await expect(check()).rejects.toThrow("temporarily unavailable");
    expect(await check()).toBe(true);
  });
  it("rechecks an ongoing one-page run once, in the exact browser document, before reconnecting", async () => {
    const {authority, open} = environment([]), source = sender(), session = crypto.randomUUID();
    const execute = vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(async () =>
      [{documentId: source.documentId, frameId: 0, result: session}]);
    const allowed = () => authority.canReconnect(source, session);
    expect(await Promise.all([allowed(), allowed(), allowed()])).toEqual([true, true, true]);
    expect(execute).toHaveBeenCalledExactlyOnceWith({
      target: {tabId: 7, documentIds: ["doc-top"]}, func: expect.any(Function), args: [ONE_PAGE_SESSION],
    });
    expect(await authority.authorize(source, session)).toBeNull();
    open(source, session);
    expect(await authority.authorize(source, session)).not.toBeNull();
    expect(execute).toHaveBeenCalledOnce();
    authority.forget(7);
    expect(authority.hasOnce(7)).toBe(false);
  });
  it("never substitutes another frame, session or document for the one the user invoked", async () => {
    const {authority} = environment([]), source = sender(), session = crypto.randomUUID();
    const valid = {documentId: source.documentId, frameId: 0, result: session};
    const execute = vi.spyOn(fakeBrowser.scripting, "executeScript")
      .mockImplementationOnce(async () => [{...valid, documentId: "different"}])
      .mockImplementationOnce(async () => [{...valid, frameId: 2}])
      .mockImplementationOnce(async () => [{...valid, result: crypto.randomUUID()}])
      .mockImplementationOnce(async () => { throw new Error("activeTab ended"); });
    expect(await authority.canReconnect({...source, documentId: undefined}, session)).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    for (let i = 0; i < 4; i++) expect(await authority.canReconnect(source, session)).toBe(false);
    expect(execute).toHaveBeenCalledTimes(4);
    expect(authority.hasOnce(7)).toBe(false);
  });
  it.each(["navigation", "revocation"])("ignores a one-page check completed after %s", async change => {
    const {authority, withdraw} = environment([]), source = sender(), session = crypto.randomUUID();
    const pending = Promise.withResolvers<void>();
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementationOnce(async () => {
      await pending.promise;
      return [{documentId: source.documentId, frameId: 0, result: session}];
    });
    const reply = authority.canReconnect(source, session);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakeBrowser.scripting.executeScript).toHaveBeenCalledOnce();
    if (change === "navigation") authority.forget(7); else withdraw("https://top.test/*");
    pending.resolve();
    expect(await reply).toBe(false);
    expect(authority.hasOnce(7)).toBe(false);
  });
  it("will not let a delayed permission read replace another live document", async () => {
    const {authority, open} = environment(), source = sender();
    const read = Promise.withResolvers<{origins: string[], permissions: []}>();
    vi.mocked(fakeBrowser.permissions.getAll).mockImplementationOnce(() => read.promise);
    const pending = authority.canReconnect(source, crypto.randomUUID());
    const other = {...source, documentId: "other"};
    const current = open(other);
    read.resolve({origins: ["https://top.test/*"], permissions: []});
    expect(await pending).toBe(false);
    expect(await authority.authorize(other, current.session)).not.toBeNull();
  });
  it("tracks only injected tabs in a persistent Firefox background and forgets them on navigation", () => {
    const firefox = createDocumentAuthority(true);
    const worker = createDocumentAuthority(false);
    expect(worker.mayHaveReader(7)).toBe(true);
    expect(firefox.mayHaveReader(7)).toBe(false);
    firefox.injected(7);
    expect(firefox.mayHaveReader(7)).toBe(true);
    expect(firefox.mayHaveReader(8)).toBe(false);
    firefox.forget(7, 2000);
    expect(firefox.mayHaveReader(7)).toBe(false);
  });
  it("retires a closed tab without disconnecting its port twice", async () => {
    const env = environment(), source = sender(), active = env.open(source);
    const access = await env.authority.authorize(source, active.session);
    env.authority.forget(7);
    active.close();
    expect(access?.signal.aborted).toBe(true);
    expect(active.port.disconnect).not.toHaveBeenCalled();
  });
  it("cancels superseded views in either message order while keeping a one-off document grant", async () => {
    const env = environment([]);
    const source = sender();
    const port = env.open(source);
    env.authority.grantOnce({tabId: 7, frameId: 0, documentId: source.documentId, url: source.url!, session: port.session});
    const access = (await env.authority.authorize(source, port.session))!;
    const old = access.scoringSignal(0);
    port.say({session: crypto.randomUUID(), scoringView: 1});
    expect(old.aborted).toBe(false);
    port.say({session: port.session, scoringView: 1});
    expect(old.aborted).toBe(true);
    const next = access.scoringSignal(1);
    const current = access.scoringSignal(2);
    expect(next.aborted).toBe(true);
    port.say({session: port.session, scoringView: 1});
    expect(access.scoringSignal(1).aborted).toBe(true);
    expect(current.aborted).toBe(false);
    expect(access.scoringSignal()).toBe(access.signal);
    expect(await env.authority.authorize(source, port.session)).toBe(access);
    port.close();
    expect(current.aborted).toBe(true);
  });
  it("withdraws a cross-origin iframe immediately while retaining its granted parent",async()=>{
    const env=environment(),top=sender(),child=sender(3,"https://frame.test/embed","doc-child");
    const a=env.open(top),b=env.open(child);
    const parent=await env.authority.authorize(top,a.session),frame=await env.authority.authorize(child,b.session);
    expect(parent).not.toBeNull();expect(frame).not.toBeNull();
    env.withdraw("https://frame.test/*");
    expect(frame!.signal.aborted).toBe(true);expect(parent!.signal.aborted).toBe(false);
    expect(env.sent).toHaveBeenCalledWith(7,{action:ACTIONS.TEARDOWN},{documentId:"doc-child"});
    expect(await env.authority.authorize(child,b.session)).toBeNull();
    const renewed=env.open(child);expect(await env.authority.authorize(child,renewed.session)).toBeNull();
  });
  it("addresses the frame when the browser has no document ID", async () => {
    const env = environment();
    const child = {...sender(3, "https://frame.test/embed"), documentId: undefined};
    const port = env.open(child);
    expect(await env.authority.authorize(child, port.session)).not.toBeNull();
    env.withdraw("https://frame.test/*");
    expect(env.sent).toHaveBeenCalledWith(7, {action: ACTIONS.TEARDOWN}, {frameId: 3});
  });
  it("serves at most 128 documents of one tab, so a page of tiny frames cannot take every other tab's place",async()=>{
    const env=environment();
    const frames=Array.from({length:200},(_,i)=>{const s=sender(i+1,"https://frame.test/embed",`doc-${i}`);return {s,port:env.open(s)};});
    const served=frames.filter((f)=>!f.port.port.disconnect.mock.calls.length).length;
    expect(served).toBe(128);
    // Another tab still gets its own.
    const other={...sender(0,"https://top.test/other","doc-other"),tab:{id:8,url:"https://top.test/other"}};
    const port=env.open(other);
    expect(port.port.disconnect).not.toHaveBeenCalled();
    expect(await env.authority.authorize(other,port.session)).not.toBeNull();
  });
  it("rejects another frame, document, origin or extension using a copied session",async()=>{
    const env=environment(),source=sender(),port=env.open(source);
    for(const forged of [{...source,frameId:2},{...source,documentId:"new"},{...source,url:"https://other.test/"},{...source,id:"foreign"}])
      expect(await env.authority.authorize(forged,port.session)).toBeNull();
  });
  it("binds activeTab to a Firefox document port, not a reusable tab or URL",async()=>{
    const env=environment([]),source=sender(0,"https://top.test/article",undefined),port=env.open(source);
    expect(await env.authority.authorize(source,port.session)).toBeNull();
    env.authority.grantOnce({tabId:7,frameId:0,url:source.url!,session:port.session});
    const granted=await env.authority.authorize(source,port.session);expect(granted).not.toBeNull();
    port.close();expect(granted!.signal.aborted).toBe(true);
    const reloaded=env.open(source);expect(await env.authority.authorize(source,reloaded.session)).toBeNull();
  });
  it("rejects a permission check that completes after revocation",async()=>{
    const env=environment(),source=sender(),port=env.open(source);
    let finish!:(value:{origins:string[];permissions:[]})=>void;
    vi.mocked(fakeBrowser.permissions.getAll).mockImplementation(()=>new Promise((r)=>finish=r));
    const pending=env.authority.authorize(source,port.session);
    env.authority.revoke(["https://top.test/*"]);finish({origins:["https://top.test/*"],permissions:[]});
    expect(await pending).toBeNull();
  });
  it("reads the grants once for many messages, and again once a site is granted",async()=>{
    const env=environment(),source=sender(),port=env.open(source),getAll=vi.mocked(fakeBrowser.permissions.getAll);
    for(let i=0;i<3;i++)expect(await env.authority.authorize(source,port.session)).not.toBeNull();
    expect(getAll).toHaveBeenCalledOnce();
    env.authority.grantsAdded();
    expect(await env.authority.authorize(source,port.session)).not.toBeNull();
    expect(getAll).toHaveBeenCalledTimes(2);
  });
  it("does not keep grants that were read across a withdrawal",async()=>{
    const env=environment(),source=sender(),port=env.open(source);
    let finish!:(value:{origins:string[];permissions:[]})=>void;
    vi.mocked(fakeBrowser.permissions.getAll).mockImplementationOnce(()=>new Promise((r)=>finish=r));
    const pending=env.authority.authorize(source,port.session);
    env.withdraw("https://top.test/*");finish({origins:["https://top.test/*"],permissions:[]});
    expect(await pending).toBeNull();
    const reopened=env.open(source);expect(await env.authority.authorize(source,reopened.session)).toBeNull();
  });
  it("authorizes a srcdoc, about:blank or blob: frame by the origin its granted page gave it, and withdraws it with that page",async()=>{
    const env=environment();
    const frame=(url:string,origin:string|undefined,frameId:number):AccessSender=>
      ({id:fakeBrowser.runtime.id,url,origin,frameId,documentId:`doc-${frameId}`,tab:{id:7,url:"https://top.test/article"}});
    const inherited=[frame("about:srcdoc","https://top.test",4),frame("about:blank","https://top.test",5),frame("blob:https://top.test/0b5c6f1e-0000-4000-8000-000000000000","https://top.test",6)];
    const records=[];
    for(const source of inherited){
      expect(callerRole(source,fakeBrowser.runtime.id,fakeBrowser.runtime.getURL("/"))).toBe("content");
      const port=env.open(source),record=await env.authority.authorize(source,port.session);
      expect(record?.url).toBe("https://top.test/");records.push(record!);
    }
    // An opaque origin (a sandboxed frame, a data: URL) speaks for no site, nor does a frame
    // whose browser gives no origin (Firefox), nor one whose page was never granted.
    for(const source of [frame("about:srcdoc","null",8),frame("data:text/html,x","null",9),frame("about:srcdoc",undefined,10),frame("about:srcdoc","https://other.test",11)]){
      const port=env.open(source);expect(await env.authority.authorize(source,port.session)).toBeNull();
    }
    env.withdraw("https://top.test/*");
    expect(records.every((record)=>record.signal.aborted)).toBe(true);
  });
  it("allows trusted pasted text without a tab, but not an arbitrary extension page",async()=>{
    const env=environment([]),paste={id:fakeBrowser.runtime.id,url:fakeBrowser.runtime.getURL("/paste.html")};
    expect(await env.authority.canReconnect(paste, crypto.randomUUID())).toBe(true);
    expect(await env.authority.canReconnect({...sender(),url:fakeBrowser.runtime.getURL("/reader.html")},crypto.randomUUID())).toBe(true);
    const p=env.open(paste);expect(await env.authority.authorize(paste,p.session)).not.toBeNull();
    const reader={...paste,url:fakeBrowser.runtime.getURL("/unexpected.html")};
    expect(await env.authority.canReconnect(reader,crypto.randomUUID())).toBe(false);
    expect(callerRole(reader,fakeBrowser.runtime.id,fakeBrowser.runtime.getURL("/"))).toBeNull();
  });
});
describe("a document that a new one replaced",()=>{
  it("keeps its session a moment, to say its last, and the new document's session is its own",async()=>{
    const env=environment(),old=sender(),fresh=sender(0,"https://top.test/next","doc-next");
    const a=env.open(old),before=(await env.authority.authorize(old,a.session))!;
    env.authority.forget(7,2000);
    expect(before.signal.aborted).toBe(false);
    const b=env.open(fresh),after=(await env.authority.authorize(fresh,b.session))!;
    vi.advanceTimersByTime(2000);
    expect(before.signal.aborted).toBe(true);
    expect(after.signal.aborted).toBe(false);
  });
});

describe("a document's messages on its session port",()=>{
  it("reach the handler with the document they came from, and may be acted on after the page closed its port, not after its access was withdrawn",async()=>{
    const env=environment(),top=sender(),heard:unknown[]=[];
    env.authority.setPortHandler((record,from,value)=>heard.push([record.session,from.frameId,value]));
    const doc=env.open(top);
    doc.say({action:"statsRecord",session:doc.session});
    expect(heard).toEqual([[doc.session,0,{action:"statsRecord",session:doc.session}]]);
    const record=(await env.authority.authorize(top,doc.session))!;
    doc.close();
    expect(await env.authority.allowsPort(record,top)).toBe(true);
    // Another document, or the same one with its access withdrawn, may not.
    expect(await env.authority.allowsPort(record,sender(0,"https://top.test/article","doc-other"))).toBe(false);
    const again=env.open(top),live=(await env.authority.authorize(top,again.session))!;
    env.withdraw("https://top.test/*");
    expect(await env.authority.allowsPort(live,top)).toBe(false);
  });
});

describe("worker message schema and roles",()=>{
  const score=()=>({action:ACTIONS.SCORE_BATCH,req:{v:"3.0",session:"scan",priority:"viewport",blocks:[{id:"one",text:"Paragraph"}]}});
  it("bounds requests before hashing or scheduling",()=>{
    expect(parseWorkerMessage(score())).not.toBeNull();
    for(const change of [{priority:"urgent"},{session:"x".repeat(65)},{blocks:Array.from({length:257},(_,i)=>({id:String(i),text:"x"}))},{blocks:[{id:"one",text:"x".repeat(16001)}]},{blocks:[{id:"one",text:"x"},{id:"one",text:"y"}]},{blocks:Array.from({length:17},(_,i)=>({id:String(i),text:"x".repeat(16000)}))}])
      expect(parseWorkerMessage({...score(),req:{...score().req,...change}})).toBeNull();
    expect(parseWorkerMessage({...score(),tabId:99})).toBeNull();
  });
  it("bounds token counts like scores, and lets only the pages that score ask for them",()=>{
    const count=(texts:unknown)=>parseWorkerMessage({action:ACTIONS.COUNT_TOKENS,texts});
    expect(count(["One sentence. ","Two."])).not.toBeNull();
    for(const texts of [[],Array.from({length:513},()=>"x"),["x".repeat(16001)],Array.from({length:17},()=>"x".repeat(16000)),[7]])expect(count(texts)).toBeNull();
    const msg=count(["One."])!;
    for(const role of ["content","reader","paste"] as const)expect(permitsMessage(role,msg,sender())).toBe(true);
    for(const role of ["popup","options","onboarding"] as const)expect(permitsMessage(role,msg,sender())).toBe(false);
  });
  it("allows only Settings to mutate caches and only the popup to name a target tab",()=>{
    const clear=parseWorkerMessage({action:ACTIONS.CLEAR_CACHE})!,tab=parseWorkerMessage({action:ACTIONS.ANALYZE_TAB,tabId:99})!;
    for(const role of ["content","reader","popup","onboarding","paste"] as const)expect(permitsMessage(role,clear,sender())).toBe(false);
    expect(permitsMessage("options",clear,sender())).toBe(true);
    expect(permitsMessage("content",tab,sender())).toBe(false);expect(permitsMessage("popup",tab,sender())).toBe(true);
    const pdf=parseWorkerMessage({action:ACTIONS.OPEN_PDF_READER,url:"https://other.test/a.pdf",tabId:99})!;
    expect(permitsMessage("content",pdf,sender())).toBe(false);
  });
  it("allows local sources only in privileged reader/popup operations, never content announcements",()=>{
    const open=parseWorkerMessage({action:ACTIONS.OPEN_PDF_READER,tabId:7,url:"file:///tmp/book.pdf"})!;
    expect(open).not.toBeNull();expect(permitsMessage("popup",open,sender())).toBe(true);
    expect(permitsMessage("content",open,sender())).toBe(false);
    expect(parseWorkerMessage({action:ACTIONS.OPEN_PDF_READER,tabId:7,url:"file://server/share/book.pdf"})).toBeNull();
    expect(parseWorkerMessage({action:ACTIONS.PDF_TAB_OPENED,url:"file:///tmp/book.pdf",contentType:"application/pdf",protocol:"file:",navigationType:"navigate"})).toBeNull();
    const status=parseWorkerMessage({action:ACTIONS.GET_PDF_STATUS,tabId:7})!;
    expect(permitsMessage("popup",status,sender())).toBe(true);expect(permitsMessage("content",status,sender())).toBe(false);
  });
  it("only lets the popup request automatic reading for a single web origin",()=>{
    const request = (pattern: string) => parseWorkerMessage({action:ACTIONS.ENABLE_SITE, pattern});
    const site = request("https://www.example.org/*")!;
    expect(site).not.toBeNull();
    expect(permitsMessage("popup", site, sender())).toBe(true);
    for (const role of ["content", "reader", "options", "onboarding", "paste", "stats"] as const) {
      expect(permitsMessage(role, site, sender())).toBe(false);
    }
    for (const pattern of ["https://*/*", "https://*.example.org/*", "file:///*", "<all_urls>",
      "https://example.org/path", "https://chromewebstore.google.com/*", "https://me@example.org/*"]) {
      expect(request(pattern),pattern).toBeNull();
    }
    expect(parseWorkerMessage({action:ACTIONS.ENABLE_SITE,pattern:"https://example.org/*",frames:["https://*/*"]})).toBeNull();
  });
  it.each([ACTIONS.READ_FRAME, ACTIONS.RESTORED_ACCESS])("accepts %s only for the calling content frame",action=>{
    const read=parseWorkerMessage({action})!;
    expect(read).not.toBeNull();
    expect(parseWorkerMessage({action,tabId:7})).toBeNull();
    expect(parseWorkerMessage({action,url:"https://other.test"})).toBeNull();
    expect(permitsMessage("content",read,sender(3))).toBe(true);
    expect(permitsMessage("content",read,sender(0))).toBe(true);
    for(const role of ["reader","popup","options","onboarding","paste","stats"] as const)expect(permitsMessage(role,read,sender(3))).toBe(false);
  });
  it("rejects subframe badge writes and PDF announcements that differ from the sender",()=>{
    const msg=parseWorkerMessage({action:ACTIONS.PDF_TAB_OPENED,url:"https://top.test/file.pdf",contentType:"application/pdf",protocol:"https:",navigationType:"navigate"})!;
    expect(permitsMessage("content",msg,sender())).toBe(false);
    expect(permitsMessage("content",parseWorkerMessage({action:ACTIONS.UPDATE_BADGE,flagged:2})!,sender(2))).toBe(false);
    for(const flagged of [-1,0.1,NaN,Infinity])expect(parseWorkerMessage({action:ACTIONS.UPDATE_BADGE,flagged})).toBeNull();
  });
});
