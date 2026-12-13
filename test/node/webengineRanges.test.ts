import { describe, expect, it } from "vitest";
import { downloadFile, DownloadPaused, type DownloadOptions } from "../../lib/webengine/download";
import { sha256Hex } from "../../lib/webengine/sha256";
import { MemoryStore } from "../../lib/webengine/storage";
import { FullDisk } from "./webengineFake";

const data = Uint8Array.from({ length: 173 }, (_, i) => i);
const entry = { name: "weights", size_bytes: data.length, url: "https://huggingface.co/weights", sha256: sha256Hex(data) };
const part = "weights.part";
const options: DownloadOptions = { partSize: 24, retryWaits: [] };

interface RequestRange {
  start: number;
  end: number;
  signal: AbortSignal;
  header: string | null;
}

function reply({ start, end }: RequestRange, body: BodyInit = data.slice(start, end), tag = '"etag"') {
  return new Response(body, { status: 206, headers: {
    "Content-Range": `bytes ${start}-${end - 1}/${data.length}`, "ETag": tag,
  } });
}

function server(respond: (request: RequestRange) => Response | Promise<Response> = reply) {
  const requests: RequestRange[] = [];
  const transport: typeof fetch = async (input, init) => {
    expect(input).toBe(entry.url);
    expect(init).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", mode: "cors" });
    const header = new Headers(init!.headers).get("range");
    const match = header?.match(/^bytes=(\d+)-(\d*)$/);
    const r = { start: Number(match?.[1] ?? 0), end: match?.[2] ? Number(match[2]) + 1 : data.length, signal: init!.signal!, header };
    requests.push(r);
    return respond(r);
  };
  return { requests, transport };
}

describe("parallel detector transfer", () => {
  it("bounds read-ahead and writes in order when the first response stalls midway", async () => {
    const store = new MemoryStore();
    let first!: ReadableStreamDefaultController<Uint8Array>;
    const progress: number[] = [];
    const { requests, transport } = server(r => r.start ? reply(r) : reply(r, new ReadableStream({
      start(c) { first = c; c.enqueue(data.slice(0, 7)); },
    })));
    const work = downloadFile(store, entry, { ...options, transport, onProgress: n => progress.push(n) });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(requests.map(r => r.header)).toEqual(["bytes=0-", "bytes=24-47", "bytes=48-71"]);
    expect(await store.read(part)).toEqual(data.slice(0, 7));
    first.enqueue(data.slice(7));
    await work;
    expect(requests.map(r => r.start)).toEqual([0, 24, 48, 72, 96, 120, 144, 168]);
    expect(requests.at(-1)?.end).toBe(173);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(173);
    expect(await store.list()).toEqual([entry.name]);
    expect(await store.read(entry.name)).toEqual(data);
  });

  it("pauses all readers and restarts at the existing prefix, including a partial first range", async () => {
    const store = new MemoryStore();
    const pause = new AbortController();
    const first = server(r => reply(r, new ReadableStream({
      start(c) { c.enqueue(data.slice(r.start, r.start + 7)); },
    })));
    const work = downloadFile(store, entry, { ...options, transport: first.transport, signal: pause.signal,
      onProgress: n => { if (n === 7) pause.abort(); } });
    await expect(work).rejects.toBeInstanceOf(DownloadPaused);
    expect(first.requests).toHaveLength(3);
    expect(first.requests.every(r => r.signal.aborted)).toBe(true);
    expect(await store.read(part)).toEqual(data.slice(0, 7));
    const resume = server();
    await downloadFile(store, entry, { ...options, transport: resume.transport });
    expect(resume.requests.slice(0, 3).map(r => r.header)).toEqual(["bytes=7-", "bytes=31-54", "bytes=55-78"]);
    expect(await store.read(entry.name)).toEqual(data);
  });

  it.each(["", "unquoted", 'W/"weak"'])("uses one stream without a strong validator (%s)", async tag => {
    const store = new MemoryStore();
    const { requests, transport } = server(r => reply(r, undefined, tag));
    await downloadFile(store, entry, { ...options, transport });
    expect(requests).toHaveLength(1);
    expect(await store.read(entry.name)).toEqual(data);
  });

  it("still works through a proxy that rejects any Range header as a bad request", async () => {
    const store = new MemoryStore();
    const { requests, transport } = server(r => r.header ? new Response(null, { status: 400 }) : new Response(data));
    await downloadFile(store, entry, { ...options, transport });
    expect(requests.map(r => r.header)).toEqual(["bytes=0-", null]);
    expect(await store.read(entry.name)).toEqual(data);
  });

  it.each([401, 403, 404])("does not retry an HTTP %i as a range failure", async status => {
    const { requests, transport } = server(() => new Response(null, { status }));
    await expect(downloadFile(new MemoryStore(), entry, { transport, partSize: 24, retryWaits: [0] }))
      .rejects.toThrow("status " + status);
    expect(requests.map(r => r.header)).toEqual(["bytes=0-"]);
  });

  it.each(["invalid", "rejected"])("retries a missing or unusable range without a Range header (%s)", async cause => {
    const store = new MemoryStore();
    await store.replace(part, data.slice(0, 15));
    const { requests, transport } = server(r => {
      if (!r.header) return new Response(data);
      return cause === "rejected" ? new Response(null, { status: 416 }) : reply({ ...r, start: 0 });
    });
    await downloadFile(store, entry, { ...options, transport });
    expect(requests.map(r => r.header)).toEqual(["bytes=15-", null]);
    expect(await store.read(entry.name)).toEqual(data);
  });

  it("replaces a saved prefix after a version change, even if the full response is a 206", async () => {
    const store = new MemoryStore();
    await store.replace(part, new Uint8Array(15));
    const { requests, transport } = server(r => {
      if (!r.header) return reply(r);
      return reply(r, new Uint8Array(r.end - r.start), r.start === 15 ? '"old"' : '"new"');
    });
    await downloadFile(store, entry, { ...options, transport });
    expect(requests.at(-1)?.header).toBeNull();
    expect(await store.read(entry.name)).toEqual(data);
  });

  it("keeps the prefix if a rejected resume is followed by an outage", async () => {
    const store = new MemoryStore();
    await store.replace(part, data.slice(0, 15));
    const { requests, transport } = server(r => new Response(null, { status: r.header ? 416 : 503 }));
    await expect(downloadFile(store, entry, { ...options, transport })).rejects.toThrow(/status 503/);
    expect(requests.map(r => r.header)).toEqual(["bytes=15-", null]);
    expect(await store.read(part)).toEqual(data.slice(0, 15));
  });

  it("drains and reuses a bounded buffer when later ranges arrive in small chunks", async () => {
    const store = new MemoryStore();
    const releases = Promise.withResolvers<void>();
    const advanced: number[] = [];
    const { transport } = server(r => {
      let cursor = r.start;
      return reply(r, new ReadableStream({
        async pull(c) {
          if (!r.start) await releases.promise;
          if (cursor === r.end) { c.close(); return; }
          const end = Math.min(r.end, cursor + 4);
          c.enqueue(data.slice(cursor, end));
          cursor = end;
          if (r.start === 24) advanced.push(cursor);
        },
      }, { highWaterMark: 0 }));
    });
    const transfer = downloadFile(store, entry, { ...options, transport });
    await new Promise(resolve => setTimeout(resolve, 0));
    // Half a part buffered, then one read waiting for the first writer.
    expect(advanced).toEqual([28, 32, 36, 40]);
    releases.resolve();
    await transfer;
    expect(await store.read(entry.name)).toEqual(data);
  });

  it.each(["etag", "bounds", "ignored", "unsupported", "oversized"])("recovers with a single stream on %s", async cause => {
    const store = new MemoryStore();
    const { requests, transport } = server(r => {
      if (r.start !== 24 || r.end === data.length) return reply(r);
      if (cause === "etag") return reply(r, new Uint8Array(24), '"changed"');
      if (cause === "ignored") return new Response(data);
      if (cause === "unsupported") return new Response(null, { status: 416 });
      if (cause === "oversized") return reply(r, new Uint8Array(25));
      return reply({ ...r, end: r.end + 1 }, new Uint8Array(24));
    });
    await downloadFile(store, entry, { ...options, transport });
    expect(requests.at(-1)?.end).toBe(data.length);
    expect(requests.at(-1)!.start).toBeLessThanOrEqual(24);
    expect(await store.read(entry.name)).toEqual(data);
  });

  it("cancels the other readers if a range is redirected outside the hub", async () => {
    const store = new MemoryStore();
    const { requests, transport } = server(r => {
      const response = reply(r, new ReadableStream());
      if (r.start === 24) Object.defineProperty(response, "url", { value: "https://elsewhere.example/weights" });
      return response;
    });
    await expect(downloadFile(store, entry, { ...options, transport })).rejects.toThrow(/other than the model's host/);
    expect(requests[2]?.signal.aborted).toBe(true);
    expect(await store.size(entry.name)).toBeNull();
  });

  it.each([408, 429, 503, "cut", "stall", "fetch abort", "read abort"])("backs off to one stream on the same host after %s", async cause => {
    const store = new MemoryStore();
    const { requests, transport } = server(r => {
      if (r.start !== 24 || r.end === data.length) return reply(r);
      if (typeof cause === "number") return new Response(null, { status: cause });
      // A transport can abort a request without the user pressing Pause.
      const abort = new DOMException("connection closed", "AbortError");
      if (cause === "fetch abort") throw abort;
      if (cause === "read abort") return reply(r, new ReadableStream({ start(c) { c.error(abort); } }));
      return reply(r, cause === "cut" ? data.slice(24, 27) : new ReadableStream());
    });
    const pin = { ...entry, mirrors: ["https://hf-mirror.com/weights"] };
    await downloadFile(store, pin, { ...options, transport, stallTimeout: 25, retryWaits: [0] });
    expect(requests.at(-1)?.end).toBe(data.length);
    expect(await store.read(entry.name)).toEqual(data);
  });

  it("drops a completed file if a range silently returned the wrong bytes", async () => {
    const store = new MemoryStore();
    const { transport } = server(r => r.start === 48 ? reply(r, new Uint8Array(24)) : reply(r));
    await expect(downloadFile(store, entry, { ...options, transport })).rejects.toThrow(/Checksum/);
    expect(await store.list()).toEqual([]);
  });

  it("never starts another transfer after a failed disk write", async () => {
    const store = new FullDisk(25);
    const { transport } = server();
    await expect(downloadFile(store, entry, { ...options, transport, retryWaits: [0] })).rejects.toThrow(/free disk space/);
    expect(await store.read(part)).toEqual(data.slice(0, 24));
  });
});
