import { afterEach, expect, it, vi } from "vitest";
import graphs from "../../anagramd/qwen-graphs.json";
import { QwenSession } from "../../lib/webengine/qwenSession";
import { qwenCpuWeightBytes } from "../../lib/webengine/qwenMemory";
import type { DetectorConfig } from "../../lib/detectorFormat";
import type { OrtModule } from "../../lib/webengine/session";

afterEach(() => vi.unstubAllGlobals());

it("counts the resident layers and heads without charging the file-backed embedding", () => {
  const heads = qwenCpuWeightBytes([]);
  const linear = qwenCpuWeightBytes(["linear_attention"]) - heads;
  const full = qwenCpuWeightBytes(["full_attention"]) - heads;
  expect(linear).toBeGreaterThan(0);
  expect(full).toBeGreaterThan(0);
  expect(qwenCpuWeightBytes(["linear_attention","full_attention","linear_attention"])).toBe(heads + 2 * linear + full);
});

// The released 0.8B checkpoint uses full attention every fourth layer.
const releasedLayers = Array.from({length: 24}, (_, i) => (i + 1) % 4 ? "linear_attention" : "full_attention");

it("counts the released model's resident FP32 weights", () => {
  expect(qwenCpuWeightBytes(releasedLayers)).toBe(1_992_535_364);
});

it.each([
  {memory: 1, gpu: false, blocked: true},
  {memory: 2, gpu: false, blocked: true},
  {memory: 4, gpu: false, blocked: true},
  {memory: 8, gpu: false, blocked: false},
  {memory: undefined, gpu: false, blocked: false},
  {memory: 4, gpu: true, blocked: true},
  {memory: 8, gpu: true, blocked: false},
  {memory: 4, gpu: false, blocked: false, layers: releasedLayers.slice(0, 4)},
])("checks the selected layers before any weight reads ($memory GiB, gpu=$gpu, blocked=$blocked)", async ({memory, gpu, blocked, layers = releasedLayers}) => {
  vi.stubGlobal("navigator", {deviceMemory: memory});
  const cfg = {...graphs.config, rope_parameters: graphs.rope, layer_types: layers, num_hidden_layers: layers.length, vocab_size: 248320} as unknown as DetectorConfig;
  const weights = new Blob();
  const read = vi.spyOn(weights, "slice").mockImplementation(() => { throw new Error("reading weights"); });
  await expect(QwenSession.create({} as OrtModule, gpu, cfg, 512, weights, new Blob(), new AbortController().signal))
    .rejects.toThrow(blocked ? /smaller detector/ : "reading weights");
  expect(read).toHaveBeenCalledTimes(blocked ? 0 : 1);
});
