// lib/webengine/storage.ts — where the in-browser engine keeps its model files.
//
// The origin-private file system (OPFS) of the extension's own origin: a file system
// only this extension can open, on disk, outside any quota prompt for an installed
// extension, with random-access reads and appends through synchronous access handles in
// a worker, and a file handed to the runtime as a Blob that it reads a tensor at a time.
// Cache Storage would hold the same bytes but only whole responses: no appending to a
// partial download. The engine's directory holds the verified files, `.part` files of
// unfinished downloads and `state.json` (settings, and which files were verified).
// `FileStore` is the seam; the suite runs the engine on the in-memory store.
import { yieldToMessages } from "./scheduling";

export interface FileWriter {
  /** Throws QuotaExceededError when the disk has no room for the chunk (lib/webengine/download.ts outOfSpace). */
  write(chunk: Uint8Array): Promise<void>;
  /** Flush and close, keeping the file; the file is closed even when the flush fails. */
  close(): Promise<void>;
}

export interface FileStore {
  /** The file's size, or null when there is no such file. */
  size(name: string): Promise<number | null>;
  /** The whole file. */
  read(name: string): Promise<Uint8Array>;
  /** Stream slices straight from disk during session creation, then release the file lock. */
  withFile<T>(name: string, use: (file: Blob) => Promise<T>): Promise<T>;
  /** The file's bytes from the start, in chunks. */
  stream(name: string, chunkBytes?: number): AsyncIterable<Uint8Array>;
  /** A writer at the end of the file (`append`), or over it from its start: cut to what was
   *  written when it is closed. After a failed write, keep the bytes the disk accepted. */
  writer(name: string, append: boolean): Promise<FileWriter>;
  /** Replace a small file in one commit. A failed save preserves its previous contents. */
  replace(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  /** Cut the file to `length` bytes. */
  truncate(name: string, length: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  delete(name: string): Promise<void>;
  list(): Promise<string[]>;
  /** Bytes used by the store's files, and the origin's estimate when the browser gives one. */
  estimate(): Promise<{ used: number; quota: number | null }>;
}

/** The directory under the origin's root that holds everything. */
export const DIRECTORY = "anagram-engine";
const CHUNK = 8 * 1024 * 1024;

interface SyncHandle {
  read(buffer: ArrayBufferView, options?: { at: number }): number;
  write(buffer: ArrayBufferView, options?: { at: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}
interface OpfsFile extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<SyncHandle>;
  move?(directory: FileSystemDirectoryHandle, name: string): Promise<void>;
}

// The JSPI loader calls file.slice(offset, end).stream() for each tensor. In
// Chrome a read from a native File slice can stall indefinitely, even after the
// download has finished. Fill the loader's own buffer from the worker's OPFS
// handle instead. Keep the Blob for normal header reads and nested slices.
class ModelFile extends Blob {
  constructor(file: Blob, private readonly source: { access: SyncHandle; deadline: number }, private readonly base = 0) {
    super([file], { type: file.type });
  }

  override slice(start = 0, end?: number, type?: string): Blob {
    const offset = Math.trunc(start) || 0;
    const from = offset < 0 ? Math.max(this.size + offset, 0) : Math.min(offset, this.size);
    return new ModelFile(super.slice(start, end, type), this.source, this.base + from);
  }

  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    const { source, base, size } = this;
    let at = 0;
    return new ReadableStream({
      type: "bytes",
      async pull(controller) {
        // Each tensor has a new stream. Share the deadline so a succession
        // of small tensors also lets the worker answer status requests.
        if (performance.now() >= source.deadline) {
          await yieldToMessages();
          source.deadline = performance.now() + 50;
        }
        const request = controller.byobRequest;
        if (at === size) { controller.close(); request?.respond(0); return; }
        const view = request?.view;
        const length = Math.min(size - at, view?.byteLength ?? 1024 * 1024, CHUNK);
        const bytes = view ? new Uint8Array(view.buffer, view.byteOffset, length) : new Uint8Array(length);
        const read = source.access.read(bytes, { at: base + at });
        if (read <= 0) throw new Error("short read from the origin-private file system");
        at += read;
        if (request) request.respond(read);
        else controller.enqueue(bytes.subarray(0, read));
        if (at === size) controller.close();
      },
    });
  }
}

/** The origin-private file system, from a dedicated worker (synchronous access handles). */
export class OpfsStore implements FileStore {
  private constructor(private readonly dir: FileSystemDirectoryHandle) {}

  static async open(): Promise<OpfsStore> {
    const root = await navigator.storage.getDirectory();
    return new OpfsStore(await root.getDirectoryHandle(DIRECTORY, { create: true }));
  }

  private async handle(name: string, create = false): Promise<OpfsFile | null> {
    try { return (await this.dir.getFileHandle(name, { create })) as OpfsFile; }
    catch (error) { if ((error as { name?: string }).name === "NotFoundError") return null; throw error; }
  }

  async size(name: string): Promise<number | null> {
    const file = await this.handle(name);
    return file ? (await file.getFile()).size : null;
  }

  async read(name: string): Promise<Uint8Array> {
    const file = await this.handle(name);
    if (!file) throw new Error(`no such file: ${name}`);
    const access = await file.createSyncAccessHandle();
    try {
      const out = new Uint8Array(access.getSize());
      this.readAll(access, out);
      return out;
    } finally { access.close(); }
  }

  async withFile<T>(name: string, use: (file: Blob) => Promise<T>): Promise<T> {
    const file = await this.handle(name);
    if (!file) throw new Error(`no such file: ${name}`);
    const source = await file.getFile();
    const access = await file.createSyncAccessHandle();
    try { return await use(new ModelFile(source, { access, deadline: performance.now() + 50 })); }
    finally { access.close(); }
  }

  private readAll(access: SyncHandle, target: Uint8Array): void {
    // Chunked: one read of a gigabyte is refused by some implementations.
    for (let at = 0; at < target.length; ) {
      const got = access.read(target.subarray(at, Math.min(target.length, at + CHUNK)), { at });
      if (got <= 0) throw new Error("short read from the origin-private file system");
      at += got;
    }
  }

  async *stream(name: string, chunkBytes = CHUNK): AsyncIterable<Uint8Array> {
    const file = await this.handle(name);
    if (!file) throw new Error(`no such file: ${name}`);
    const access = await file.createSyncAccessHandle();
    try {
      const size = access.getSize();
      for (let at = 0; at < size; ) {
        const chunk = new Uint8Array(Math.min(chunkBytes, size - at));
        const got = access.read(chunk, { at });
        if (got <= 0) throw new Error("short read from the origin-private file system");
        yield chunk.subarray(0, got);
        at += got;
      }
    } finally { access.close(); }
  }

  async writer(name: string, append: boolean): Promise<FileWriter> {
    const file = (await this.handle(name, true))!;
    const access = await file.createSyncAccessHandle();
    let at = append ? access.getSize() : 0;
    let whole = true;
    let flushed = at;
    let nextFlush = 0;
    return {
      write: async (chunk) => {
        // A full disk. Chrome throws QuotaExceededError only where a quota runs out: the disk
        // itself running out (the extension holds unlimitedStorage) comes back as a count,
        // base::File's FILE_ERROR_NO_SPACE (-8) read as unsigned, 2^32 - 8 (Chrome 149 on
        // macOS). A write the disk took part of is the same. The file keeps what it took.
        let wrote: number;
        try { wrote = access.write(chunk, { at }); }
        catch (error) { whole = false; throw error; }
        const took = wrote >= 0 && wrote <= chunk.length ? wrote : 0;
        at += took;
        if (took !== chunk.length) {
          whole = false;
          throw new DOMException(`The disk took ${took} of ${chunk.length} bytes (${wrote})`, "QuotaExceededError");
        }
        // A terminated worker never closes this handle. Save the first MiB, then
        // checkpoint large downloads at most once a second while they continue.
        if (at - flushed >= (flushed ? 16 : 1) * 1024 * 1024 && performance.now() >= nextFlush) {
          access.flush();
          flushed = at;
          nextFlush = performance.now() + 1000;
        }
      },
      // Closed whatever the flush says: an open handle would lock the file until the worker ends.
      close: async () => {
        try {
          if (!append && whole) access.truncate(at);
          access.flush();
        } finally { access.close(); }
      },
    };
  }

  async replace(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const file = (await this.handle(name, true))!;
    const stream = await file.createWritable();
    try {
      await stream.write(bytes);
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
  }

  async truncate(name: string, length: number): Promise<void> {
    const file = await this.handle(name);
    if (!file) return;
    const access = await file.createSyncAccessHandle();
    try { access.truncate(length); access.flush(); } finally { access.close(); }
  }

  async rename(from: string, to: string): Promise<void> {
    const file = await this.handle(from);
    if (!file) throw new Error(`no such file: ${from}`);
    await this.delete(to);
    // Safari requires the destination directory even for a same-directory rename.
    if (file.move) { await file.move(this.dir, to); return; }
    // The verified part stays available for Retry until the copy has flushed.
    const source = await file.createSyncAccessHandle();
    try {
      const target = (await this.handle(to, true))!;
      const sink = await target.createSyncAccessHandle();
      try {
        const size = source.getSize();
        const chunk = new Uint8Array(Math.min(CHUNK, size));
        for (let at = 0; at < size; ) {
          const got = source.read(chunk, { at });
          if (got <= 0) throw new Error("short read from the origin-private file system");
          const wrote = sink.write(chunk.subarray(0, got), { at });
          if (wrote !== got) throw new DOMException(`The disk took ${wrote} of ${got} bytes`, "QuotaExceededError");
          at += got;
        }
        sink.flush();
      } finally { sink.close(); }
    } catch (error) {
      await this.delete(to).catch(() => {});
      throw error;
    } finally { source.close(); }
    await this.delete(from);
  }

  async delete(name: string): Promise<void> {
    try { await this.dir.removeEntry(name); }
    catch (error) { if ((error as { name?: string }).name !== "NotFoundError") throw error; }
  }

  async list(): Promise<string[]> {
    const names: string[] = [];
    for await (const name of (this.dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
    return names.sort();
  }

  async estimate(): Promise<{ used: number; quota: number | null }> {
    let used = 0;
    for (const name of await this.list()) used += (await this.size(name)) ?? 0;
    let quota: number | null = null;
    try { quota = (await navigator.storage.estimate()).quota ?? null; } catch { /* no estimate here */ }
    return { used, quota };
  }
}

/** The same store in memory, for the suite. */
export class MemoryStore implements FileStore {
  readonly files = new Map<string, Uint8Array>();
  quota: number | null = null;

  async size(name: string): Promise<number | null> { return this.files.get(name)?.length ?? null; }
  async read(name: string): Promise<Uint8Array> {
    const file = this.files.get(name);
    if (!file) throw new Error(`no such file: ${name}`);
    return file.slice();
  }
  async withFile<T>(name: string, use: (file: Blob) => Promise<T>): Promise<T> {
    return use(new Blob([await this.read(name) as Uint8Array<ArrayBuffer>]));
  }
  async *stream(name: string, chunkBytes = 64 * 1024): AsyncIterable<Uint8Array> {
    const file = await this.read(name);
    for (let at = 0; at < file.length; at += chunkBytes) yield file.subarray(at, Math.min(file.length, at + chunkBytes));
  }
  async writer(name: string, append: boolean): Promise<FileWriter> {
    if (!this.files.has(name)) this.files.set(name, new Uint8Array(0));
    let at = append ? this.files.get(name)!.length : 0;
    return {
      write: async (chunk) => {
        const file = this.files.get(name)!;
        const next = new Uint8Array(Math.max(file.length, at + chunk.length));
        next.set(file);
        next.set(chunk, at);
        this.files.set(name, next);
        at += chunk.length;
      },
      close: async () => { if (!append) this.files.set(name, this.files.get(name)!.slice(0, at)); },
    };
  }
  async replace(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    this.files.set(name, bytes.slice());
  }
  async truncate(name: string, length: number): Promise<void> {
    const file = this.files.get(name);
    if (file) this.files.set(name, file.slice(0, length));
  }
  async rename(from: string, to: string): Promise<void> {
    const file = this.files.get(from);
    if (!file) throw new Error(`no such file: ${from}`);
    this.files.set(to, file);
    this.files.delete(from);
  }
  async delete(name: string): Promise<void> { this.files.delete(name); }
  async list(): Promise<string[]> { return [...this.files.keys()].sort(); }
  async estimate(): Promise<{ used: number; quota: number | null }> {
    let used = 0;
    for (const file of this.files.values()) used += file.length;
    return { used, quota: this.quota };
  }
}
