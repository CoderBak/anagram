// lib/webengine/download.ts — the pinned files, fetched resumably and verified as they arrive.
//
// download_modelkit.download_asset in the browser: a file downloads into `<name>.part`;
// a download that stops (a pause, a lost connection, a closed browser) keeps the part,
// and the next attempt hashes what is on disk and asks the server for the rest with a
// Range header. The SHA-256 runs over the bytes as they stream, so the file is verified
// the moment its last byte lands and is renamed into place only then; a mismatch drops
// the part. Every request is anonymous, without credentials or referrer, to exactly the
// pinned address, and follows the host's redirect to its storage. It is a CORS request, which
// Hugging Face and its storage answer with the headers that let the extension read it (under
// the pages' cross-origin isolation too), so the extension holds no permission for the host.
//
// Where the host cannot be reached at all — no answer, no byte, a 5xx — the file's mirrors are
// tried next (hf-mirror.com, for where Hugging Face is blocked), as download_modelkit.py does:
// the part carries across the switch, the hash decides what is kept, and a mirror that worked
// is tried first for the rest of the session's files.
import { yieldToMessages } from "./scheduling";
import { Sha256 } from "./sha256";
import { createSHA256 } from "hash-wasm";
import type { FileStore, FileWriter } from "./storage";
import { MIRROR_HOST, type PinnedFile } from "./pin";
import { downloadParts } from "./wllamaDownload";

export class DownloadPaused extends Error {
  constructor() { super("Download paused"); this.name = "DownloadPaused"; }
}
export class DownloadFailed extends Error {
  /** `unreachable`: the host answered no byte — a network error, a timeout, a 5xx — so another
   *  address of the file is worth trying. A lost connection, a 404 or a bad hash never is. */
  constructor(message: string, public readonly retryable = false, public readonly unreachable = false) { super(message); this.name = "DownloadFailed"; }
}

type Transfer = "parallel" | "resume" | "full";
/** A server may only support an open-ended resume. If even that fails, or
 *  two requests see different versions, start over without a Range header. */
class RangeUnsupported extends Error {
  constructor(readonly fallback: "resume" | "full") { super(); }
}

/** The notice a switch to a mirror leaves, word for word download_modelkit's (the local engine's),
 *  so the setup page reads both engines' alike (lib/backend/engineSetup.ts). */
export const mirrorNotice = (host: string): string => `Hugging Face is unreachable; downloading from ${host}`;
/** The mirror a notice names, or null. */
export function mirrorOf(notice: string | null | undefined): string | null {
  return /^Hugging Face is unreachable; downloading from (\S+)$/.exec(notice ?? "")?.[1] ?? null;
}

export interface DownloadOptions {
  signal?: AbortSignal;
  /** Bytes of this file on disk so far, whenever that changes. */
  onProgress?(bytes: number): void;
  onPhase?(phase: "verifying" | "downloading"): void;
  /** A message worth showing while retrying. */
  onNotice?(message: string): void;
  /** Stands in for fetch, in the suite. */
  transport?: typeof fetch;
  /** Waits between attempts, in ms. */
  retryWaits?: number[];
  /** Shared by a session's downloads: set once a mirror has worked, so the next file starts there. */
  route?: { mirror?: boolean };
  /** How long a request may go without an answer before its host counts as unreachable, in ms. */
  connectTimeout?: number;
  /** How long a body may send nothing before the connection counts as lost, in ms. */
  stallTimeout?: number;
  /** Range size for large files. Zero selects one stream. */
  partSize?: number;
}

const RETRY_WAITS = [2_000, 5_000, 15_000];
/** A blocked host often answers nothing at all, and a browser waits minutes for that. */
const CONNECT_TIMEOUT = 20_000;

/** What stopped a download, in the terms the setup page explains it in (lib/ui/inBrowserEngine.ts):
 *  the connection, a full disk, the server's answer, bytes that were not the pinned ones. */
export type DownloadFailure = "access" | "network" | "storage" | "server" | "damaged" | "other";

/** The kind of failure a DownloadFailed message describes, as the engine passes it on in
 *  its status (`download.error`); the messages are this file's own. */
export function failureKind(message: string | null | undefined): DownloadFailure {
  if (!message) return "other";
  if (/with status (401|403)$/.test(message)) return "access";
  if (/not enough free disk space/.test(message)) return "storage";
  if (/Checksum or size mismatch|larger than its pinned size/.test(message)) return "damaged";
  if (/answered \S+ with status \d+/.test(message)) return "server";
  if (/network request for|connection for \S+ was lost|Incomplete download|unexpected range|sent no body/.test(message)) return "network";
  return "other";
}

/**
 * A disk (or an origin's quota) with no room left. The browser's word for it is
 * QuotaExceededError: the origin-private file system's writes throw it when a quota runs out,
 * and lib/webengine/storage.ts does for a write the disk took only part of or answered with an
 * error code. Chrome's other errors from those writes name the file system's own code.
 */
export function outOfSpace(error: unknown): boolean {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  return name === "QuotaExceededError" || /NO_SPACE|no space (?:left|available)|disk is full/i.test(String(message ?? ""));
}

/** What a full disk stops a download with: never retried, and the part stays for when there is room. */
export const noRoomFor = (name: string): DownloadFailed => new DownloadFailed(`There is not enough free disk space for ${name}`);

/** A body that sends nothing for this long, in ms, is a lost connection (attemptDownload). */
const STALL_TIMEOUT = 60_000;
// wllama's 32 MiB requests. Avoid splitting small files and short resumes.
const PART_SIZE = 32 * 1024 * 1024;

/** The model hub's own hosts (its file CDNs included), the mirror's, and this machine (the
 *  suites serve the files themselves): where a download may end up after its redirects. */
export function fromTheHub(url: string): boolean {
  const host = new URL(url).hostname;
  return /(^|\.)(huggingface\.co|hf\.co|hf-mirror\.com)$/.test(host) || ["127.0.0.1", "localhost", "[::1]"].includes(host);
}

/** HTTPS, or plain HTTP to this machine only (the suites serve the files themselves). */
export function secure(url: string): boolean {
  const parsed = new URL(url);
  return parsed.protocol === "https:" || (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname));
}

interface FileHash {
  update(chunk: Uint8Array): unknown;
  digest(): string;
  reset(): unknown;
}

/** Large downloads are hashed incrementally in the worker, including their saved prefix on resume. */
async function fileHash(bytes: number): Promise<FileHash> {
  if (bytes >= 1024 * 1024) {
    try {
      const hash = await createSHA256();
      return { update: chunk => hash.update(chunk), digest: () => hash.digest("hex"), reset: () => hash.init() };
    } catch { /* WebAssembly unavailable: use the same digest with the JS implementation. */ }
  }
  return new Sha256();
}

/** OPFS reads on the worker are synchronous. Let pause and status messages run between slices. */
async function hashStoredFile(store: FileStore, name: string, bytes: number, signal?: AbortSignal): Promise<FileHash> {
  const hasher = await fileHash(bytes);
  let deadline = performance.now() + 50;
  for await (const chunk of store.stream(name, 2 * 1024 * 1024)) {
    if (signal?.aborted) throw new DownloadPaused();
    hasher.update(chunk);
    if (performance.now() >= deadline) {
      await yieldToMessages();
      if (signal?.aborted) throw new DownloadPaused();
      deadline = performance.now() + 50;
    }
  }
  return hasher;
}

/** Whether a file of the pinned size and hash is already at `name`. */
export async function verifyFile(store: FileStore, entry: PinnedFile, name = entry.name, signal?: AbortSignal): Promise<boolean> {
  if ((await store.size(name)) !== entry.size_bytes) return false;
  return (await hashStoredFile(store, name, entry.size_bytes, signal)).digest() === entry.sha256;
}

/** A file the extension ships (lid.176.ftz), read from the package and checked against its pin. */
export async function readPackaged(entry: PinnedFile): Promise<Uint8Array> {
  const response = await fetch(entry.url);
  if (!response.ok) throw new Error(`${entry.path ?? entry.name} is missing from the extension (status ${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const hasher = new Sha256();
  hasher.update(bytes);
  if (bytes.length !== entry.size_bytes || hasher.digest() !== entry.sha256) throw new Error(`${entry.path ?? entry.name} in the extension is not the pinned file`);
  return bytes;
}

/**
 * Bring `entry` into the store, verified. Resolves when the file is in place; throws
 * DownloadPaused when `signal` aborts (the part stays), DownloadFailed otherwise.
 */
export async function downloadFile(store: FileStore, entry: PinnedFile, options: DownloadOptions = {}): Promise<void> {
  const { signal, onNotice = () => {}, retryWaits = RETRY_WAITS, route = {} } = options;
  const part = `${entry.name}.part`;
  const paused = () => { if (signal?.aborted) throw new DownloadPaused(); };
  paused();
  if (!secure(entry.url)) throw new DownloadFailed("Model downloads require HTTPS");
  const sources = [entry.url, ...(entry.mirrors ?? []).filter(secure)];
  const hostOf = (url: string): string => new URL(url).hostname;
  let source = route.mirror ? Math.max(0, sources.findIndex((url) => hostOf(url) === MIRROR_HOST)) : 0;
  let transfer: Transfer = "parallel";
  if (source > 0) onNotice(mirrorNotice(hostOf(sources[source]!)));
  for (let attempt = 0; ; attempt++) {
    try {
      await attemptDownload(store, { ...entry, url: sources[source]! }, part, options, transfer);
      return;
    } catch (error) {
      paused();
      if (error instanceof DownloadPaused) throw error;
      // A full disk stays full however often it is asked, whichever write found it so.
      if (outOfSpace(error)) throw noRoomFor(entry.path ?? entry.name);
      if (error instanceof RangeUnsupported) {
        transfer = error.fallback;
        attempt--;
        continue;
      }
      // A host that answers nothing: the next address, at once, without spending a retry.
      if (error instanceof DownloadFailed && error.unreachable && source < sources.length - 1) {
        source++;
        if (hostOf(sources[source]!) === MIRROR_HOST) route.mirror = true;
        onNotice(mirrorNotice(hostOf(sources[source]!)));
        attempt--;
        continue;
      }
      const retryable = error instanceof DownloadFailed ? error.retryable : true;
      const wait = retryWaits[attempt];
      if (!retryable || wait === undefined) {
        throw error instanceof DownloadFailed ? error : new DownloadFailed(`Downloading ${entry.path ?? entry.name} failed: ${(error as Error).message}`);
      }
      onNotice(`Retrying ${entry.path ?? entry.name} in ${Math.round(wait / 1000)} s`);
      // Back off to one stream after a connection or throttling failure.
      if (transfer === "parallel") transfer = "resume";
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, wait);
        signal?.addEventListener("abort", done, { once: true });
      });
      paused();
    }
  }
}

async function attemptDownload(store: FileStore, entry: PinnedFile, part: string, options: DownloadOptions, transfer: Transfer): Promise<void> {
  const { signal, onProgress = () => {}, onPhase, stallTimeout = STALL_TIMEOUT, partSize = PART_SIZE } = options;
  const paused = () => { if (signal?.aborted) throw new DownloadPaused(); };
  // Already there, and the pinned bytes exactly.
  if ((await store.size(entry.name)) === entry.size_bytes) {
    onPhase?.("verifying");
    if (await verifyFile(store, entry, entry.name, signal)) {
      // A browser closed between finishing a fallback copy and removing its source.
      await store.delete(part).catch(() => {});
      onProgress(entry.size_bytes);
      return;
    }
    await store.delete(entry.name);
  }
  paused();
  // What an earlier attempt left: hash it to continue the digest, unless it is oversized.
  let offset = (await store.size(part)) ?? 0;
  if (offset > entry.size_bytes) { await store.delete(part); offset = 0; }
  onProgress(offset);
  if (offset > 0) onPhase?.("verifying");
  const hasher = offset > 0 ? await hashStoredFile(store, part, entry.size_bytes, signal) : await fileHash(entry.size_bytes);
  paused();
  if (offset === entry.size_bytes) return finish(store, entry, part, hasher);
  onPhase?.("downloading");
  const first = offset;
  const probe = transfer === "parallel" && Number.isSafeInteger(partSize) && partSize > 0 && entry.size_bytes - first >= 4 * partSize;
  const range = probe || (first > 0 && transfer !== "full");
  const response = await requestBytes(entry, options, signal, range ? { start: first } : undefined);
  const resumed = range && response.status === 206;
  const etag = response.headers.get("ETag");
  let writer: FileWriter;
  try {
    paused();
    // Keep a saved prefix until we have a full response to replace it with.
    if (!resumed && offset > 0) { await store.truncate(part, 0); offset = 0; hasher.reset(); onProgress(0); }
    writer = await store.writer(part, resumed);
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  let oversized = false;
  let deadline = performance.now() + 50;
  const append = async (bytes: Uint8Array) => {
    if (offset + bytes.length > entry.size_bytes) {
      oversized = true;
      throw new DownloadFailed(`${entry.path ?? entry.name} is larger than its pinned size`);
    }
    // A range which arrived early can now be ready all at once. Keep pause
    // and status messages responsive even when the disk and network are fast.
    const slice = 2 * 1024 * 1024;
    for (let at = 0; at < bytes.length; at += slice) {
      if (performance.now() >= deadline) {
        await yieldToMessages();
        deadline = performance.now() + 50;
      }
      paused();
      const chunk = bytes.subarray(at, at + slice);
      hasher.update(chunk);
      await writer.write(chunk);
      offset += chunk.length;
      onProgress(offset);
    }
  };
  try {
    if (probe && resumed && etag && /^"[^"]*"$/.test(etag)) {
      await downloadParts({
        offset: first, total: entry.size_bytes, partSize, signal, write: append,
        async pump(start, end, stop, write) {
          const initial = start === first;
          const partResponse = initial ? response : await requestBytes(entry, options, stop, { start, end, etag });
          await readBytes(partResponse, entry, stop, stallTimeout, write, { length: end - start, initial });
        },
      });
    } else {
      // No byte ranges or no strong validator. Use the original response.
      await readBytes(response, entry, signal, stallTimeout, append);
    }
    paused();
  } catch (error) {
    await writer.close().catch(() => {});
    if (oversized) await store.delete(part).catch(() => {});
    throw error;
  }
  await writer.close();
  if (offset !== entry.size_bytes) throw incomplete(entry);
  onPhase?.("verifying");
  await finish(store, entry, part, hasher);
}

function incomplete(entry: PinnedFile): DownloadFailed {
  return new DownloadFailed(`Incomplete download of ${entry.path ?? entry.name}; partial bytes retained for retry`, true);
}

/** The initial range is open-ended. Every bounded range must match its ETag. */
type ByteRange = { start: number; end?: never; etag?: never } | { start: number; end: number; etag: string };

/** All requests use the same pin, redirect rules and connection deadline. End is exclusive. */
async function requestBytes(entry: PinnedFile, { transport, connectTimeout = CONNECT_TIMEOUT }: DownloadOptions,
  signal: AbortSignal | undefined, range?: ByteRange): Promise<Response> {
  // A failed part on a host that already answered the first request is
  // reason to reduce concurrency there, before contacting another host.
  const initial = range?.end === undefined;
  const connecting = new AbortController();
  const timer = setTimeout(() => connecting.abort(), connectTimeout);
  const request: RequestInit = {
    method: "GET",
    mode: "cors",
    headers: range ? { Range: `bytes=${range.start}-${range.end === undefined ? "" : range.end - 1}` } : {},
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "follow",
    signal: signal ? AbortSignal.any([signal, connecting.signal]) : connecting.signal,
  };
  let response: Response;
  try {
    response = await (transport ? transport(entry.url, request) : fetch(entry.url, request));
  } catch {
    signal?.throwIfAborted();
    const reason = connecting.signal.aborted ? "timed out" : "failed";
    throw new DownloadFailed(`The network request for ${entry.path ?? entry.name} ${reason}`, true, initial);
  } finally { clearTimeout(timer); }
  try {
    signal?.throwIfAborted();
    if (response.url && !(secure(response.url) && fromTheHub(response.url)))
      throw new DownloadFailed(`The download of ${entry.path ?? entry.name} was sent somewhere other than the model's host`);
    if (response.status === 206) {
      const last = (range?.end ?? entry.size_bytes) - 1;
      if (range?.etag !== undefined && response.headers.get("ETag") !== range.etag) throw new RangeUnsupported("full");
      if (response.headers.get("Content-Range") !== `bytes ${range?.start ?? 0}-${last}/${entry.size_bytes}`) {
        if (range) throw new RangeUnsupported(initial ? "full" : "resume");
        throw new DownloadFailed(`The server answered ${entry.path ?? entry.name} with an unexpected range`, true);
      }
    } else if (range && (response.status === 400 || response.status === 416 || (response.status === 200 && range.end !== undefined))) {
      // A proxy can reject the Range header itself, even on the first probe.
      throw new RangeUnsupported(initial ? "full" : "resume");
    } else if (response.status !== 200) {
      const retry = response.status >= 500 || response.status === 408 || response.status === 429;
      throw new DownloadFailed(`The server answered ${entry.path ?? entry.name} with status ${response.status}`, retry, initial && response.status >= 500);
    }
    if (!response.body) throw new DownloadFailed(`The server sent no body for ${entry.path ?? entry.name}`, true);
    return response;
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
}

/** The first open-ended response is cancelled at its part boundary. A bounded
 * range must match its advertised length, including the last short part. */
async function readBytes(response: Response, entry: PinnedFile, signal: AbortSignal | undefined, stallTimeout: number,
  write: (chunk: Uint8Array) => Promise<void>, part?: { length: number; initial: boolean }): Promise<void> {
  const reader = response.body!.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  let received = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      let stalled: ReturnType<typeof setTimeout> | undefined;
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => { stalled = setTimeout(() => reject(new Error("stalled")), stallTimeout); }),
        ]);
      } catch {
        signal?.throwIfAborted();
        throw new DownloadFailed(`The connection for ${entry.path ?? entry.name} was lost`, true);
      } finally { clearTimeout(stalled); }
      signal?.throwIfAborted();
      if (next.done) break;
      let bytes = next.value;
      if (part && received + bytes.byteLength > part.length) {
        if (!part.initial) throw new RangeUnsupported("resume");
        bytes = bytes.subarray(0, part.length - received);
      }
      await write(bytes);
      received += bytes.byteLength;
      if (part?.initial && received === part.length) return;
    }
    if (part && received !== part.length) throw incomplete(entry);
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
  }
}

async function finish(store: FileStore, entry: PinnedFile, part: string, hasher: FileHash): Promise<void> {
  if (hasher.digest() !== entry.sha256) {
    await store.delete(part);
    throw new DownloadFailed(`Checksum or size mismatch for ${entry.path ?? entry.name}`);
  }
  await store.rename(part, entry.name);
}
