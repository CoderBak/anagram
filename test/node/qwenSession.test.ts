import { expect, it, vi } from "vitest";
import graphs from "../../anagramd/qwen-graphs.json";
import type { DetectorConfig } from "../../lib/detectorFormat";
import { QwenSession } from "../../lib/webengine/qwenSession";
import type { OrtModule } from "../../lib/webengine/session";

// Feed one tiny layer through the real weight reader without a downloaded model.
vi.mock("../../anagramd/qwen-graphs.json", async original => {
  const source = await original<{default: typeof graphs}>();
  return {...source, default: {
    ...source.default,
    linear_attention: {...source.default.linear_attention, weights: {projection:[2]}},
    heads: {...source.default.heads, weights: {"norm.weight":[2], output:[2]}},
  }};
});

function weights(table: object, data: ArrayBuffer) {
  const header = new TextEncoder().encode(JSON.stringify(table));
  const size = new ArrayBuffer(8);
  new DataView(size).setBigUint64(0, BigInt(header.length), true);
  return new Blob([size, header, data]);
}

it("hands ORT byte views of the widened BF16 weights and the original FP32 head", async () => {
  const cfg = {...graphs.config, rope_parameters: graphs.rope, layer_types:["linear_attention"],
    num_hidden_layers:1, vocab_size:1} as unknown as DetectorConfig;
  const words = new Uint16Array(1028);
  words.set([0x3f80, 0xc000, 0x3f00, 0x4000], 1024);
  const body = weights({
    "embed_tokens.weight": {shape:[1,1024], dtype:"BF16", data_offsets:[0,2048]},
    "layers.0.projection": {shape:[2], dtype:"BF16", data_offsets:[2048,2052]},
    "norm.weight": {shape:[2], dtype:"BF16", data_offsets:[2052,2056]},
  }, words.buffer);
  const head = weights({output:{shape:[2], dtype:"F32", data_offsets:[0,8]}}, new Float32Array([2.25,-1.125]).buffer);
  const seen: Record<string, number[]> = {};
  const release = vi.fn();
  const ort = {InferenceSession: {async create(_model: Uint8Array, {externalData}: {externalData: {path:string; data:Uint8Array}[]}) {
    for (const {path, data} of externalData) {
      expect(data).toBeInstanceOf(Uint8Array);
      seen[path] = [...new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4)];
    }
    return {release};
  }}} as unknown as OrtModule;
  const session = await QwenSession.create(ort, false, cfg, 512, body, head, new AbortController().signal);
  await session.release();
  expect(release).toHaveBeenCalledTimes(2);
  expect(seen).toEqual({projection:[1,-2], "norm.weight":[0.5,2], output:[2.25,-1.125]});
});
