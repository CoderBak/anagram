// Adapted from wllama 4.0.0, CacheManager.downloadParts (MIT).
// https://github.com/ngxson/wllama/blob/4.0.0/src/cache-manager.ts
// Copyright (c) 2024 Xuan Son NGUYEN. See THIRD_PARTY_NOTICES.md.
//
// Keep wllama's range workers and cancel-on-first-failure behavior. Anagram
// already has a resumable store and a streaming SHA-256. Feed them in order,
// so even a killed worker leaves a contiguous .part file, with no second
// cache, metadata request or sparse file to recover.

const CONNECTIONS = 3;

type Write = (bytes: Uint8Array) => Promise<void>;

interface Parts {
  offset: number;
  total: number;
  partSize: number;
  signal?: AbortSignal;
  /** Stream exactly [start, end). Part zero reuses the initial response. */
  pump(start: number, end: number, signal: AbortSignal, consume: Write): Promise<void>;
  write: Write;
}

export async function downloadParts({ offset, total, partSize, signal, pump, write }: Parts): Promise<void> {
  const abort = new AbortController();
  const stop = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
  const nParts = Math.ceil((total - offset) / partSize);
  const readAhead = Math.ceil(partSize / 2);
  let next = 0;
  let firstNotDone = 0;
  let tail = Promise.resolve();

  async function worker() {
    let buffer: Uint8Array | undefined;
    while (next < nParts) {
      stop.throwIfAborted();
      const i = next++;
      const start = offset + i * partSize;
      const end = Math.min(total, start + partSize);
      const previous = tail;
      const { promise, resolve } = Promise.withResolvers<void>();
      tail = promise;

      // An early response can read ahead up to one reusable buffer per
      // worker. Apply backpressure after that, even if the first part stalls.
      let used = 0;
      async function flush() {
        if (used && buffer) {
          await write(buffer.subarray(0, used));
          used = 0;
        }
      }
      try {
        await pump(start, end, stop, async bytes => {
          stop.throwIfAborted();
          if (i !== firstNotDone) {
            if (used + bytes.length <= readAhead) {
              buffer ??= new Uint8Array(readAhead);
              buffer.set(bytes, used);
              used += bytes.length;
              return;
            }
            await previous;
            stop.throwIfAborted();
          }
          await flush();
          stop.throwIfAborted();
          await write(bytes);
        });
        await previous;
        stop.throwIfAborted();
        await flush();
        firstNotDone++;
      } catch (error) {
        abort.abort(error);
        throw error;
      } finally {
        resolve();
      }
    }
  }

  // No reader may outlive the file writer, including on a pause or full disk.
  await Promise.allSettled(Array.from({ length: Math.min(CONNECTIONS, nParts) }, worker));
  stop.throwIfAborted();
}
