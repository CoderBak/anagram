// test/node/device.test.ts — which engine each device is offered (lib/device.ts), row by row.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { DISK_MARGIN, TIERS, decide, type DeviceInputs } from "../../lib/device";
import { readDeviceInputs } from "../../lib/ui/deviceInputs";

const GB = 1e9;
const roomy = { quota: 200 * GB, usage: 1 * GB };
const chrome = (over: Partial<DeviceInputs>): DeviceInputs => ({ browser: "chrome", deviceMemory: 8, storage: roomy, ...over });
const firefox = (over: Partial<DeviceInputs>): DeviceInputs => ({ browser: "firefox", storage: roomy, ...over });

// What the browsers really say, as the gatherer (lib/ui/deviceInputs.ts) passes it on.
const M4 = { platform: "macOS", architecture: "arm", navigatorPlatform: "MacIntel", gpu: { vendor: "apple", architecture: "metal-3" },
  webgl: { vendor: "Google Inc. (Apple)", renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)" } };
const INTEL_MAC = { platform: "macOS", architecture: "x86", navigatorPlatform: "MacIntel", gpu: { vendor: "intel", architecture: "gen-9" },
  webgl: { vendor: "Google Inc. (Apple)", renderer: "ANGLE (Apple, ANGLE Metal Renderer: Intel(R) Iris(TM) Plus Graphics 655, Unspecified Version)" } };
const WIN_NVIDIA = { platform: "Windows", architecture: "x86", navigatorPlatform: "Win32", gpu: { vendor: "nvidia", architecture: "ampere" },
  webgl: { vendor: "Google Inc. (NVIDIA)", renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)" } };

describe("checking device support in an extension page", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each([["arm64", "apple-silicon"], ["x86-64", "intel-mac"]])("identifies a %s Mac without opening a WebGL context", async (arch, machine) => {
    const createElement = vi.fn();
    vi.stubGlobal("document", {createElement});
    vi.stubGlobal("navigator", {platform: "MacIntel"});
    vi.spyOn(fakeBrowser.runtime, "getPlatformInfo").mockResolvedValue({os: "mac", arch} as never);
    expect(decide(await readDeviceInputs()).machine).toBe(machine);
    expect(createElement).not.toHaveBeenCalled();
  });

  it("keeps the renderer fallback when platform information is unavailable", async () => {
    vi.spyOn(fakeBrowser.runtime, "getPlatformInfo").mockRejectedValue(new Error("unavailable"));
    vi.stubGlobal("navigator", {platform: "MacIntel"});
    const gl = {VENDOR: 1, RENDERER: 2, getExtension: () => null, getParameter: (p: number) => p === 2 ? "Apple M1, or similar" : "Mozilla"};
    vi.stubGlobal("document", {createElement: () => ({getContext: () => gl})});
    expect(decide(await readDeviceInputs()).machine).toBe("apple-silicon");
  });
});

describe("the rule, row by row", () => {
  it("prefers the browser GPU on Apple Silicon", () => {
    expect(decide(chrome(M4))).toMatchObject({ offer: "auto-inbrowser", reason: "webgpu", machine: "apple-silicon", path: "webgpu", native: true, tier: "fp32", tight: false });
  });

  it("knows an Apple Silicon Mac in Firefox, which says MacIntel on every Mac, by its GPU", () => {
    // WebGPU's vendor, or WebGL's renderer where there is no WebGPU.
    expect(decide(firefox({ navigatorPlatform: "MacIntel", gpu: { vendor: "apple", architecture: "metal-3" } }))).toMatchObject({ offer: "auto-inbrowser", machine: "apple-silicon", path: "webgpu" });
    expect(decide(firefox({ navigatorPlatform: "MacIntel", gpu: null, webgl: { vendor: "Apple", renderer: "Apple M1, or similar" } }))).toMatchObject({ offer: "choice", machine: "apple-silicon", path: "cpu" });
    expect(decide(firefox({ navigatorPlatform: "MacIntel", gpu: null, webgl: { vendor: "Apple", renderer: "Apple GPU" } }))).toMatchObject({ offer: "choice", machine: "apple-silicon" });
  });

  it("always offers an Intel Mac the local engine, which scores on its Metal GPU", () => {
    expect(decide(chrome(INTEL_MAC))).toMatchObject({ offer: "choice", reason: "intel-mac", machine: "intel-mac", native: true, path: "webgpu" });
    // Metal names its vendor Apple on an Intel Mac too: that is not an Apple GPU.
    expect(decide(chrome({ ...INTEL_MAC, architecture: undefined, gpu: null }))).toMatchObject({ offer: "choice", reason: "cpu", machine: "intel-mac", path: "cpu", native: true });
    expect(decide(firefox({ navigatorPlatform: "MacIntel", gpu: null, webgl: { vendor: "Intel", renderer: "Intel(R) HD Graphics, or similar" } }))).toMatchObject({ offer: "choice", machine: "intel-mac", native: true });
  });

  it("offers Safari on an Intel Mac without a usable WebGPU adapter the local engine alone", () => {
    const safari = { ...INTEL_MAC, browser: "safari" as const, webRuntime: true, nativeBridge: true, gpu: null };
    expect(decide(safari)).toMatchObject({ offer: "terminal-only", reason: "webgpu", machine: "intel-mac", native: true });
    expect(decide({ ...safari, nativeBridge: false })).toMatchObject({ offer: "cannot-run", reason: "webgpu", native: false });
  });

  it("prefers hardware WebGPU on Linux and offers native CPU when only WebGL is available", () => {
    expect(decide(chrome({ ...WIN_NVIDIA, platform: "Linux", navigatorPlatform: "Linux x86_64" }))).toMatchObject({ offer: "auto-inbrowser", reason: "webgpu", machine: "nvidia", native: true });
    // WebGL's renderer, where WebGPU has no adapter (Chrome on Linux, mostly).
    expect(decide(chrome({ platform: "Linux", architecture: "x86", gpu: null, webgl: { vendor: "Google Inc. (NVIDIA Corporation)", renderer: "ANGLE (NVIDIA Corporation, NVIDIA GeForce GTX 1080/PCIe/SSE2, OpenGL 4.5.0)" } })))
      .toMatchObject({ offer: "choice", machine: "nvidia", path: "cpu" });
    expect(decide(firefox({ navigatorPlatform: "Linux x86_64", webgl: { vendor: "NVIDIA Corporation", renderer: "NVIDIA GeForce RTX 4090, or similar" } }))).toMatchObject({ offer: "choice", machine: "nvidia" });
  });

  it("runs Windows with an NVIDIA GPU in the browser without a choice: the local engine has no CUDA there", () => {
    expect(decide(chrome(WIN_NVIDIA))).toMatchObject({ offer: "auto-inbrowser", reason: "webgpu", machine: "nvidia", native: true, path: "webgpu" });
    // Where the model does not fit the browser, the local engine on the processor is no way out either.
    expect(decide(chrome({ ...WIN_NVIDIA, deviceMemory: 0.5 }))).toMatchObject({ offer: "cannot-run", reason: "memory" });
  });

  it("runs Windows and Linux with any other GPU, or none, in the browser without a choice", () => {
    expect(decide(chrome({ platform: "Windows", architecture: "x86", gpu: { vendor: "amd" }, webgl: { renderer: "ANGLE (AMD, AMD Radeon RX 6800 Direct3D11 vs_5_0 ps_5_0, D3D11)" } })))
      .toMatchObject({ offer: "auto-inbrowser", reason: "webgpu", native: true, path: "webgpu" });
    expect(decide(chrome({ platform: "Windows", architecture: "x86", gpu: { vendor: "intel" } }))).toMatchObject({ offer: "auto-inbrowser", reason: "webgpu" });
    expect(decide(chrome({ platform: "Linux", architecture: "x86", gpu: null, webgl: null }))).toMatchObject({ offer: "choice", reason: "cpu", path: "cpu" });
    expect(decide(firefox({ navigatorPlatform: "Linux x86_64", gpu: null, webgl: { renderer: "llvmpipe, or similar" } }))).toMatchObject({ offer: "choice" });
  });

  it("runs every other system in the browser, where no installer serves it", () => {
    expect(decide(chrome({ platform: "Chrome OS", architecture: "x86", gpu: { vendor: "intel" } }))).toMatchObject({ offer: "auto-inbrowser", reason: "no-installer", native: false });
    expect(decide(chrome({ platform: "Windows", architecture: "arm", gpu: { vendor: "qualcomm" } }))).toMatchObject({ offer: "auto-inbrowser", native: false });
  });

  it("takes the processor path where the GPU cannot bind the model's largest tensor", () => {
    expect(decide(chrome({ ...M4, gpu: { vendor: "apple", fits: false } }))).toMatchObject({ offer: "choice", path: "cpu" });
  });
});

describe("what the device can afford", () => {
  it("does not run the in-browser engine below 4 GB, unless the local engine is offered", () => {
    expect(decide(chrome({ platform: "Linux", gpu: null, deviceMemory: 2 }))).toMatchObject({ offer: "cannot-run", reason: "memory", path: null });
    expect(decide(chrome({ ...INTEL_MAC, deviceMemory: 2 }))).toMatchObject({ offer: "cannot-run", reason: "memory" });
    expect(decide(chrome({ ...M4, deviceMemory: 2 }))).toMatchObject({ offer: "cannot-run", reason: "memory" });
    expect(decide(chrome({ ...WIN_NVIDIA, platform: "Linux", navigatorPlatform: "Linux x86_64", deviceMemory: 0.5 }))).toMatchObject({ offer: "cannot-run", reason: "memory" });
  });

  it("runs on 4 GB with a note that the computer may slow down, and on unknown memory as on plenty", () => {
    expect(decide(chrome({ platform: "Linux", gpu: null, deviceMemory: 4 }))).toMatchObject({ offer: "choice", tight: true });
    expect(decide(chrome({ ...M4, deviceMemory: 4 }))).toMatchObject({ offer: "auto-inbrowser", tight: true });
    expect(decide(chrome({ ...M4, deviceMemory: 8 }))).toMatchObject({ tight: false });
    expect(decide(firefox({ navigatorPlatform: "Linux x86_64" }))).toMatchObject({ offer: "choice", tight: false });
  });

  it("checks the selected model's RAM floor on CPU and GPU, and advises when the estimate is absent", () => {
    for (const gpu of [null, M4.gpu]) {
      for (const deviceMemory of [2, 4]) {
        expect(decide(chrome({...M4, gpu, deviceMemory}), GB, 8)).toMatchObject({offer: "cannot-run", reason: "model-memory"});
      }
      expect(decide(chrome({...M4, gpu, deviceMemory: 8}), GB, 8).tier).toBe("fp32");
      expect(decide(firefox({...M4, gpu}), GB, 8)).toMatchObject({tier: "fp32", suggestedMemoryGiB: 8});
    }
  });

  it("needs the model's bytes and a margin free on disk, less what is already there", () => {
    const need = TIERS[0].bytes + DISK_MARGIN;
    expect(decide(chrome({ platform: "Linux", storage: { quota: need - 1, usage: 0 } }))).toMatchObject({ offer: "terminal-only", reason: "disk" });
    expect(decide(chrome({ platform: "Linux", storage: { quota: need + GB, usage: GB } }))).toMatchObject({ offer: "choice" });
    expect(decide(chrome({ ...M4, storage: { quota: 1 * GB, usage: 0 } }))).toMatchObject({ offer: "terminal-only", reason: "disk" });
    // A download under way (or model files kept) needs only the rest.
    expect(decide(chrome({ platform: "Linux", storage: { quota: GB, usage: 0 }, stored: TIERS[0].bytes }))).toMatchObject({ offer: "choice" });
    // No estimate: room is not known to be short.
    expect(decide(chrome({ platform: "Linux", storage: undefined }))).toMatchObject({ offer: "choice" });
  });

  it("names memory before disk when both fall short", () => {
    expect(decide(chrome({ platform: "Linux", deviceMemory: 2, storage: { quota: 1, usage: 0 } }))).toMatchObject({ offer: "cannot-run", reason: "memory" });
  });
});

describe("the published detector precision", () => {
  it("uses the FP32 release on a shader-f16 device", () => {
    expect(decide(chrome({...M4, deviceMemory:4,gpu:{fits:true,f16:true}}))).toMatchObject({tier:"fp32",tight:true});
    expect(TIERS.map(t=>t.id)).toEqual(["fp32"]);
    expect(TIERS[0].maxTensorBytes).toBe(50368*1024*4);
  });
});
