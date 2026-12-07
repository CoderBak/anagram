import { linear_attention, full_attention, heads } from "../../anagramd/qwen-graphs.json";

function weightBytes(weights: Record<string, number[]>): number {
  return Object.values(weights).reduce((sum, shape) => sum + shape.reduce((n, dim) => n * dim, 4), 0);
}

/** Resident FP32 weights across sessions. The vocabulary embedding stays file-backed. */
export function qwenCpuWeightBytes(layers: readonly string[]): number {
  const linear = weightBytes(linear_attention.weights);
  const full = weightBytes(full_attention.weights);
  return layers.reduce((sum, kind) => {
    if (kind === "linear_attention") return sum + linear;
    if (kind === "full_attention") return sum + full;
    throw new Error("Unsupported Qwen detector configuration");
  }, weightBytes(heads.weights));
}

export function reportedMemoryGiB(): number | undefined {
  const gib = (globalThis.navigator as Navigator & {deviceMemory?: number})?.deviceMemory;
  return gib !== undefined && Number.isFinite(gib) && gib > 0 ? gib : undefined;
}

// The browser reports coarse total-RAM buckets. Budget up to 45% for resident weights.
export function minimumModelMemoryGiB(bytes: number): number {
  return 2 ** Math.ceil(Math.log2(bytes / (0.45 * 2 ** 30)));
}

export const QWEN_MEMORY_ERROR = "This detector needs more memory. Choose a smaller detector.";
export function checkQwenMemory(layers: readonly string[], memoryGiB = reportedMemoryGiB()): void {
  if (memoryGiB !== undefined && memoryGiB < minimumModelMemoryGiB(qwenCpuWeightBytes(layers)))
    throw new Error(QWEN_MEMORY_ERROR);
}
