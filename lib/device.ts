// Engine selection for local detection. Use the browser GPU where it fits; on a
// supported desktop with CPU inference, offer both the browser and native runtimes.
import { pinnedFiles, type ModelTier } from "./webengine/pin";

/** What a page can learn about the device without asking the person. */
export interface DeviceInputs {
  /** Which browser this build is for. */
  browser: "chrome" | "firefox" | "safari";
  /** Safari is capability-gated before downloading the model. */
  webRuntime?: boolean;
  /** A packaged Safari app has an XPC bridge; a temporary extension does not. */
  nativeBridge?: boolean;
  /** Extension platform information, with the architecture normalized to "arm" or "x86". */
  platform?: string;
  architecture?: string;
  /** `navigator.platform`, where there is nothing better: Firefox says "MacIntel" on every Mac. */
  navigatorPlatform?: string;
  /** The WebGPU adapter's `info`, when the browser offers one that is not a fallback (software)
   *  adapter. `fits` is false when it cannot bind FP32's largest tensor and `fitsFp16` when it
   *  cannot bind FP16's (each tier's `maxTensorBytes`; an unknown FP16 follows `fits`); `f16`
   *  says the adapter exposes `shader-f16`, which the FP16 model cannot run without. */
  gpu?: { vendor?: string; architecture?: string; description?: string; fits?: boolean; fitsFp16?: boolean; f16?: boolean } | null;
  /** WebGL vendor and renderer, when platform information and WebGPU are inconclusive. */
  webgl?: { vendor?: string; renderer?: string } | null;
  /** `navigator.deviceMemory` in GB (Chrome only; rounded down to a power of two). */
  deviceMemory?: number;
  /** `navigator.storage.estimate()`. */
  storage?: { quota?: number; usage?: number };
  /** Bytes of the in-browser model already in the browser's storage. */
  stored?: number;
}

export type Offer = "choice" | "auto-inbrowser" | "terminal-only" | "cannot-run";
export type Machine = "apple-silicon" | "intel-mac" | "nvidia" | "other";
export type Reason = "cpu" | "webgpu" | "intel-mac" | "no-installer" | "memory" | "model-memory" | "disk" | "browser";

export interface Decision {
  offer: Offer;
  reason: Reason;
  suggestedMemoryGiB?: number;
  os: Os;
  machine: Machine;
  /** The path the in-browser engine is expected to take here, or null where it cannot run. */
  path: "webgpu" | "cpu" | null;
  /** The tier picked runs on exactly its least memory (FP32 on 4 GB): the computer may slow
   *  down while it scores. */
  tight: boolean;
  /** Whether the local engine's installer supports this device (false only where it is
   *  known not to: an Intel Mac, Windows on ARM, a system it has no installer for). */
  native: boolean;
  /** The model tier the in-browser engine would run (TIERS). */
  tier: Tier["id"] | null;
  /** Where FP16 is picked and FP32 would fit by itself (memory and disk): what a FP16 model
   *  that fails to run here falls back to, on the processor; `tight` says whether that is 4 GB. */
  fallback: { tight: boolean } | null;
}

/** The word-embedding matrix in FP32, the largest single tensor the GPU binds. */
export const EMBEDDING_BYTES = 50368 * 1024 * 4;
/** What a tier downloads, from the pin (anagramd/modelkit.json). */
function downloadBytes(tier: ModelTier): number {
  return pinnedFiles(tier).reduce((n, f) => n + f.size_bytes, 0);
}

/** The current detector ships FP32 weights. Its pinned files determine the download size. */
export const TIERS = [
  { id: "fp32", bytes: downloadBytes("fp32"), minMemoryGb: 4, maxTensorBytes: EMBEDDING_BYTES },
] as const;
export type Tier = typeof TIERS[number];

/** Room on disk beyond the model's own bytes: the engine's state, and slack for the browser. */
export const DISK_MARGIN = 200e6;

export type Os = "mac" | "windows" | "linux" | "other";

function osOf(i: DeviceInputs): Os {
  const p = (i.platform || i.navigatorPlatform || "").toLowerCase();
  if (/^mac|darwin/.test(p)) return "mac";
  if (/^win/.test(p)) return "windows";
  // Chrome OS and Android are Linux underneath, and no installer serves them.
  if (/chrome ?os|cros|android/.test(p)) return "other";
  if (/linux/.test(p)) return "linux";
  return "other";
}

/** Everything the GPU's names say, in one lower-case line. */
function gpuText(i: DeviceInputs): string {
  return [i.gpu?.vendor, i.gpu?.architecture, i.gpu?.description, i.webgl?.vendor, i.webgl?.renderer]
    .filter(Boolean).join(" ").toLowerCase();
}

/** Apple's own GPU. Not "Apple" alone: Chrome's WebGL names Metal's vendor "Apple" on an
 *  Intel Mac too ("ANGLE (Apple, ANGLE Metal Renderer: Intel(R) Iris(TM) Plus Graphics…)"). */
function appleGpu(i: DeviceInputs): boolean {
  return i.gpu?.vendor?.toLowerCase() === "apple" || /\bapple (m\d|gpu)\b/i.test(i.webgl?.renderer ?? "");
}

const NVIDIA = /nvidia|geforce|quadro|\brtx\b|tesla/;

function machineOf(i: DeviceInputs, os: Os): Machine {
  if (os === "mac") {
    // Firefox says "MacIntel" on every Mac: its GPU is what tells an Apple Silicon Mac apart.
    if (i.architecture === "arm" || appleGpu(i)) return "apple-silicon";
    const other = i.gpu?.vendor ?? /\b(intel|amd|ati|radeon)\b/.exec(gpuText(i))?.[1];
    return i.architecture === "x86" || other ? "intel-mac" : "other";
  }
  if ((os === "windows" || os === "linux") && NVIDIA.test(gpuText(i))) return "nvidia";
  return "other";
}

/** Where the local engine installs: macOS (Apple Silicon, and Intel through PyTorch on the
 *  Metal GPU), x64 Windows, glibc Linux (x86_64 or arm64). */
function nativeInstalls(os: Os, machine: Machine, i: DeviceInputs): boolean {
  if (i.browser === "safari" && (os !== "mac" || i.nativeBridge !== true)) return false;
  if (os === "mac") return true;
  if (os === "windows") return i.architecture !== "arm";
  return os === "linux";
}

/** Check the detector's memory requirement and the remaining download against disk quota. */
export function affordable(i: DeviceInputs, modelBytes = TIERS[0].bytes): { tier: Tier | null; short: "memory" | "disk" | null; tight: boolean; fallback: { tight: boolean } | null } {
  const [fp32] = TIERS;
  const memoryFits = (tier: Tier): boolean => i.deviceMemory === undefined || i.deviceMemory >= tier.minMemoryGb;
  const diskFits = (): boolean => {
    const { quota, usage } = i.storage ?? {};
    const needed = Math.max(0, modelBytes - (i.stored ?? 0)) + DISK_MARGIN;
    return quota === undefined || usage === undefined || quota - usage >= needed;
  };
  if (!memoryFits(fp32)) return { tier: null, short: "memory", tight: false, fallback: null };
  if (!diskFits()) return { tier: null, short: "disk", tight: false, fallback: null };
  return { tier: fp32, short: null, tight: i.deviceMemory === fp32.minMemoryGb, fallback: null };
}

/** Which engines this device is offered, and why. */
export function decide(i: DeviceInputs, modelBytes = TIERS[0].bytes, minBrowserMemoryGiB?: number): Decision {
  const os = osOf(i);
  const machine = machineOf(i, os);
  const native = nativeInstalls(os, machine, i);
  const base = { os, machine, native, tight: false, tier: null, path: null, fallback: null };
  if (i.webRuntime === false || (i.browser === "safari" && os !== "mac")) return { ...base, offer: native ? "terminal-only" : "cannot-run", reason: "browser" };
  if (i.browser === "safari" && !i.gpu) return { ...base, offer: native ? "terminal-only" : "cannot-run", reason: "webgpu" };
  if (minBrowserMemoryGiB && i.deviceMemory !== undefined && i.deviceMemory < minBrowserMemoryGiB)
    return { ...base, offer: "cannot-run", reason: "model-memory" };
  const fits = affordable(i, modelBytes);
  if (!fits.tier) {
    // A browser quota can be smaller than the disk space available to a native installer.
    return { ...base, offer: native && fits.short === "disk" ? "terminal-only" : "cannot-run", reason: fits.short ?? "memory" };
  }
  if (i.browser === "safari" && i.gpu?.fits !== true) {
    return { ...base, offer: native ? "terminal-only" : "cannot-run", reason: "webgpu" };
  }
  // FP16 runs on the graphics card only; FP32 there when the adapter can bind it, else on the processor.
  const path: "webgpu" | "cpu" = (i.gpu && i.gpu.fits !== false) ? "webgpu" : "cpu";
  const inBrowser = { ...base, ...(minBrowserMemoryGiB && i.deviceMemory === undefined ? {suggestedMemoryGiB: minBrowserMemoryGiB} : {}), path, tight: fits.tight, tier: fits.tier.id, fallback: i.browser === "safari" ? null : fits.fallback };
  if (native && path === "cpu") return { ...inBrowser, offer: "choice", reason: "cpu" };
  // On an Intel Mac the local engine scores on the Metal GPU several times faster than the
  // browser can (anagramd/mps_detector.py): always offer it beside the in-browser engine.
  if (native && machine === "intel-mac") return { ...inBrowser, offer: "choice", reason: "intel-mac" };
  const reason = !native ? (machine === "intel-mac" ? "intel-mac" : "no-installer") : "webgpu";
  return { ...inBrowser, offer: "auto-inbrowser", reason };
}
