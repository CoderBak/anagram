"""Offline modelkit tests and tiny installer fixtures; no ML dependencies or downloads."""
import contextlib
import hashlib
import importlib.util
import io
from urllib.parse import unquote
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import types
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True

SOURCE = Path(__file__).resolve().parents[1] / "anagramd" / "download_modelkit.py"
sys.path.insert(0, str(SOURCE.parent))
from transfer_fixture import transfer_with
# Tiny fixtures can run without ML dependencies. A stdlib-only run explicitly skips
# the OS-lock regression; the installed application requires real filelock.
try:
    import filelock
    HAS_FILELOCK = True
except ImportError:
    HAS_FILELOCK = False
    sys.modules["filelock"] = types.SimpleNamespace(FileLock=lambda *a, **k: contextlib.nullcontext())


def module(path=SOURCE):
    spec = importlib.util.spec_from_file_location("download_modelkit_test", path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def pin_for(contents):
    return {"schema_version": 1, "repository": "fixture/model", "revision": "a" * 40,
            "files": [{"path": name, "size_bytes": len(value), "sha256": hashlib.sha256(value).hexdigest()}
                      for name, value in contents.items()]}


def write_files(root, contents):
    for name, value in contents.items():
        p = root / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(value)


class ModelkitTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.target = self.root / "model"
        self.contents = {"model.safetensors": b"original", "onnx/model.onnx": b"fp32",
                         "onnx/model_fp16.onnx": b"fp16", "onnx/model_int8.onnx": b"int8",
                         "tokenizer.json": b"tokenizer", "LICENSE": b"CC", "NOTICE": b"authors"}
        self.pin = pin_for(self.contents)
        self.mod = module()
        self.calls = []

    def test_removal_plan_preserves_legacy_state_and_detects_edits_and_replacements(self):
        from safe_files import atomic_state_json
        registration = module(SOURCE.parents[1] / "installer/native_registration.py")
        (self.root / ".anagram-home").touch()
        state = self.root / "component-state.json"
        state.write_bytes(b"previous preferences")
        atomic_state_json(state, {"paused": False})
        state_receipt = self.root / "run/.anagram-component-state.json.receipt.json"
        self.assertEqual(state_receipt.read_bytes(), json.dumps(json.loads(state_receipt.read_bytes()), indent=2).encode())
        self.assertEqual([p.read_bytes() for p in self.root.glob(".preserved-*/component-state.json")], [b"previous preferences"])
        plan = registration.removal_files(self.root)
        self.assertEqual(plan[state.name], hashlib.sha256(state.read_bytes()).hexdigest())
        self.assertIn("run/.anagram-component-state.json.receipt.json", plan)

        replacement = self.root / "replacement"
        replacement.write_bytes(state.read_bytes())
        replacement.replace(state)
        self.assertNotIn(state.name, registration.removal_files(self.root))
        atomic_state_json(state, {"paused": True})
        state.write_bytes(b"my edits")
        self.assertNotIn(state.name, registration.removal_files(self.root))

    def test_removal_plan_recognizes_only_checkpointed_partial_bytes_and_archived_release(self):
        from hub_transfer import CheckpointWriter
        from safe_files import atomic_state_json, retire_state_json
        registration = module(SOURCE.parents[1] / "installer/native_registration.py")
        (self.root / ".anagram-home").touch()
        default = dict(pin_for({"config.json": b"metadata", "nested/weights": b"package"}),
                       repository="cal-data-audit/anagram-detector")
        package = {"app/detector-release.json": json.dumps(default).encode(),
                   "app/detector-migration.json": (SOURCE.parent / "detector-migration.json").read_bytes()}
        write_files(self.root, package)
        files = {path: hashlib.sha256(data).hexdigest() for path, data in package.items()}
        (self.root / "app" / registration.FILES).write_text(json.dumps(registration.file_receipt(self.root, files)))
        selected = dict(pin_for({"nested/weights": b"selected", "model.json": b"metadata"}), revision="b"*40,
                        repository="CoderBak/anagram-detectors")
        pending = self.root / "pending-detector.json"
        for version in (selected, dict(default, revision="c"*40),
                        dict(selected, revision="d"*40, repository="other/repo")):
            atomic_state_json(pending, version)
            retire_state_json(pending)
        part = self.root / "models" / (".incoming-detector-" + selected["revision"]) / "nested" / "weights.part"
        part.parent.mkdir(parents=True)
        entry = selected["files"][0]
        with part.open("w+b") as stream:
            writer = CheckpointWriter(stream, part, entry["sha256"])
            writer.write(b"sel")
            writer.write(b"ec")
        name = part.relative_to(self.root).as_posix()
        plan = registration.removal_files(self.root)
        self.assertEqual(plan[name], hashlib.sha256(b"selec").hexdigest())
        self.assertIn(name + ".resume", plan)
        self.assertEqual(sum(path.startswith("run/.anagram-detector-") for path in plan), 2)
        self.assertIn("models/detector-" + "c"*40 + "/nested/weights", plan)
        self.assertNotIn("models/detector-" + "d"*40 + "/nested/weights", plan)
        self.assertEqual(plan[name.removesuffix(".part")], entry["sha256"])
        # The receipt was published before the last chunk. A stopped write
        # may have left the earlier complete chunk, or an unverified tail.
        part.write_bytes(b"sel")
        self.assertEqual(registration.removal_files(self.root)[name], hashlib.sha256(b"sel").hexdigest())
        part.write_bytes(b"mine")
        plan = registration.removal_files(self.root)
        self.assertNotEqual(plan.get(name), hashlib.sha256(b"mine").hexdigest())
        self.assertNotIn(name + ".resume", plan)

    def test_delete_and_scope_reduction_remove_owned_partials_and_leave_other_files(self):
        from hub_transfer import CheckpointWriter
        from download_modelkit import remove_model_trees
        entry, _ = self.pin["files"][:2]
        staging = self.target.with_name(".incoming-" + self.target.name)
        staging.mkdir()
        part = staging / (entry["path"] + ".part")
        part.touch()
        with part.open("r+b") as stream:
            CheckpointWriter(stream, part, entry["sha256"]).write(b"orig")
        self.mod.prune_staging(staging, {"tokenizer.json"}, self.pin)
        self.assertFalse(part.exists())
        self.assertFalse(part.with_name(part.name + ".resume").exists())

        def interrupted(url, part, size, offset, **kwargs):
            part.write_bytes(b"ori")
            raise self.mod.DownloadPaused()
        with self.assertRaises(self.mod.DownloadPaused):
            self.mod.install_streaming(self.target, self.pin, selected_paths=[entry["path"]], transfer=interrupted)
        unknown = staging / "personal.txt"
        unknown.write_bytes(b"notes")
        remove_model_trees(self.target, self.pin["files"])
        self.assertFalse(part.exists())
        self.assertFalse(part.with_name(part.name + ".resume").exists())
        self.assertFalse((self.root / ("." + self.target.name + ".download.lock")).exists())
        self.assertEqual(unknown.read_bytes(), b"notes")

    def test_changed_checkpoint_is_kept_during_transfer(self):
        from hub_transfer import CheckpointWriter
        entry = self.pin["files"][0]
        part = self.root / (entry["path"] + ".part")
        receipt = part.with_name(part.name + ".resume")
        with part.open("w+b") as stream:
            writer = CheckpointWriter(stream, part, entry["sha256"])
            writer.write(b"ori")
            receipt.write_bytes(b"personal edits")
            with self.assertRaises(ValueError):
                writer.write(b"ginal")
        self.assertEqual(part.read_bytes(), b"ori")
        self.assertEqual(receipt.read_bytes(), b"personal edits")

    def opener(self, request, timeout):
        self.assertFalse(request.has_header("Authorization"))
        prefix = "https://huggingface.co/fixture/model/resolve/" + self.pin["revision"] + "/"
        self.assertTrue(request.full_url.startswith(prefix))
        name = unquote(request.full_url[len(prefix):])
        self.calls.append(name)
        response = io.BytesIO(self.contents[name])
        response.status, response.headers = 200, {}
        return response

    def install(self, **kwargs):
        self.mod.install_streaming(self.target, self.pin, transfer=transfer_with(kwargs.pop("opener", self.opener), self.mod.DownloadPaused), **kwargs)

    def test_all_files_anonymous_and_valid_noop(self):
        self.install()
        self.assertEqual(len(self.calls), len(self.contents))
        self.assertEqual(self.mod.invalid_files(self.target, self.pin), [])
        self.calls.clear()
        before = {p: p.stat().st_mtime_ns for p in self.target.rglob("*")}
        self.install()
        self.assertEqual(self.calls, [])
        self.assertEqual(before, {p: p.stat().st_mtime_ns for p in self.target.rglob("*")})

    def test_valid_existing_and_staged_files_reused(self):
        write_files(self.target, {"model.safetensors": self.contents["model.safetensors"]})
        write_files(self.root / ".incoming-model", {"onnx/model.onnx": self.contents["onnx/model.onnx"]})
        self.install()
        names = set(self.calls)
        self.assertNotIn("model.safetensors", names)
        self.assertNotIn("onnx/model.onnx", names)

    def test_tampered_download_preserves_installed_tree(self):
        write_files(self.target, {"model.safetensors": b"old"})
        def bad(request, timeout):
            response = io.BytesIO(b"corrupt!")
            response.status, response.headers = 200, {}
            return response
        with self.assertRaisesRegex(ValueError, "Checksum or size mismatch"):
            self.install(opener=bad)
        self.assertEqual((self.target / "model.safetensors").read_bytes(), b"old")
        self.assertFalse((self.root / ".incoming-model" / "model.safetensors").exists())

    def test_corrupt_staged_file_is_downloaded_again(self):
        write_files(self.root / ".incoming-model", {"model.safetensors": b"bad"})
        self.install()
        self.assertIn("model.safetensors", self.calls)
        self.assertEqual(self.mod.invalid_files(self.target, self.pin), [])

    def unreachable_hub(self, log, *, error=None):
        """A transfer where huggingface.co refuses connections and hf-mirror.com serves."""
        served = transfer_with(self.opener_any, self.mod.DownloadPaused)
        def transfer(url, part, size, offset, *, cancel, progress):
            log.append((url.split("/")[2], offset))
            if url.startswith("https://huggingface.co/"):
                raise (error or self.mod.HostUnreachable("connect failed"))
            return served(url, part, size, offset, cancel=cancel, progress=progress)
        return transfer

    def opener_any(self, request, timeout):
        prefix = "https://hf-mirror.com/fixture/model/resolve/" + self.pin["revision"] + "/"
        self.assertTrue(request.full_url.startswith(prefix), request.full_url)
        data = self.contents[unquote(request.full_url[len(prefix):])]
        offset = int(request.get_header("Range", "bytes=0-")[6:].split("-")[0])
        response = io.BytesIO(data[offset:])
        response.status, response.headers = (206 if offset else 200), {}
        return response

    def test_unreachable_huggingface_falls_back_to_the_mirror_for_the_session(self):
        log, said = [], []
        self.mod.install_streaming(self.target, self.pin, transfer=self.unreachable_hub(log), on_fallback=said.append)
        self.assertEqual(self.mod.invalid_files(self.target, self.pin), [])
        self.assertEqual(said, ["hf-mirror.com"])  # said once
        hosts = [host for host, _ in log]
        self.assertEqual(hosts[:2], ["huggingface.co", "hf-mirror.com"])
        self.assertTrue(all(host == "hf-mirror.com" for host in hosts[2:]))  # sticky for the rest

    def test_resume_carries_the_partial_and_range_to_the_mirror(self):
        name = "tokenizer.json"
        def interrupt(url, part, size, offset, *, cancel, progress):
            part.write_bytes(self.contents[name][:4])
            raise self.mod.DownloadPaused()
        with self.assertRaises(self.mod.DownloadPaused):
            self.mod.install_streaming(self.target, self.pin, selected_paths=[name], transfer=interrupt)
        log = []
        self.mod.install_streaming(self.target, self.pin, selected_paths=[name], transfer=self.unreachable_hub(log))
        self.assertEqual(log, [("huggingface.co", 4), ("hf-mirror.com", 4)])
        self.assertEqual((self.target / name).read_bytes(), self.contents[name])

    def test_a_missing_file_or_bad_bytes_never_fall_back(self):
        log = []
        with self.assertRaisesRegex(RuntimeError, "404"):
            self.mod.install_streaming(self.target, self.pin, transfer=self.unreachable_hub(log, error=RuntimeError("404 Not Found")))
        self.assertEqual([host for host, _ in log], ["huggingface.co"])
        def corrupt(url, part, size, offset, *, cancel, progress):
            log.append((url, offset))
            part.write_bytes(b"x" * size)
        log.clear()
        with self.assertRaisesRegex(ValueError, "Checksum or size mismatch"):
            self.mod.install_streaming(self.target, self.pin, transfer=corrupt)
        self.assertEqual(len(log), 1)

    def test_the_lid_file_has_a_byte_identical_hub_copy_and_its_mirror(self):
        urls = ["https://dl.fbaipublicfiles.com/x", self.mod.LID_HUB_URL, self.mod.mirror_of(self.mod.LID_HUB_URL)]
        self.assertEqual(urls[2].split("/")[2], "hf-mirror.com")
        entry, seen = {"path": "lid.176.ftz", "size_bytes": 3, "sha256": hashlib.sha256(b"lid").hexdigest()}, []
        def transfer(url, part, size, offset, *, cancel, progress):
            seen.append(url.split("/")[2])
            if not url.startswith("https://hf-mirror.com/"):
                raise self.mod.HostUnreachable("down")
            part.write_bytes(b"lid")
        self.mod.download_asset(urls[0], self.root / "lid.176.ftz", entry, transfer=transfer, fallbacks=urls[1:])
        self.assertEqual(seen, ["dl.fbaipublicfiles.com", "huggingface.co", "hf-mirror.com"])

    def test_unrecorded_or_edited_partial_is_preserved_before_transfer(self):
        name = "tokenizer.json"
        target = self.root / name
        entry = next(e for e in self.pin["files"] if e["path"] == name)
        part = self.root / (name + ".part")
        def interrupt(url, path, size, offset, **kwargs):
            self.assertEqual(offset, 0)
            path.write_bytes(b"tok")
            raise self.mod.DownloadPaused()
        part.write_bytes(b"mine")
        with self.assertRaises(self.mod.DownloadPaused):
            self.mod.download_asset("https://example.test/model", target, entry, transfer=interrupt)
        part.write_bytes(b"edited")
        with self.assertRaises(self.mod.DownloadPaused):
            self.mod.download_asset("https://example.test/model", target, entry, transfer=interrupt)
        self.assertEqual({p.read_bytes() for p in self.root.glob(".preserved-*/tokenizer.json.part")}, {b"mine", b"edited"})

    def test_cli_only_checks_local_files_without_mutation(self):
        write_files(self.target, self.contents)
        manifest = self.root / "pin.json"
        manifest.write_text(json.dumps(self.pin))
        before = {p: p.stat().st_mtime_ns for p in self.root.rglob("*")}
        with patch.object(sys, "argv", [str(SOURCE), "--model-dir", str(self.target), "--manifest", str(manifest), "--profile", "all"]), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(self.mod.main(), 0)
        self.assertEqual(before, {p: p.stat().st_mtime_ns for p in self.root.rglob("*")})

    def test_recovery_after_interrupted_promotion(self):
        write_files(self.root / "model.old", self.contents)
        self.install()
        self.assertEqual(self.calls, [])
        self.assertEqual(self.mod.invalid_files(self.target, self.pin), [])

    def test_hardlinked_partial_and_lock_never_truncate_external_files(self):
        outside = self.root / "outside"
        outside.write_bytes(b"keep")
        incoming = self.root / ".incoming-model"
        incoming.mkdir()
        part = incoming / "model.safetensors.part"
        os.link(outside, part)
        with self.assertRaisesRegex(ValueError, "hardlink"):
            self.install()
        self.assertEqual(outside.read_bytes(), b"keep")
        self.assertEqual(self.calls, [])
        part.unlink()
        lock = self.root / ".model.download.lock"
        lock.unlink(missing_ok=True)
        os.link(outside, lock)
        with self.assertRaisesRegex(ValueError, "hardlink"):
            self.install()
        self.assertEqual(outside.read_bytes(), b"keep")

    def test_partial_linked_during_request_is_rejected_before_write(self):
        part = self.root / ".incoming-model" / "model.safetensors.part"
        second_name = self.root / "second-name"

        def link_reserved_file(request, timeout):
            response = self.opener(request, timeout)
            self.assertEqual(part.read_bytes(), b"")
            os.link(part, second_name)
            return response

        with self.assertRaisesRegex(ValueError, "linked"):
            self.install(opener=link_reserved_file, selected_paths=["model.safetensors"])
        self.assertEqual(second_name.read_bytes(), b"")

    def test_symlink_and_path_traversal_refused(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "keep").write_text("keep")
        self.target.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, "symlink|symbolic link"):
            self.install()
        self.assertEqual((outside / "keep").read_text(), "keep")
        for name in ("../escape", "/escape", "onnx/../escape", "onnx\\escape", ".cache/escape"):
            self.pin["files"][0]["path"] = name
            manifest = self.root / "pin.json"
            manifest.write_text(json.dumps(self.pin))
            with self.assertRaises(ValueError):
                self.mod.load_pin(manifest)

    def test_insufficient_space_does_not_download_or_replace(self):
        write_files(self.target, {"model.safetensors": b"old"})
        with patch.object(self.mod.shutil, "disk_usage", return_value=types.SimpleNamespace(free=0)):
            with self.assertRaisesRegex(ValueError, "free disk space"):
                self.install()
        self.assertEqual(self.calls, [])
        self.assertEqual((self.target / "model.safetensors").read_bytes(), b"old")

    def test_symlinked_model_parent_refused(self):
        outside = self.root / "outside"
        outside.mkdir()
        parent = self.root / "models"
        parent.symlink_to(outside)
        self.target = parent / "model"
        with self.assertRaisesRegex(ValueError, "symlink|symbolic link"):
            self.install()
        self.assertEqual(list(outside.iterdir()), [])

    def test_complete_pin_matches_verified_payload_metadata(self):
        pin = self.mod.load_pin(SOURCE.with_name("modelkit.json"))
        self.assertEqual(pin["revision"], "f7cb4b06e5067ecdb66c566c7982a413f86f569f")
        names = {e["path"] for e in pin["files"]}
        self.assertTrue(set(self.contents) <= names)
        self.assertEqual(sum(e["size_bytes"] for e in pin["files"]), 4073892651)

    def test_subset_download_and_verification_ignore_missing_other_variants(self):
        selected = ["model.safetensors", "tokenizer.json", "LICENSE", "NOTICE"]
        events = []
        self.install(selected_paths=selected, progress=lambda *value: events.append(value))
        self.assertEqual(set(self.calls), set(selected))
        self.assertEqual(self.mod.invalid_files(self.target, self.pin, selected), [])
        self.assertEqual(set(self.mod.invalid_files(self.target, self.pin)), set(self.contents) - set(selected))
        total = sum(len(self.contents[name]) for name in selected)
        self.assertEqual(events[-1], (total, total, None))
        self.assertTrue(all(size == total and 0 <= received <= total for received, size, _ in events))

    def test_adding_one_pack_preserves_valid_installed_variants_by_hardlink(self):
        common = ["tokenizer.json", "LICENSE", "NOTICE"]
        self.install(selected_paths=common + ["model.safetensors"])
        original = self.target / "model.safetensors"
        inode = original.stat().st_ino
        before = {name: (self.target / name).stat().st_mtime_ns for name in common}
        self.calls.clear()
        # The new plan may omit the previously chosen manual model. Keep it anyway.
        self.install(selected_paths=common + ["onnx/model_fp16.onnx"])
        self.assertEqual(self.calls, ["onnx/model_fp16.onnx"])
        self.assertEqual(self.mod.invalid_files(self.target, self.pin, common + ["model.safetensors", "onnx/model_fp16.onnx"]), [])
        self.assertEqual(original.stat().st_ino, inode)
        self.assertEqual(before, {name: (self.target / name).stat().st_mtime_ns for name in common})

    def test_shrunk_scope_never_promotes_unselected_staging_or_parts(self):
        write_files(self.target, {"model.safetensors": self.contents["model.safetensors"],
                                  "onnx/model_int8.onnx": b"corrupt", "untracked": b"old"})
        incoming = self.root / ".incoming-model"
        write_files(incoming, {
            "onnx/model.onnx": self.contents["onnx/model.onnx"],
            "onnx/model_fp16.onnx.part": self.contents["onnx/model_fp16.onnx"],
            "tokenizer.json": self.contents["tokenizer.json"], "tokenizer.json.part": b"stale",
            ".cache/old": b"metadata", "untracked": b"stale",
        })
        with self.assertRaisesRegex(ValueError, "unrelated file"):
            self.install(selected_paths=["tokenizer.json", "NOTICE"])
        self.assertEqual((self.target / "untracked").read_bytes(), b"old")
        (self.target / "untracked").rename(self.root / "my-file")
        self.install(selected_paths=["tokenizer.json", "NOTICE"])
        self.assertEqual(self.calls, ["NOTICE"])
        self.assertEqual({p.relative_to(self.target).as_posix() for p in self.target.rglob("*") if p.is_file()},
                         {"model.safetensors", "tokenizer.json", "NOTICE"})

    def test_resume_keeps_selected_range_bytes_but_discards_removed_pack(self):
        name = "onnx/model.onnx"
        self.contents[name] = b"x" * (128 * 1024 + 1)
        self.pin = pin_for(self.contents)
        cancel = threading.Event()
        def progress(received, _total, current):
            if current == name and received >= 64 * 1024:
                cancel.set()
        with self.assertRaises(self.mod.DownloadPaused):
            self.install(selected_paths=[name, "onnx/model_fp16.onnx"], cancel=cancel, progress=progress)
        incoming = self.root / ".incoming-model"
        part = incoming / (name + ".part")
        offset = part.stat().st_size
        self.assertEqual(offset, 64 * 1024)
        write_files(incoming, {"onnx/model_fp16.onnx": self.contents["onnx/model_fp16.onnx"]})
        requests = []
        def ranged(request, timeout):
            requests.append(request.get_header("Range"))
            if request.full_url.endswith(name):
                self.assertEqual(request.get_header("Range"), f"bytes={offset}-")
                self.assertFalse(request.has_header("Authorization"))
                response = io.BytesIO(self.contents[name][offset:])
                response.status = 206
                response.headers = {"Content-Range": f"bytes {offset}-{len(self.contents[name])-1}/{len(self.contents[name])}"}
                return response
            return self.opener(request, timeout)
        cancel.clear()
        self.install(selected_paths=[name, "tokenizer.json"], cancel=cancel, opener=ranged)
        self.assertIn(f"bytes={offset}-", requests)
        self.assertEqual(self.mod.invalid_files(self.target, self.pin, [name, "tokenizer.json"]), [])
        self.assertFalse((self.target / "onnx/model_fp16.onnx").exists())
        self.assertFalse(any(self.target.rglob("*.part")))

    def test_selected_corruption_keeps_preexisting_valid_manual_variant(self):
        old = {"model.safetensors": self.contents["model.safetensors"], "NOTICE": self.contents["NOTICE"]}
        write_files(self.target, old)
        def corrupt(_request, _timeout=None, **_kwargs):
            response = io.BytesIO(b"evil")
            response.status, response.headers = 200, {}
            return response
        with self.assertRaisesRegex(ValueError, "Checksum or size mismatch"):
            self.install(selected_paths=["onnx/model_fp16.onnx"], opener=corrupt)
        self.assertEqual({p.relative_to(self.target).as_posix(): p.read_bytes() for p in self.target.rglob("*") if p.is_file()}, old)

    def test_selected_promotion_failure_restores_entire_previous_install(self):
        old = {"model.safetensors": self.contents["model.safetensors"], "NOTICE": self.contents["NOTICE"]}
        write_files(self.target, old)
        incoming = self.root / ".incoming-model"
        rename = Path.rename
        def fail_promotion(path, destination):
            if path == incoming:
                raise OSError("simulated promotion failure")
            return rename(path, destination)
        with patch.object(Path, "rename", fail_promotion):
            with self.assertRaisesRegex(OSError, "promotion failure"):
                self.install(selected_paths=["onnx/model_fp16.onnx"])
        self.assertEqual({p.relative_to(self.target).as_posix(): p.read_bytes() for p in self.target.rglob("*") if p.is_file()}, old)
        self.calls.clear()
        self.install(selected_paths=["onnx/model_fp16.onnx"])
        self.assertEqual(self.calls, [])  # reuse the already verified selected download
        self.assertEqual((self.target / "model.safetensors").read_bytes(), old["model.safetensors"])

    def test_invalid_selected_paths_are_rejected_before_mutation(self):
        bad_scopes = ([], "model.safetensors", ["missing"], ["../escape"], ["/escape"],
                      ["onnx\\model.onnx"], [".cache/file"], ["model.safetensors"] * 2, [None])
        for selected in bad_scopes:
            with self.subTest(selected=selected):
                with self.assertRaises(ValueError):
                    self.install(selected_paths=selected)
                with self.assertRaises(ValueError):
                    self.mod.invalid_files(self.target, self.pin, selected)
                self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual(self.calls, [])

    def test_invalid_pin_rejected_even_when_unsafe_entry_is_unselected(self):
        self.pin["files"][0]["path"] = "../escape"
        with self.assertRaisesRegex(ValueError, "Invalid pinned"):
            self.install(selected_paths=["tokenizer.json"])
        self.assertEqual(list(self.root.iterdir()), [])
        self.pin = pin_for(self.contents)
        self.pin["schema_version"] = True
        with self.assertRaisesRegex(ValueError, "Invalid pinned"):
            self.install(selected_paths=["tokenizer.json"])
        self.assertEqual(list(self.root.iterdir()), [])

    def test_complete_corrupt_partial_does_not_underestimate_disk_requirement(self):
        incoming = self.root / ".incoming-model"
        write_files(incoming, {"onnx/model_fp16.onnx.part": b"evil"})
        with patch.object(self.mod.shutil, "disk_usage", return_value=types.SimpleNamespace(free=64 * 1024 * 1024)):
            with self.assertRaisesRegex(ValueError, "free disk space"):
                self.install(selected_paths=["onnx/model_fp16.onnx"])
        self.assertEqual(self.calls, [])
        self.assertFalse(self.target.exists())

    @unittest.skipUnless(HAS_FILELOCK, "real filelock is required to exercise concurrent ownership")
    def test_busy_lock_prevents_scope_cleanup_and_recovery(self):
        incoming, backup = self.root / ".incoming-model", self.root / "model.old"
        write_files(incoming, {"onnx/model.onnx.part": b"paused"})
        write_files(backup, {"model.safetensors": b"old"})
        with filelock.FileLock(str(self.root / ".model.download.lock"), timeout=0):
            with self.assertRaises(filelock.Timeout):
                self.install(selected_paths=["tokenizer.json"])
        self.assertEqual((incoming / "onnx/model.onnx.part").read_bytes(), b"paused")
        self.assertEqual((backup / "model.safetensors").read_bytes(), b"old")
        self.assertFalse(self.target.exists())
        self.assertEqual(self.calls, [])

    def test_cli_profiles_verify_only_planned_files_without_mutation(self):
        selected = ["model.safetensors", "tokenizer.json"]
        write_files(self.target, {name: self.contents[name] for name in selected})
        manifest = self.root / "pin.json"
        manifest.write_text(json.dumps(self.pin))
        hardware = object()
        calls = []
        def plan(pin, discovered, profile="recommended"):
            self.assertEqual(pin, self.pin)
            self.assertIs(discovered, hardware)
            calls.append(profile)
            return {"selected_paths": selected}
        planner = types.SimpleNamespace(discover_hardware=lambda: hardware, build_plan=plan)
        before = {p: p.stat().st_mtime_ns for p in self.root.rglob("*")}
        with patch.dict(sys.modules, {"model_plan": planner}):
            for options, expected in (([], "recommended"), (["--profile", "expanded"], "expanded")):
                with patch.object(sys, "argv", [str(SOURCE), "--model-dir", str(self.target), "--manifest", str(manifest), *options]), contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(self.mod.main(), 0)
                self.assertEqual(calls[-1], expected)
            for options in (["--all"], ["--profile", "all"]):
                with patch.object(sys, "argv", [str(SOURCE), "--model-dir", str(self.target), "--manifest", str(manifest), *options]), contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(self.mod.main(), 1)  # other variants are absent
            self.assertEqual(calls, ["recommended", "expanded"])
        self.assertEqual(before, {p: p.stat().st_mtime_ns for p in self.root.rglob("*")})

    def test_installed_profile_respects_saved_expanded_choice(self):
        self.target = self.root / "home/models/model"
        home = self.target.parent.parent
        home.mkdir()
        state = {"schema_version": 1, "initialized": True, "download_pending": False,
                 "download_paused": False, "download_failed": False, "engine_stopped": False,
                 "models_deleted": False, "idle_unload_s": 300, "model_profile": "expanded"}
        (home / "component-state.json").write_text(json.dumps(state))
        self.assertEqual(self.mod.installed_profile(self.target), "expanded")
        selected = ["onnx/model_int8.onnx", "NOTICE"]
        write_files(self.target, {name: self.contents[name] for name in selected})
        manifest = self.root / "pin.json"
        manifest.write_text(json.dumps(self.pin))
        seen = []
        def plan(_pin, _hardware, profile):
            seen.append(profile)
            return {"selected_paths": selected}
        planner = types.SimpleNamespace(discover_hardware=lambda: {}, build_plan=plan)
        with patch.dict(sys.modules, {"model_plan": planner}), patch.object(sys, "argv", [
            str(SOURCE), "--model-dir", str(self.target), "--manifest", str(manifest),
        ]), contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(self.mod.main(), 0)
        self.assertEqual(seen, ["expanded"])
        self.assertIn("installed: expanded", output.getvalue())

    def test_installed_profile_rejects_legacy_corrupt_and_linked_preferences(self):
        self.target = self.root / "home/models/model"
        home = self.target.parent.parent
        home.mkdir()
        path = home / "component-state.json"
        self.assertEqual(self.mod.installed_profile(self.target), "recommended")
        legacy = {"schema_version": 1, "initialized": True, "download_pending": False, "download_paused": False,
                  "download_failed": False, "engine_stopped": False, "models_deleted": False, "idle_unload_s": 300}
        path.write_text(json.dumps(legacy))  # preferences that predate the profile field
        self.assertEqual(self.mod.installed_profile(self.target), "recommended")
        path.write_text('{"schema_version":1}')
        with self.assertRaises(ValueError):
            self.mod.installed_profile(self.target)
        for data in ('{', '[]', '{"model_profile":"all"}',
                     '{"model_profile":"recommended","model_profile":"expanded"}',
                     '{"model_profile":"recommended","extra":NaN}', " " * 65537):
            path.write_text(data)
            with self.subTest(data=data[:80]), self.assertRaises(ValueError):
                self.mod.installed_profile(self.target)
        path.unlink()
        outside = self.root / "outside-state.json"
        outside.write_text('{"model_profile":"expanded"}')
        path.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, "symbolic link"):
            self.mod.installed_profile(self.target)



if __name__ == "__main__":
    unittest.main()
