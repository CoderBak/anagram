import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { PortTransport, RESTART_BACKOFF_MS } from "../../lib/backend/portTransport";
import { RECONNECT_MS } from "../../lib/backend/transport";
import { decide, TIERS, DISK_MARGIN, type DeviceInputs } from "../../lib/device";
import { engineOwner } from "../../lib/webengine/owner";
import { ENGINE_FAILED, ENGINE_READY } from "../../lib/webengine/protocol";
import { safariEnginePort } from "../../lib/webengine/safariTab";

const mac: DeviceInputs = {
  browser: "safari", navigatorPlatform: "MacIntel", webRuntime: true,
  gpu: { vendor: "apple", fits: true, fitsFp16: true, f16: true },
};

describe("Safari setup", () => {
  it("offers only WebGPU in a temporary extension with no native app bridge", () => {
    expect(decide(mac)).toMatchObject({ offer: "auto-inbrowser", native: false, path: "webgpu", tier: "fp32", fallback: null });
  });

  it("defaults to WebGPU and permits switching to native in a full Safari app on Apple Silicon", () => {
    expect(decide({ ...mac, nativeBridge: true }))
      .toMatchObject({ offer: "auto-inbrowser", native: true, path: "webgpu", tier: "fp32", fallback: null });
  });

  it("keeps the separate engine available when Safari cannot run WebGPU", () => {
    expect(decide({ ...mac, nativeBridge: true, webRuntime: false }))
      .toMatchObject({ offer: "terminal-only", native: true, path: null });
    expect(decide({ ...mac, nativeBridge: true, gpu: null, architecture: "arm" }))
      .toMatchObject({ offer: "terminal-only", native: true, path: null });
  });

  it("offers the native installer on Intel Macs, beside the browser engine, and not on other platforms", () => {
    expect(decide({ ...mac, nativeBridge: true, architecture: "x86", gpu: { vendor: "intel", fits: true } }))
      .toMatchObject({ offer: "choice", reason: "intel-mac", native: true });
    expect(decide({ ...mac, nativeBridge: true, navigatorPlatform: "iPhone" }))
      .toMatchObject({ offer: "cannot-run", native: false });
  });

  it("blocks unsupported browsers and adapters before a model downloads", () => {
    for (const gpu of [null, { fits: false, fitsFp16: false, f16: true }, { fits: false, fitsFp16: true, f16: false }]) {
      expect(decide({ ...mac, gpu })).toMatchObject({ offer: "cannot-run", native: false, path: null, reason: "webgpu" });
    }
    expect(decide({ ...mac, webRuntime: false })).toMatchObject({ offer: "cannot-run", reason: "browser" });
    expect(decide({ ...mac, navigatorPlatform: "iPhone" })).toMatchObject({ offer: "cannot-run", reason: "browser" });
  });

  it("requires a GPU that fits the release weights", () => {
    expect(decide({ ...mac, gpu: { fits: false, fitsFp16: true, f16: true } }))
      .toMatchObject({ offer: "cannot-run", reason:"webgpu" });
  });

  it("requires room for the model even when WebGPU is available", () => {
    expect(decide({ ...mac, storage: { quota: TIERS[0].bytes + DISK_MARGIN - 1, usage: 0 } }))
      .toMatchObject({ offer: "cannot-run", reason: "disk", native: false });
  });
});

describe("engine document authorization", () => {
  const root = "safari-web-extension://extension-id/";
  it("recognizes Safari's bare background origin only for the same extension outside a tab", () => {
    const url = root.slice(0, -1);
    expect(engineOwner({ id: "own", url }, "own", root)).toBe(true);
    expect(engineOwner({ id: "other", url }, "own", root)).toBe(false);
    expect(engineOwner({ id: "own", url, tab: { id: 31 } }, "own", root)).toBe(false);
    expect(engineOwner({ id: "own", url: url + "-other" }, "own", root)).toBe(false);
    expect(engineOwner({ id: "own", url: "chrome-extension://id" }, "own", "chrome-extension://id/")).toBe(false);
  });
  it("accepts the background and rejects content scripts and other extension pages", () => {
    expect(engineOwner({ id: "own", url: root + "background.js" }, "own", root)).toBe(true);
    expect(engineOwner({ id: "own" }, "own", root)).toBe(true);
    for (const sender of [undefined, { id: "other" }, { id: "own", tab: { id: 1 }, url: "https://example.com" },
      { id: "own", url: root + "popup.html" }, { id: "own", url: "https://example.com/background.js" }]) {
      expect(engineOwner(sender, "own", root)).toBe(false);
    }
  });
});

describe("Safari engine tab lifetime", () => {
  afterEach(() => { vi.useRealTimers(); fakeBrowser.reset(); });

  // Exercise the tab handshake and the transport together. Only the browser side of the port is fake.
  function engine() {
    vi.useFakeTimers();
    let id = 0;
    let tab: { id: number; url: string; status: string };
    vi.spyOn(fakeBrowser.runtime, "getURL").mockImplementation(path => new URL(path, "safari-web-extension://own/").href);
    vi.spyOn(fakeBrowser.tabs, "query").mockResolvedValue([] as never);
    const create = vi.spyOn(fakeBrowser.tabs, "create").mockImplementation((async ({url}: {url: string}) => {
      tab = {id: ++id, url, status: "complete"};
      return tab;
    }) as never);
    vi.spyOn(fakeBrowser.tabs, "get").mockImplementation((async () => tab) as never);
    let receive: (value: unknown) => void;
    let disconnect: () => void;
    let hold = false;
    vi.spyOn(fakeBrowser.runtime, "connect").mockImplementation(() => {
      queueMicrotask(() => receive({type: ENGINE_READY}));
      return {
        onMessage: { addListener: (listener: typeof receive) => { receive = listener; } },
        onDisconnect: { addListener: (listener: typeof disconnect) => { disconnect = listener; } },
        postMessage: ({id}: {id: string}) => {
          if (!hold) queueMicrotask(() => receive({v: 1, id, ok: true, status: 200, data: {state: "ready"}}));
        },
        disconnect: vi.fn(),
      } as never;
    });
    const transport = new PortTransport(safariEnginePort, {cannotStart: "unavailable"});
    return {
      transport, create, hold: (value: boolean) => { hold = value; },
      closeTab: () => disconnect(), failWorker: () => receive({type: ENGINE_FAILED}),
    };
  }

  it("opens one replacement on the next request, even right after closing an idle tab", async () => {
    const { transport, create, closeTab } = engine();
    await transport.request("status");
    closeTab();
    await vi.advanceTimersByTimeAsync(100);
    expect(create).toHaveBeenCalledTimes(1);
    const replies = await Promise.all([transport.request("health"), transport.request("status")]);
    expect(replies.every(r => r.ok)).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
    transport.close();
  });

  it("keeps the connection delay when the worker reports a failure", async () => {
    const { transport, create, failWorker } = engine();
    await transport.request("status");
    failWorker();
    await expect(transport.request("status")).rejects.toMatchObject({code: "native_unavailable"});
    expect(create).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RECONNECT_MS);
    await expect(transport.request("status")).resolves.toMatchObject({ok: true});
    transport.close();
  });

  it("keeps restart backoff and replays work when a tab closes during a score", async () => {
    const { transport, create, closeTab, hold } = engine();
    await transport.request("status");
    hold(true);
    const score = transport.request("score", {v: "3.0", blocks: [{id: "a", text: "sample"}]});
    closeTab();
    hold(false);
    await vi.advanceTimersByTimeAsync(RESTART_BACKOFF_MS - 1);
    expect(create).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(score).resolves.toMatchObject({ok: true});
    expect(create).toHaveBeenCalledTimes(2);
    transport.close();
  });
});
