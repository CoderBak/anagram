import { afterEach, expect, it, vi } from "vitest";
import { OpfsStore } from "../../lib/webengine/storage";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function weights(shortRead = false) {
  const bytes = Uint8Array.from({length: 25}, (_, n) => n);
  const close = vi.fn();
  const read = vi.fn((target: Uint8Array, { at }: { at: number }) => {
    if (shortRead) return 0;
    // An access handle is allowed to fill only part of the buffer.
    const chunk = bytes.subarray(at, at + Math.min(3, target.length));
    target.set(chunk);
    return chunk.length;
  });
  const move = vi.fn(async () => {});
  const file = {
    move,
    getFile: async () => new Blob([bytes]),
    createSyncAccessHandle: async () => ({read, close}),
  };
  const directory = {getFileHandle: async () => file, removeEntry: vi.fn(async () => {})};
  const root = {getDirectoryHandle: async () => directory};
  vi.stubGlobal("navigator", {storage: {getDirectory: async () => root}});
  return {store: await OpfsStore.open(), close, read, move, directory};
}

it("renames a verified part with the explicit destination directory required by Safari", async () => {
  const {store, move, directory} = await weights();
  await store.rename("model.part", "model");
  expect(move).toHaveBeenCalledWith(directory, "model");
  expect(directory.removeEntry).toHaveBeenCalledWith("model");
});

it("reads nested model slices into the runtime's buffer without exposing surrounding bytes", async () => {
  const {store, close, read} = await weights();
  await store.withFile("weights", async model => {
    const tensor = model.slice(4, 22).slice(-10, -3);
    const reader = tensor.stream().getReader({mode: "byob"});
    let buffer = new ArrayBuffer(10);
    const received = [];
    for (;;) {
      const {value, done} = await reader.read(new Uint8Array(buffer, 2, 6));
      if (done) break;
      received.push(...value);
      buffer = value.buffer;
    }
    expect(received).toEqual([12, 13, 14, 15, 16, 17, 18]);
    expect(read.mock.calls.map(([, {at}]) => at)).toEqual([12, 15, 18]);
    expect(close).not.toHaveBeenCalled();
    const empty = model.slice(6, 6).stream().getReader({mode:"byob"});
    expect((await empty.read(new Uint8Array(4))).done).toBe(true);
  });
  expect(close).toHaveBeenCalledTimes(1);
});

it("preserves ordinary Blob reads and releases the lock on success, cancellation and failure", async () => {
  const {store, close} = await weights();
  const read = await store.withFile("weights", async model => {
    const header = new Uint8Array(await model.slice(1, 3).arrayBuffer());
    expect([...header]).toEqual([1, 2]);
    return new Response(model.slice(2, 7).stream()).arrayBuffer();
  });
  expect([...new Uint8Array(read)]).toEqual([2, 3, 4, 5, 6]);
  await store.withFile("weights", async model => model.stream().cancel());
  await expect(store.withFile("weights", async () => { throw new Error("failed load"); })).rejects.toThrow("failed load");
  expect(close).toHaveBeenCalledTimes(3);
});

it("rejects a truncated weight file instead of waiting for bytes that cannot arrive", async () => {
  const {store, close} = await weights(true);
  await expect(store.withFile("weights", model => model.stream().getReader().read())).rejects.toThrow("short read");
  expect(close).toHaveBeenCalledTimes(1);
});

it("allows queued control messages between tensors while the model is loading", async () => {
  const {store} = await weights();
  const postTask = vi.fn(async () => {});
  vi.stubGlobal("scheduler", {postTask});
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  await store.withFile("weights", async model => {
    for (let i = 0; i < 4; i++) {
      clock += 20;
      await new Response(model.slice(i, i + 1).stream()).arrayBuffer();
    }
  });
  expect(postTask).toHaveBeenCalledTimes(1);
});
