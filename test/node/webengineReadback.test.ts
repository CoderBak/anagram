import { afterEach, describe, expect, it, vi } from "vitest";
import type { DetectorConfig, DetectorMeta } from "../../lib/detectorFormat";
import { Session, type Candidate, type OrtSession, type OrtTensor } from "../../lib/webengine/session";

const { create, release, dispose, run } = vi.hoisted(() => ({
  create: vi.fn(), release: vi.fn(), dispose: vi.fn(), run: vi.fn<OrtSession["run"]>(),
}));
vi.mock("../../lib/webengine/detectorGraph", () => ({ detectorGraph: async () => new Uint8Array(1) }));
vi.mock("onnxruntime-web", () => ({
  env: { wasm: {}, webgpu: {} }, InferenceSession: { create },
  Tensor: class { dispose = dispose; },
}));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

function load(protocol = "moz-extension:", device = "gpu", signal = new AbortController().signal) {
  vi.stubGlobal("location", { protocol });
  const candidate: Candidate = {
    device, label: device, id: device, runtime: "test", available: true, precision: "fp32", experimental: false,
  };
  create.mockResolvedValue({ run, release });
  return Session.detector({ ort: "onnxruntime-web", mjs: "", wasm: "" }, candidate,
    { model_type: "modernbert" } as DetectorConfig, { window: 512 } as DetectorMeta, [], signal);
}

function tensor(value: number, gpu = false): OrtTensor {
  const data = Float32Array.of(value);
  return {
    location: gpu ? "gpu-buffer" : "cpu", dims: [1], dispose,
    get data() { if (gpu) throw new Error("unmapped"); return data; },
    getData: vi.fn(async () => data),
  };
}
const output = (gpu = false) => ({ token: tensor(1, gpu), segment: tensor(2, gpu), mixed: tensor(3, gpu) });

describe("detector output transfers", () => {
  it("starts all reads before awaiting one, and disposes tensors only after all settle", async () => {
    const heads = output(true);
    const pending = Promise.withResolvers<Float32Array>();
    heads.segment.getData = vi.fn(() => pending.promise);
    run.mockResolvedValueOnce(output(true)).mockResolvedValueOnce(heads);
    const session = await load();
    expect(create.mock.calls[0]![1]).toMatchObject({ preferredOutputLocation: "gpu-buffer" });
    expect(dispose).toHaveBeenCalledTimes(4);
    const result = session.heads([0, 1, 2]);
    await Promise.resolve();
    for (const head of Object.values(heads)) expect(head.getData).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledTimes(4);
    pending.resolve(Float32Array.of(9));
    expect(await result).toEqual({ token: Float32Array.of(1), segment: Float32Array.of(9), mixed: Float32Array.of(3) });
    expect(dispose).toHaveBeenCalledTimes(8);
    await session.release();
  });

  it("drains an outstanding read after a sibling throws, then retries ordinary WebGPU outputs", async () => {
    const heads = output(true);
    const pending = Promise.withResolvers<Float32Array>();
    heads.token.getData = () => { throw new Error("unsupported read"); };
    heads.mixed.getData = vi.fn(() => pending.promise);
    run.mockResolvedValueOnce(heads).mockResolvedValueOnce(output());
    const loading = load();
    await vi.waitFor(() => expect(heads.mixed.getData).toHaveBeenCalledOnce());
    expect(dispose).not.toHaveBeenCalled();
    pending.resolve(Float32Array.of(3));
    const session = await loading;
    expect(release).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![1]).not.toHaveProperty("preferredOutputLocation");
    expect(session.device).toBe("webgpu");
    expect(dispose).toHaveBeenCalledTimes(8);
    await session.release();
  });

  it("does not try another session when cancelled during warmup", async () => {
    const cancel = new AbortController();
    run.mockImplementationOnce(async () => { cancel.abort(); return output(true); });
    await expect(load("moz-extension:", "gpu", cancel.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(create).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("reads mixed output locations even when the first output is already on the CPU", async () => {
    const heads = { ...output(), mixed: tensor(4, true) };
    run.mockResolvedValueOnce(output()).mockResolvedValueOnce(heads);
    const session = await load();
    expect((await session.heads([0, 1, 2])).mixed).toEqual(Float32Array.of(4));
    expect(heads.mixed.getData).toHaveBeenCalledOnce();
    await session.release();
  });

  it("tries normal WebGPU on a provider that rejects the output binding at creation", async () => {
    create.mockRejectedValueOnce(new Error("binding not supported"));
    run.mockResolvedValueOnce(output());
    const session = await load();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![1]).not.toHaveProperty("preferredOutputLocation");
    expect(release).not.toHaveBeenCalled();
    await session.release();
  });

  it.each([["chrome-extension:", "gpu"], ["safari-web-extension:", "gpu"], ["moz-extension:", "cpu"]])(
    "leaves %s %s output on the regular path", async (protocol, device) => {
      const heads = output();
      run.mockResolvedValueOnce(heads);
      const session = await load(protocol, device);
      expect(create.mock.calls[0]![1]).not.toHaveProperty("preferredOutputLocation");
      for (const head of Object.values(heads)) expect(head.getData).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledTimes(4);
      await session.release();
    });
});
