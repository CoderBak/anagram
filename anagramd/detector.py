"""Local three-class detector for dated Anagram releases."""

import datetime
import json
import os
import platform
from pathlib import Path
import re
import threading
import time
import unicodedata

from fitted_releases import FITTED_RELEASES, labeled_character_bucket
from inference_passes import PassQueue

LABELS = ["human", "ai_assisted", "ai_generated"]
DEFAULT = Path(__file__).with_name("detector-release.json")
RELEASE = re.compile(r"(\d{4}-\d{2}-\d{2})-((?:[1-9]\d*|0(?=\.))(?:\.\d+)?[mb])(?:-[a-z0-9]+(?:[._-][a-z0-9]+)*)?")
SENTENCE = re.compile(r"""[.!?…]+["'”’)\]]*(?=\s|$)|\n\s*\n""")
WORDS = re.compile(r"\b\w+(?:['’]\w+)*\b")
_BUNDLED = json.loads(DEFAULT.read_text())
_MIGRATION = json.loads(DEFAULT.with_name("detector-migration.json").read_text())
SOURCE = _BUNDLED["repository"]
FILES = {f["path"] for f in _BUNDLED["files"]}


def validate_release(pin):
    from download_modelkit import validate_pin

    validate_pin(pin)
    match = RELEASE.fullmatch(pin.get("release", ""))
    if (
        not match
        or float(match[2][:-1]) <= 0
        or len(pin["release"]) > 96
        or pin["repository"] != SOURCE
        or {f["path"] for f in pin["files"]} != FILES
    ):
        raise ValueError("Invalid detector release")
    datetime.date.fromisoformat(match[1])
    for f in pin["files"]:
        limit = 32 * 2**30 if f["path"] == "backbone/model.safetensors" else (32 if f["path"] == "tokenizer/tokenizer.json" else 16) * 2**20
        if not 0 < f["size_bytes"] <= limit:
            raise ValueError("Invalid detector file size")
    return pin


def hub_revision(revision):
    return _MIGRATION["revisions"].get(revision, revision)


def hub_release(pin):
    """Resolve a saved local pin without moving its directory or invalidating resumable downloads."""
    if not isinstance(pin, dict) or pin.get("repository") != _MIGRATION["repository"]:
        return pin
    from download_modelkit import validate_pin
    validate_pin(pin)
    files = [dict(f, path="config.json") if f["path"] == "model.json" else f for f in pin["files"]]
    return dict(pin, repository=SOURCE, revision=hub_revision(pin["revision"]), files=files)


def _saved_release(pin):
    validate_release(hub_release(pin))
    return pin


def metadata_path(root, pin):
    # Direct snapshots used for parity checks have no installation manifest.
    if "files" not in pin and not (root / "config.json").is_file():
        return root / "model.json"
    # The local name is covered by the installation's original hash receipt.
    if any(f["path"] == "model.json" for f in pin.get("files", ())):
        return root / "model.json"
    return root / "config.json"


def selected(home, pending=True):
    from safe_files import read_json

    for name in (
        ["pending-detector.json", "active-detector.json"] if pending else ["active-detector.json"]
    ):
        try:
            return _saved_release(read_json(home / name, max_bytes=16384))
        except FileNotFoundError:
            continue
    return validate_release(json.loads(DEFAULT.read_text()))


def reuse_weights(home, pin):
    """Link already verified identical files into the pending revision on the same disk."""
    from download_modelkit import matches, plain_tree

    previous = selected(home, pending=False)
    if previous["revision"] == pin["revision"]:
        return
    old, new = model_dir(home, previous), model_dir(home, pin)
    plain_tree(old)
    plain_tree(new)
    hashes = {f["path"]: f["sha256"] for f in previous["files"]}
    for entry in pin["files"]:
        name = entry["path"]
        target = new / name
        if target.exists() or hashes.get(name) != entry["sha256"] or not matches(old / name, entry):
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.link(old / name, target)
        except OSError:
            pass


def retire_legacy_files(home):
    """Remove only recognized installed EditLens artifacts after the new runtime is ready."""
    from download_modelkit import matches, plain_tree
    legacy = home / "models/editlens_roberta-large"
    if not legacy.exists():
        return
    plain_tree(legacy)
    files = json.loads(Path(__file__).with_name("modelkit.json").read_text())["files"]
    for entry in files:
        path = legacy / entry["path"]
        if matches(path, entry):
            path.unlink()
    for directory, _, _ in os.walk(legacy, topdown=False):
        folder = Path(directory)
        if not any(folder.iterdir()):
            folder.rmdir()


def archived_releases(home):
    """Verified detector selections whose files may survive a failed model switch."""
    from safe_files import is_link, read_json, sha256_file
    directory = home / "run"
    if is_link(directory) or directory.is_mount():
        return
    for path in directory.glob(".anagram-detector-*.json"):
        stamp = re.fullmatch(r"\.anagram-detector-([a-f0-9]{64})\.json", path.name)
        if not stamp or is_link(path):
            continue
        try:
            value = read_json(path, max_bytes=65536)
            if (isinstance(value, dict) and value.get("home") == str(home)
                    and sha256_file(path) == stamp[1]):
                yield _saved_release(value["pin"])
        except (FileNotFoundError, KeyError, TypeError, ValueError):
            continue


def model_dir(home, pin):
    return home / "models" / ("detector-" + pin["revision"])


def plan(pin, profile):
    return dict(
        schema_version=1,
        profile=profile,
        devices=["CPU · ONNX Runtime"],
        selected_paths=[e["path"] for e in pin["files"]],
        total_bytes=sum(e["size_bytes"] for e in pin["files"]),
    )


def normalize(text):
    text = unicodedata.normalize("NFC", text).translate(
        str.maketrans("‘’‚′“”„″", "''''\"\"\"\"")
    )
    text = re.sub(r"(?<=\w)–(?=\w)", "-", text)
    # Start the optional padding at a whitespace boundary so long indents take linear time.
    text = re.sub(r"(?:(?<!\s)\s+)?([—–])\s*", lambda m: " -- " if m[1] == "—" else " - ", text).replace("…", "...")
    text = text.translate(str.maketrans("   ", "   ", "\u200b\u200c\u200d\ufeff"))
    return re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]{2,}", " ", re.sub(r"(?<![ \t])[ \t]+\n", "\n", text))).strip()


def check_metadata(meta, crf, pin):
    match = RELEASE.fullmatch(pin["release"])
    if (
        meta.get("format") != "anagram-detector/1"
        or meta.get("classes") != LABELS
        or meta.get("heads") != ["token", "segment", "mixed"]
        or (meta.get("decoder") != "linear_chain_crf" and not (
            "decoder" not in meta and meta.get("release_id") == pin["release"] and
            meta.get("document_fraction_basis") == "all_labeled_characters"))
        or meta.get("release_id", pin["release"]) != pin["release"]
        or meta.get("architecture", "modernbert") not in ("modernbert", "qwen3_5_text")
        or (meta.get("architecture") == "qwen3_5_text" and meta.get("copies") != 2)
        or meta.get("document_fraction_basis") not in (None, "all_labeled_characters")
        or meta.get("language") != "en"
        or (meta.get("release_date"), meta.get("size")) != match.groups()
        or not 0 < meta["stride"] <= meta["window"] <= 2048
        or not 1 <= meta["min_words"] <= 10000
        or not 1 <= crf.get("l_min", 0) <= meta["window"]
    ):
        raise ValueError("Unsupported detector release metadata")


def _cpu_options(ort, root):
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = min(8, os.cpu_count() or 1)
    if platform.system() == "Darwin" and platform.machine() == "arm64":
        # Keep ORT's default weight prepacking and let idle CPU workers sleep between passes.
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
    else:
        opts.add_session_config_entry("session.disable_prepacking", "1")
    opts.add_session_config_entry("session.model_external_initializers_file_folder_path", str(root.resolve()))
    return opts


class Detector:
    dtype_name = "fp32"
    device = "cpu"
    n_buckets = 3
    @property
    def last_run_ms(self):
        return getattr(self.timings, "run", 0.0)

    @property
    def last_wait_ms(self):
        return getattr(self.timings, "wait", 0.0)

    def __init__(self, root, pin, lid, device="cpu"):
        import numpy as np
        from runtime_controller import import_onnxruntime
        ort = import_onnxruntime()
        from tokenizers import Tokenizer
        from detector_graph import compile_graph
        from download_modelkit import plain_tree

        plain_tree(root)
        self.pin, self.lid = pin, lid
        self.fitted = pin["release"] in FITTED_RELEASES
        self.meta = json.loads(metadata_path(root, pin).read_text())
        self.crf = json.loads((root / "crf.json").read_text())
        check_metadata(self.meta, self.crf, pin)
        self.max_length = self.meta["window"] + 2
        self.device = device
        runtime = "torch-mps" if device == "mps" else "ort-cpu"
        self.version = pin["revision"] + (f"-{runtime}-fit040-weighted" if self.fitted else f"-{runtime}-crf3")
        self.tokenizer = Tokenizer.from_file(str(root / "tokenizer/tokenizer.json"))
        cfg = json.loads((root / "backbone/config.json").read_text())
        architecture = self.meta.get("architecture", "modernbert")
        if cfg["model_type"] != architecture:
            raise ValueError("Detector architecture does not match its backbone")
        self.qwen = architecture == "qwen3_5_text"
        if self.qwen and device != "cpu":
            raise ValueError("This detector runs on the CPU only")
        if self.qwen:
            from qwen_detector import QwenDetectorSession
            self.session = QwenDetectorSession(root, cfg, self.meta["window"], ort)
        elif device == "mps":
            self.cls, self.sep = cfg["cls_token_id"], cfg["sep_token_id"]
            from mps_detector import MpsDetectorSession
            self.session = MpsDetectorSession(root, cfg, self.meta)
        else:
            self.cls, self.sep = cfg["cls_token_id"], cfg["sep_token_id"]
            graph = compile_graph(root, cfg, self.meta)
            opts = _cpu_options(ort, root)
            self.session = ort.InferenceSession(graph, opts, providers=["CPUExecutionProvider"])
        self.passes = PassQueue()
        self.timings = threading.local()
        buckets = np.arange(15) / 14
        self.phi = np.maximum(0, 1 - 2 * np.abs(buckets[:, None] - np.array([0, 0.5, 1])))
        self.w = np.asarray(self.crf["W"])
        self.bias = np.asarray(self.crf["alpha"]) + self.crf["delta"]

    def count_tokens(self, texts):
        if self.fitted:
            from fitted_detector import count_inputs
            return count_inputs(texts, self.tokenizer, self.meta["window"])
        cleaned = [normalize(t) for t in texts]

        def count(t):
            return len(self.tokenizer.encode(t, add_special_tokens=False).ids) if t else 0

        return {
            "alone": [count(t) for t in cleaned],
            "following": [count(" " + t) if t else 0 for t in cleaned],
            "window": self.meta["window"],
        }

    def score(self, texts):
        start = time.perf_counter()
        self.timings.wait = 0.0
        results = [self._one(text) for text in texts]
        self.timings.run = (time.perf_counter() - start) * 1000 - self.timings.wait
        return results

    def _one(self, text):
        if self.fitted:
            from fitted_detector import score
            return score(text, self._passage, self.lid)
        return self._passage(text)

    def _passage(self, text, fitted=False):
        import numpy as np

        if not fitted and (len(WORDS.findall(text)) < self.meta["min_words"] or not any(c.isalpha() for c in text)):
            return dict(
                bucket=0, probs=[1 / 3] * 3, score=0, tokens=0, truncated=False, insufficient=True
            )
        if not fitted:
            text = normalize(text)
        encoded = self.tokenizer.encode(text, add_special_tokens=False)
        ids, offsets = encoded.ids, np.asarray(encoded.offsets)
        n, width, stride = len(ids), self.meta["window"], self.meta["stride"]
        last = max(0, n - width)
        starts = list(range(0, last + 1, stride))
        if starts[-1] != last:
            starts.append(last)
        features, count = np.zeros((n, 6)), np.zeros(n)
        mix, weight = np.zeros(n), np.zeros(n)
        for start in starts:
            end = min(start + width, n)
            queued = time.perf_counter()
            with self.passes.acquire():
                self.timings.wait += (time.perf_counter() - queued) * 1000
                window_ids = ids[start:end]
                if self.qwen:
                    tokens, seg, mixed = self.session.heads(window_ids)
                else:
                    tokens, seg, mixed = self.session.run(None, {
                        "input_ids": np.asarray([self.cls, *window_ids, self.sep], dtype=np.int64)
                    })
                    tokens = tokens[1:-1]
            if not all(np.isfinite(values).all() for values in (tokens, seg, mixed)):
                raise ValueError("Detector produced invalid logits")
            segment = np.exp(seg[0] - seg.max()) @ self.phi
            features[start:end, :3] += tokens
            features[start:end, 3:] += np.log(np.maximum(1e-6, segment / segment.sum()))
            count[start:end] += 1
            length = end - start
            centre = 1 - np.abs(np.arange(length) - (length - 1) / 2) / ((length + 1) / 2)
            mix[start:end] += centre * (mixed[0, 1] - mixed[0, 0])
            weight[start:end] += centre
        unary = (features / count[:, None]) @ self.w.T + self.bias
        mix /= weight
        back = np.zeros((n, 3), dtype=np.int8)
        scores = unary[0].copy()
        for i in range(1, n):
            cost = min(0, -self.crf["lambda"] + self.crf["gamma"] * (mix[i] + mix[i - 1]) / 2)
            choices = np.broadcast_to(scores[:, None] + cost, (3, 3)).copy()
            np.fill_diagonal(choices, scores)
            best = choices.argmax(axis=0)
            best[scores == choices.max(axis=0)] = np.arange(3)[scores == choices.max(axis=0)]
            back[i] = best
            scores = unary[i] + choices[best, np.arange(3)]
        path = np.empty(n, dtype=np.int8)
        state = int(scores.argmax())
        for i in range(n - 1, -1, -1):
            path[i] = state
            state = back[i, state]
        ends = [m.end() for m in SENTENCE.finditer(text)]
        sentence = np.searchsorted(
            ends, (offsets[:, 0] + np.maximum(offsets[:, 1] - 1, offsets[:, 0])) // 2, side="right"
        )
        cuts = [0, *list(np.flatnonzero(np.diff(sentence)) + 1), n]
        # The tokenizer can label the blank line between two sentences. Keep its
        # votes in the document score and leave it out of the reader's sentence list.
        edges = [0, *ends, len(text)]
        visible_starts = [a for a in cuts[:-1] if text[edges[sentence[a]]:edges[sentence[a] + 1]].strip()]
        for a, b in zip(cuts, cuts[1:]):
            path[a:b] = np.bincount(path[a:b], minlength=3).argmax()
        if self.crf["l_min"] > 1:
            boundaries = [0, *list(np.flatnonzero(np.diff(path)) + 1), n]
            runs = [[path[a], b - a] for a, b in zip(boundaries, boundaries[1:])]
            while len(runs) > 1:
                i = next((j for j, (_, length) in enumerate(runs) if length < self.crf["l_min"]), None)
                if i is None:
                    break
                left = runs[i - 1] if i else None
                right = runs[i + 1] if i + 1 < len(runs) else None
                target = (
                    left if left and (not right or left[0] == right[0] or left[1] >= right[1]) else right
                )
                target[1] += runs.pop(i)[1]
                if left and right and left[0] == right[0]:
                    left[1] += right[1]
                    runs.pop(i)
            path = np.repeat([k for k, _ in runs], [length for _, length in runs])
        owner = np.maximum(0, np.searchsorted(offsets[:, 0], np.arange(len(text)), side="right") - 1)
        all_chars = self.meta.get("document_fraction_basis") == "all_labeled_characters"
        solid = np.fromiter((not c.isspace() for c in text), dtype=bool, count=len(text))
        labels = path[owner if all_chars else owner[solid]]
        counts = np.bincount(labels, minlength=3)
        shares = counts / max(1, len(labels))
        bucket = labeled_character_bucket(counts) if all_chars else int(shares.argmax())
        result = dict(
            **({"documentFractionBasis": "all_labeled_characters"} if all_chars else {}),
            sentenceLabels=[int(path[a]) for a in visible_starts],
            bucket=bucket,
            probs=shares.tolist(),
            score=float(shares[2] + shares[1] / 2),
            tokens=n,
            truncated=False,
        )

        return (result, path[owner]) if fitted else result

    def info(self):
        from engine import CONTRACT_VERSION, APP_VERSION

        return dict(
            ok=True,
            contract=CONTRACT_VERSION,
            app_version=APP_VERSION,
            model=dict(id=self.pin["release"], ver=self.version, calibration="anagram-detector/1"),
            interleaves_passes=True,
            n_buckets=3,
            buckets=LABELS,
            languages=["en"],
            lid=self.lid.name,
            min_words=self.meta["min_words"],
            max_tokens=self.max_length,
            device=self.device,
            dtype="fp32",
        )

    def synchronize(self):
        getattr(self.session, "synchronize", lambda: None)()

    def accelerator_bytes(self):
        return getattr(self.session, "accelerator_bytes", lambda: None)()

    def close(self):
        self.session = None


def controller(root, home, pin, lid_path):
    from engine import LanguageId
    from runtime_controller import Candidate, RuntimeController

    gate = LanguageId(lid_path)

    def discover():
        cpu = Candidate("onnx:cpu:fp32", "CPU · ONNX Runtime", "cpu", "onnx", "fp32")
        candidates = [cpu]
        # Metal through PyTorch: installed on Intel Macs only, where it is the fastest runtime.
        if platform.system() == "Darwin" and platform.machine() == "x86_64":
            from mps_detector import mps_unavailable_reason
            reason = mps_unavailable_reason()
            candidates.append(Candidate("torch:mps:fp32", "GPU · PyTorch Metal", "mps", "torch", "fp32",
                                        available=reason is None, reason=reason))
        return candidates, pin["revision"] + "-crf3-" + "-".join(c.id for c in candidates if c.available)

    return RuntimeController(home / "runtime.json", discover,
                             lambda candidate: Detector(root, pin, gate, device=candidate.device))
