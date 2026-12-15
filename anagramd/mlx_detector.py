"""Run the ModernBERT detector on the Apple GPU with MLX, mirroring detector-graph.json."""

import numpy as np

from model_plan import mlx_thread


class MLXSession:
    """The ONNX session's interface: run(None, {"input_ids": ids}) -> token, segment, mixed.

    Every MLX call runs on model_plan.mlx_thread(): a stream belongs to the thread that made it."""

    def __init__(self, root, cfg):
        self.owner = mlx_thread()
        self.owner.submit(self._load, root, cfg).result()

    def _load(self, root, cfg):
        import mlx.core as mx

        self.mx = mx
        self.w = mx.load(str(root / "backbone/model.safetensors"))
        self.w.update(mx.load(str(root / "head.safetensors")))
        mx.eval(self.w)
        kinds = cfg.get("layer_types") or [
            "sliding_attention" if i % cfg["global_attn_every_n_layers"] else "full_attention"
            for i in range(cfg["num_hidden_layers"])
        ]
        theta = {
            kind: cfg.get("rope_parameters", {}).get(kind, {}).get("rope_theta")
            or cfg["global_rope_theta" if kind == "full_attention" else "local_rope_theta"]
            for kind in ("full_attention", "sliding_attention")
        }
        self.layers = [(kind, theta[kind]) for kind in kinds]
        self.hidden, self.heads = cfg["hidden_size"], cfg["num_attention_heads"]
        self.half = cfg["local_attention"] // 2
        # Every window length compiles its own kernels; without a cap their buffers stay cached.
        mx.set_cache_limit(256 << 20)

    def run(self, _, feed):
        return self.owner.submit(self._run, np.asarray(feed["input_ids"])).result()

    def _run(self, ids):
        mx, w = self.mx, self.w
        n, heads, hidden = len(ids), self.heads, self.hidden
        dim = hidden // heads
        ln = lambda x, key: mx.fast.layer_norm(x, w[key], None, 1e-5)
        pos = mx.arange(n)
        sliding = mx.where(mx.abs(pos[:, None] - pos[None, :]) <= self.half, 0.0, -1e9)
        x = ln(w["embeddings.tok_embeddings.weight"][mx.array(ids)], "embeddings.norm.weight")
        for i, (kind, theta) in enumerate(self.layers):
            p = f"layers.{i}."
            a = x if i == 0 else ln(x, p + "attn_norm.weight")
            q, k, v = (a @ w[p + "attn.Wqkv.weight"].T).reshape(n, 3, heads, dim).transpose(1, 2, 0, 3)
            q = mx.fast.rope(q[None], dim, traditional=False, base=theta, scale=1.0, offset=0)
            k = mx.fast.rope(k[None], dim, traditional=False, base=theta, scale=1.0, offset=0)
            o = mx.fast.scaled_dot_product_attention(
                q, k, v[None], scale=dim**-0.5, mask=None if kind == "full_attention" else sliding)
            x = x + o[0].transpose(1, 0, 2).reshape(n, hidden) @ w[p + "attn.Wo.weight"].T
            g, u = mx.split(ln(x, p + "mlp_norm.weight") @ w[p + "mlp.Wi.weight"].T, 2, axis=-1)
            x = x + (g * 0.5 * (1 + mx.erf(g / 2**0.5)) * u) @ w[p + "mlp.Wo.weight"].T
        x = ln(x, "final_norm.weight")
        token = x @ w["token_head.weight"].T
        cls = x[:1]
        segment = cls @ w["segment_head.weight"].T + w["segment_head.bias"]
        mixed = cls @ w["mixed_head.weight"].T + w["mixed_head.bias"]
        mx.eval(token, segment, mixed)
        return np.array(token), np.array(segment), np.array(mixed)

    def close(self):
        self.owner.submit(lambda: (self.__dict__.pop("w", None), self.mx.clear_cache())).result()
