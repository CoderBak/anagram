"""Exercise release switching through the native component with small local checkpoints."""

import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "anagramd"))
import numpy as np
from tokenizers import Tokenizer, models, pre_tokenizers
import detector
import native_component
from native_component import NativeComponent


def tensor_file(shapes):
    table, chunks, at = {}, [], 0
    for name, shape in shapes.items():
        value = np.zeros(shape, dtype="<f4").tobytes()
        table[name] = {"shape": shape, "dtype": "F32", "data_offsets": [at, at + len(value)]}
        chunks.append(value)
        at += len(value)
    header = json.dumps(table).encode()
    return struct.pack("<Q", len(header)) + header + b"".join(chunks)


def fixture(day, label):
    hidden = 8
    backbone = tensor_file(
        {
            "embeddings.tok_embeddings.weight": [5, hidden],
            "embeddings.norm.weight": [hidden],
            "layers.0.attn.Wqkv.weight": [3 * hidden, hidden],
            "layers.0.attn.Wo.weight": [hidden, hidden],
            "layers.0.mlp_norm.weight": [hidden],
            "layers.0.mlp.Wi.weight": [32, hidden],
            "layers.0.mlp.Wo.weight": [hidden, 16],
            "final_norm.weight": [hidden],
        }
    )
    heads = tensor_file(
        {
            "token_head.weight": [3, hidden],
            "segment_head.weight": [15, hidden],
            "segment_head.bias": [15],
            "mixed_head.weight": [2, hidden],
            "mixed_head.bias": [2],
        }
    )
    tok = Tokenizer(
        models.BPE({"[UNK]": 0, "[CLS]": 1, "[SEP]": 2, "[PAD]": 3, "a": 4}, [], unk_token="[UNK]")
    )
    tok.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
    meta = dict(
        format="anagram-detector/1",
        classes=detector.LABELS,
        heads=["token", "segment", "mixed"],
        decoder="linear_chain_crf",
        language="en",
        release_date=day,
        size="1m",
        window=64,
        stride=32,
        min_words=5,
    )
    cfg = dict(
        model_type="modernbert",
        hidden_activation="gelu",
        norm_eps=1e-5,
        attention_bias=False,
        mlp_bias=False,
        norm_bias=False,
        is_causal=False,
        hidden_size=8,
        num_attention_heads=2,
        local_attention=8,
        layer_types=["full_attention"],
        cls_token_id=1,
        sep_token_id=2,
        rope_parameters={
            k: dict(rope_type="default", rope_theta=10000.0)
            for k in ["full_attention", "sliding_attention"]
        },
    )
    alpha = [0, 0, 0]
    alpha[label] = 5
    crf = dict(
        W=[[0] * 6 for _ in range(3)], alpha=alpha, delta=[0] * 3, gamma=1, l_min=1, **{"lambda": 1}
    )
    assets = {
        "config.json": json.dumps(meta).encode(),
        "crf.json": json.dumps(crf).encode(),
        "backbone/config.json": json.dumps(cfg).encode(),
        "tokenizer/tokenizer.json": tok.to_str().encode(),
        "backbone/model.safetensors": backbone,
        "head.safetensors": heads,
    }
    pin = dict(
        schema_version=1,
        repository=detector.SOURCE,
        release=day + "-1m",
        revision=hashlib.sha1(day.encode()).hexdigest(),
        files=[
            dict(path=k, size_bytes=len(b), sha256=hashlib.sha256(b).hexdigest())
            for k, b in assets.items()
        ],
    )
    return pin, assets


class ReleaseTests(unittest.TestCase):
    def test_cpu_optimizations_are_limited_to_apple_silicon(self):
        from runtime_controller import import_onnxruntime
        ort = import_onnxruntime()
        for system, arch, apple in (("Darwin", "arm64", True), ("Darwin", "x86_64", False),
                                    ("Linux", "aarch64", False), ("Windows", "AMD64", False)):
            with self.subTest(system=system, arch=arch), patch.object(detector.platform, "system", return_value=system), \
                    patch.object(detector.platform, "machine", return_value=arch):
                options = detector._cpu_options(ort, Path.cwd())
                self.assertLessEqual(options.intra_op_num_threads, 8)
                if apple:
                    self.assertEqual(options.get_session_config_entry("session.intra_op.allow_spinning"), "0")
                    with self.assertRaises(RuntimeError):
                        options.get_session_config_entry("session.disable_prepacking")
                else:
                    self.assertEqual(options.get_session_config_entry("session.disable_prepacking"), "1")

    def test_repository_move_preserves_saved_revisions_only(self):
        from safe_files import atomic_state_json, retire_state_json

        pin = json.loads(detector.DEFAULT.read_text())
        self.assertEqual(pin["repository"], "cal-data-audit/anagram-detector")
        legacy = dict(pin, repository="CoderBak/anagram-detectors",
                      revision="7ab191a18cd77354d0462d9ad2c1335d1ad1580e",
                      files=[dict(f, path="model.json") if f["path"] == "config.json" else f for f in pin["files"]])
        self.assertEqual(detector.hub_release(legacy), pin)
        with self.assertRaises(ValueError):
            detector.validate_release(legacy)
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            (home / ".anagram-home").touch()
            active, pending = home / "active-detector.json", home / "pending-detector.json"
            atomic_state_json(active, legacy)
            atomic_state_json(pending, dict(legacy, revision="b" * 40))
            self.assertEqual(detector.selected(home), dict(legacy, revision="b" * 40))
            self.assertEqual(detector.selected(home, pending=False), legacy)
            retire_state_json(pending)
            self.assertIn(dict(legacy, revision="b" * 40), list(detector.archived_releases(home)))
            atomic_state_json(pending, dict(legacy, repository="other/repo"))
            with self.assertRaises(ValueError):
                detector.selected(home)

    def test_old_download_uses_the_new_commit_and_filename_without_relocating_partials(self):
        from download_modelkit import install_streaming
        from hub_transfer import CheckpointWriter

        pin, assets = fixture("2026-12-01", 0)
        legacy = dict(pin, repository="CoderBak/anagram-detectors",
                      revision="cb4029e8152413833be102696b84b33e93f674e5",
                      files=[dict(f, path="model.json") if f["path"] == "config.json" else f for f in pin["files"]])
        base = "https://huggingface.co/cal-data-audit/anagram-detector/resolve/68493e3c88e4ff439c3d73a3d28a55f0ba00657c/"
        weight = "backbone/model.safetensors"
        prefix = assets[weight][:17]
        requests = []

        def transfer(url, part, size, offset, **kwargs):
            self.assertTrue(url.startswith(base), url)
            remote = url[len(base):]
            requests.append(remote)
            self.assertEqual(offset, len(prefix) if remote == weight else 0)
            with part.open("ab") as stream:
                stream.write(assets[remote][offset:])
            kwargs["progress"](size)

        with tempfile.TemporaryDirectory() as temp:
            folder = detector.model_dir(Path(temp), legacy)
            part = folder.with_name(".incoming-" + folder.name) / (weight + ".part")
            part.parent.mkdir(parents=True)
            entry = next(f for f in legacy["files"] if f["path"] == weight)
            with part.open("w+b") as stream:
                CheckpointWriter(stream, part, entry["sha256"]).write(prefix)
            install_streaming(folder, legacy, transfer=transfer)
            self.assertEqual((folder / weight).read_bytes(), assets[weight])
            self.assertEqual(set(requests), set(assets))
            self.assertEqual((folder / "model.json").read_bytes(), assets["config.json"])
            self.assertEqual(detector.metadata_path(folder, legacy), folder / "model.json")

    def test_weighted_verdict_boundaries(self):
        from fitted_releases import labeled_character_bucket

        for h, a, g, expected in (
            (85, 12, 3, 0), (80, 20, 0, 0), (90, 0, 10, 0), (79, 21, 0, 1),
            (0, 41, 59, 1), (0, 40, 60, 2), (20, 0, 80, 2),
        ):
            with self.subTest(counts=(h, a, g)):
                self.assertEqual(labeled_character_bucket(np.array([h, a, g])), expected)

    def test_checkpoint_typography_with_pasted_controls(self):
        self.assertEqual(detector.normalize("\u001eA\u200b–B\u0085—\u0085C\u001f"), "A - B -- C")
        self.assertEqual([m.end() for m in detector.SENTENCE.finditer("A.\u0085B.\u001eC.")], [2, 5, 8])

    def test_switch_restart_and_failed_update(self):
        first, second, bad = (fixture(f"2026-12-0{i}", k) for i, k in [(1, 0), (2, 2), (3, 1)])
        with (
            tempfile.TemporaryDirectory() as temp,
            patch("engine.LanguageId", return_value=SimpleNamespace(enabled=False, name=None)),
            patch.object(
                native_component,
                "LID_ENTRY",
                dict(path="lid.176.ftz", size_bytes=1, sha256=hashlib.sha256(b"L").hexdigest()),
            ),
        ):
            home = Path(temp).resolve()
            (home / ".native-component.json").write_text(
                json.dumps(dict(home=str(home), host=native_component.HOST_NAME, schema_version=1))
            )

            def download(cancel, progress):
                if component.pin == bad[0]:
                    raise IOError("Model update interrupted")
                assets = second[1] if component.pin == second[0] else first[1]
                for name, data in assets.items():
                    path = component.model_dir / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(data)
                if component.pin == second[0]:
                    (component.model_dir / "detector.onnx").write_bytes(b"unrelated document")
                component.lid_path.write_bytes(b"L")

            def settled():
                component.thread.join(timeout=15)
                self.assertFalse(component.thread.is_alive())
                self.assertEqual(component.status()["state"], "ready", component.status())

            def score():
                reply = component.handle(
                    "score",
                    dict(v="3.0", blocks=[dict(id="p", text="a a a a a a"), dict(id="short", text="a")]),
                )[1]
                self.assertTrue(reply["results"][1]["insufficient"])
                self.assertEqual(reply["results"][0]["sentenceLabels"], [reply["results"][0]["bucket"]])
                return reply["model"]["id"], reply["results"][0]["bucket"]

            component = NativeComponent(home, pin=first[0], downloader=download)
            try:
                component.start()
                settled()
                self.assertEqual(score(), (first[0]["release"], 0))
                self.assertFalse((component.model_dir / "detector.onnx").exists())
                component.handle("models.select", {"release": second[0]})
                settled()
                self.assertEqual(score(), (second[0]["release"], 2))
                self.assertFalse(detector.model_dir(home, first[0]).exists())
                self.assertEqual((component.model_dir / "detector.onnx").read_bytes(), b"unrelated document")
                component.handle("models.select", {"release": bad[0]})
                settled()
                self.assertEqual(score(), (second[0]["release"], 2))
            finally:
                component.close()
            component = NativeComponent(
                home, downloader=lambda *_: self.fail("Offline restart downloaded a model")
            )
            try:
                component.start()
                settled()
                self.assertEqual(score(), (second[0]["release"], 2))
            finally:
                component.close()


class MLXParity(unittest.TestCase):
    def test_mlx_matches_onnx_on_random_weights(self):
        try:
            self.assertTrue(detector.mlx_gpu())
        except AssertionError:
            self.skipTest("requires MLX on a Metal GPU")
        from detector_graph import compile_graph
        from mlx_detector import MLXSession
        from runtime_controller import import_onnxruntime

        ort = import_onnxruntime()
        rng = np.random.default_rng(0)
        hidden, kinds = 16, ["full_attention", "sliding_attention", "sliding_attention"]
        shapes = {"embeddings.tok_embeddings.weight": [40, hidden], "embeddings.norm.weight": [hidden],
                  "final_norm.weight": [hidden]}
        for i in range(len(kinds)):
            shapes |= {f"layers.{i}.attn.Wqkv.weight": [3 * hidden, hidden], f"layers.{i}.attn.Wo.weight": [hidden, hidden],
                       f"layers.{i}.mlp_norm.weight": [hidden], f"layers.{i}.mlp.Wi.weight": [64, hidden],
                       f"layers.{i}.mlp.Wo.weight": [hidden, 32]}
            if i:
                shapes[f"layers.{i}.attn_norm.weight"] = [hidden]
        heads = {"token_head.weight": [3, hidden], "segment_head.weight": [15, hidden], "segment_head.bias": [15],
                 "mixed_head.weight": [2, hidden], "mixed_head.bias": [2]}

        def tensors(spec):
            table, chunks, at = {}, [], 0
            for name, shape in spec.items():
                value = rng.standard_normal(shape).astype("<f4").tobytes()
                table[name] = {"shape": shape, "dtype": "F32", "data_offsets": [at, at + len(value)]}
                chunks.append(value)
                at += len(value)
            header = json.dumps(table).encode()
            return struct.pack("<Q", len(header)) + header + b"".join(chunks)

        cfg = dict(model_type="modernbert", hidden_activation="gelu", norm_eps=1e-5, attention_bias=False,
                   mlp_bias=False, norm_bias=False, is_causal=False, hidden_size=hidden, num_attention_heads=2,
                   local_attention=8, layer_types=kinds, cls_token_id=1, sep_token_id=2,
                   rope_parameters={k: dict(rope_type="default", rope_theta=10000.0) for k in kinds})
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "backbone").mkdir()
            (root / "backbone/model.safetensors").write_bytes(tensors(shapes))
            (root / "head.safetensors").write_bytes(tensors(heads))
            opts = ort.SessionOptions()
            opts.add_session_config_entry("session.model_external_initializers_file_folder_path", str(root))
            onnx = ort.InferenceSession(compile_graph(root, cfg, dict(window=64)), opts,
                                        providers=["CPUExecutionProvider"])
            mlx = MLXSession(root, cfg)
            try:
                for n in (5, 30):
                    ids = rng.integers(3, 40, n).astype(np.int64)
                    for a, b in zip(onnx.run(None, {"input_ids": ids}), mlx.run(None, {"input_ids": ids})):
                        np.testing.assert_allclose(b, a, rtol=1e-3, atol=1e-3)
            finally:
                mlx.close()


class PublishedCheckpointParity(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("ANAGRAM_TEST_DETECTOR_DIR"), "requires a local detector snapshot")
    def test_published_sentence_and_document_outputs(self):
        """Reads an existing November 28 snapshot. Expected values come from the published PyTorch detector."""
        root = Path(os.environ["ANAGRAM_TEST_DETECTOR_DIR"])
        release = json.loads(detector.metadata_path(root, {}).read_text())["release_id"]
        labels, counts, bucket = {
            "2026-11-28-400m-ettin_research": ([1, 1, 2, 2], [0, 167, 163], 1),
            "2026-11-28-0.8b-qwen3.5_research": ([1, 2, 2, 2], [0, 114, 216], 2),
        }[release]
        text = (Path(__file__).parent / "fixtures/detector-passage.txt").read_text(encoding="utf-8").strip()
        model = detector.Detector(root, {"release": release, "revision": "test"}, None)
        result, = model.score([text])
        self.assertEqual(result["sentenceLabels"], labels)
        self.assertEqual(result["bucket"], bucket)
        self.assertEqual(result["probs"], [n / len(text) for n in counts])
        # Raw spans and class shares below were generated by HF revision 3c1c990.
        first = (
            "I took the early train to the town where my grandfather had worked as a signalman. "
            "The station building was smaller than I remembered, and somebody had painted the doors blue. "
            "On the platform a woman was balancing a paper cup on her suitcase while she searched for her ticket. "
            "We talked about the rain until her train arrived."
        )
        marked = "# Note\n\n**“Look—here”** [station](https://example.com) &amp; " + first
        scored, refused = model.score([marked, "the same five words appear " * 24])
        ettin = "ettin" in release
        self.assertEqual(scored["tokens"], 75 if ettin else 74)
        self.assertEqual(scored["sourceRanges"], [[2, 6, 0 if ettin else 2], [10, 21, 2],
                                                  [23, 24, 2], [25, 32, 2], [54, 387, 2]])
        self.assertEqual(scored["labeledChars"], 355)
        self.assertEqual(refused["tokens"], 0)
        self.assertEqual(refused["preprocessing"]["reasons"], ["excessive_repetition", "insufficient_usable_text"])



if __name__ == "__main__":
    unittest.main()
