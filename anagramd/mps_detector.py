"""The detector graph (detector-graph.json) in PyTorch on a Metal GPU, for Intel Macs.

ONNX Runtime ships no GPU provider for macOS that runs this graph on an AMD or Intel
GPU (CoreML partitions it back to the CPU), and its last Intel macOS wheel is 1.23.
PyTorch 2.2.2, the last release with Intel macOS wheels, runs it on Metal through MPS.

Measured on a MacBook Pro 16" (2019; i9-9980HK, Radeon Pro 5500M 4 GB), one 514-token
window: ONNX Runtime CPU 0.95-1.13 s, OpenVINO CPU 2.6 s, ONNX Runtime CoreML 0.90 s,
this module 0.26 s (max |logit - ONNX| 4e-4). Batching windows gains little more
(4.25 windows/s at 8). FP16 overflows: the model was trained under bf16 autocast.

Weights are transposed once at load: MPS multiplies by a transposed (strided) operand
about 5x slower than by a contiguous one on these GPUs, which made a naive port no
faster than the CPU.
"""
import json

import numpy as np

from detector_graph import check_config


def mps_unavailable_reason():
    """None when this machine can run the session, else why not."""
    try:
        import torch
    except ImportError:
        return "PyTorch is not installed"
    if not torch.backends.mps.is_available():
        return "No Metal GPU is available to PyTorch"
    return None


class MpsDetectorSession:
    """Drop-in for the ONNX Runtime session: run(None, {"input_ids": int64[n]}) returns
    [token float32[n, 3], segment float32[1, 15], mixed float32[1, 2]]."""

    def __init__(self, root, cfg, meta):
        import torch
        from safetensors.torch import load_file

        self.torch = torch
        self.kinds = check_config(cfg, meta)
        self.dev = torch.device("mps")
        self.hidden, self.heads = cfg["hidden_size"], cfg["num_attention_heads"]
        self.dim = self.hidden // self.heads
        width = meta["window"] + 2
        weights = load_file(root / "backbone/model.safetensors")
        weights.update(load_file(root / "head.safetensors"))
        # Projections become [in, out] and contiguous; the embedding table stays a lookup table.
        self.w = {k: (v.T.contiguous() if v.ndim == 2 and k != "embeddings.tok_embeddings.weight" else v)
                  .to(self.dev, torch.float32) for k, v in weights.items()}
        del weights
        self.rope = {}
        for kind in ("full_attention", "sliding_attention"):
            params = cfg.get("rope_parameters", {}).get(kind, {
                "rope_type": "default",
                "rope_theta": cfg.get("global_rope_theta" if kind == "full_attention" else "local_rope_theta", 0)})
            inv = params["rope_theta"] ** (-np.arange(0, self.dim, 2) / self.dim)
            angles = np.outer(np.arange(width), inv)
            angles = np.concatenate([angles, angles], axis=1)
            self.rope[kind] = tuple(torch.tensor(f(angles), dtype=torch.float32, device=self.dev) for f in (np.cos, np.sin))
        distance = np.abs(np.arange(width)[:, None] - np.arange(width))
        self.local = torch.tensor(np.where(distance > cfg["local_attention"] // 2, -1e9, 0),
                                  dtype=torch.float32, device=self.dev)
        self.synchronize()

    def synchronize(self):
        self.torch.mps.synchronize()

    def accelerator_bytes(self):
        return int(self.torch.mps.driver_allocated_memory())

    def _ln(self, x, name):
        return self.torch.nn.functional.layer_norm(x, (self.hidden,), self.w[name], None, 1e-5)

    @staticmethod
    def _rotate(x, cos, sin):
        torch = __import__("torch")
        x1, x2 = x.chunk(2, -1)
        return x * cos + torch.cat([-x2, x1], -1) * sin

    def run(self, _outputs, feeds):
        torch, F, w = self.torch, self.torch.nn.functional, self.w
        with torch.inference_mode():
            ids = torch.from_numpy(np.ascontiguousarray(feeds["input_ids"], dtype=np.int64)).to(self.dev)
            n = ids.shape[0]
            x = self._ln(F.embedding(ids, w["embeddings.tok_embeddings.weight"]), "embeddings.norm.weight")
            for i, kind in enumerate(self.kinds):
                p = f"layers.{i}."
                h = x if i == 0 else self._ln(x, p + "attn_norm.weight")
                qkv = (h @ w[p + "attn.Wqkv.weight"]).view(n, 3, self.heads, self.dim).permute(1, 2, 0, 3)
                cos, sin = (t[:n] for t in self.rope[kind])
                q, k, v = self._rotate(qkv[0], cos, sin), self._rotate(qkv[1], cos, sin), qkv[2]
                scores = (q @ k.transpose(-1, -2)) * self.dim ** -0.5
                if kind == "sliding_attention":
                    scores = scores + self.local[:n, :n]
                o = (scores.softmax(-1) @ v).transpose(0, 1).reshape(n, self.hidden)
                x = x + o @ w[p + "attn.Wo.weight"]
                a, g = (self._ln(x, p + "mlp_norm.weight") @ w[p + "mlp.Wi.weight"]).chunk(2, -1)
                x = x + (F.gelu(a) * g) @ w[p + "mlp.Wo.weight"]
            x = self._ln(x, "final_norm.weight")
            cls = x[:1]
            out = (x @ w["token_head.weight"],
                   cls @ w["segment_head.weight"] + w["segment_head.bias"],
                   cls @ w["mixed_head.weight"] + w["mixed_head.bias"])
            return [t.float().cpu().numpy() for t in out]
