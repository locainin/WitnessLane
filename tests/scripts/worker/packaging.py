# Verifies worker guest image packaging, candidate identities, archive safety, and platform bindings.
# Checks: process-owner inclusion, UUID validation, symlink rejection, and ELF build-id binding.
# Why: ensures staged KVM worker images contain audited runtime components and fail closed on tampering.

import gzip
import hashlib
import io
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from tools.worker import archive as worker_archive
from tools.worker import candidate, common, guest


class Archive:
    def __init__(self):
        self.included, self.scanned, self.entries = [], [], []

    def include(self, source, target=None):
        self.included.append((source, target))

    def dependencies(self, source, library_path=None):
        self.scanned.append(source)

    def entry(self, name, mode, data=b"", **kwargs):
        self.entries.append((name, mode, data))


class WorkerPackagingTests(unittest.TestCase):
    def test_process_owner_sources_and_packaging(self):
        with tempfile.TemporaryDirectory() as directory:
            metadata = Path(directory) / "metafile.json"
            metadata.write_text(json.dumps({"inputs": {}}))
            hashes = candidate.source_hashes(metadata)
            binary = candidate.build_process_owner(Path(directory))
            self.assertTrue(binary.is_file())
            self.assertNotEqual(subprocess.run([binary], check=False).returncode, 0)
        for name in ("process-owner.c", "process-owner-launch.c", "process-owner.h"):
            self.assertIn("native/worker/" + name, hashes)
        arc = Archive()
        guest.package_assets(arc, Path("guest.js"), Path("observer.so"), process_owner=Path("owner"))
        self.assertIn((Path("owner"), "app/wl-process-owner"), arc.included)
        with tempfile.TemporaryDirectory() as directory, self.assertRaisesRegex(RuntimeError, "process owner"):
            guest.package_guest(Path(directory) / "img", Path("b"), Path("o"), Path("g"), None, [], [], linker_audit=Path("a"))

    def test_job_ids_and_candidate_identity(self):
        self.assertTrue(common.valid_job_id("1b1e1360-329a-4ab5-a15b-d8231486d00a"))
        for bad in ("../escape", "", "1b1e1360-329a-1ab5-a15b-d8231486d00a", "1B1E1360-329A-4AB5-A15B-D8231486D00A"):
            self.assertFalse(common.valid_job_id(bad), bad)
        with tempfile.TemporaryDirectory() as directory:
            cand = Path(directory) / "candidate"
            cand.mkdir()
            (cand / "kernel").write_bytes(b"kernel")
            (cand / "guest.cpio.gz").write_bytes(b"image")
            digest = lambda v: hashlib.sha256(v).hexdigest()
            raw = (json.dumps({"format": 2, "kernelSha256": digest(b"kernel"), "imageSha256": digest(b"image")}) + "\n").encode()
            (cand / "manifest.json").write_bytes(raw)
            self.assertEqual(common.candidate_id(cand), digest(raw))
            (cand / "guest.cpio.gz").write_bytes(b"changed")
            with self.assertRaises(RuntimeError):
                common.candidate_id(cand)

    def test_archive_rejects_untrusted_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            allowed, outside = base / "allowed", base / "outside"
            allowed.mkdir()
            outside.write_text("private")
            (allowed / "escape").symlink_to(outside)
            with gzip.open(base / "guest.gz", "wb") as stream:
                packed = worker_archive.Archive(stream, [allowed])
                try:
                    with self.assertRaises(RuntimeError):
                        packed.include(allowed / "escape")
                finally:
                    packed.finish()

    def test_binds_packed_platform_identities(self):
        libc = Path("/usr/lib/libc.so.6").read_bytes()
        loader = Path("/usr/lib/ld-linux-x86-64.so.2").read_bytes()
        provider = (ROOT / "tools/capture/llvm-observer/process-provider-effects.json").read_bytes()
        build_id = lambda p: re.search(r"Build ID: ([0-9a-f]+)", subprocess.run(["/usr/bin/readelf", "-n", p], check=True, text=True, capture_output=True).stdout).group(1)
        loader_paths = ("usr/lib/ld-linux-x86-64.so.2", "usr/lib64/ld-linux-x86-64.so.2", "lib64/ld-linux-x86-64.so.2")
        names = {"usr/lib/libc.so.6": 64 * 1024 * 1024, **{p: 64 * 1024 * 1024 for p in loader_paths},
                 "app/tools/capture/llvm-observer/process-provider-effects.json": 1024 * 1024}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first, summary, interp = root / "libc", root / "summary", root / "interp"
            first.write_bytes(libc)
            summary.write_bytes(provider)
            interp.write_bytes(loader)
            packed = worker_archive.Archive(io.BytesIO(), [root], names)
            packed.include(first, "usr/lib/libc.so.6")
            for path in loader_paths:
                packed.include(interp, path)
            packed.include(summary, "app/tools/capture/llvm-observer/process-provider-effects.json")
            self.assertEqual(guest.platform_identity(packed.captured), {
                "libcSha256": hashlib.sha256(libc).hexdigest(), "libcBuildId": build_id("/usr/lib/libc.so.6"),
                "loaderSha256": hashlib.sha256(loader).hexdigest(), "loaderBuildId": build_id("/usr/lib/ld-linux-x86-64.so.2"),
                "processEffectsSha256": hashlib.sha256(provider).hexdigest(),
            })
            with self.assertRaises(RuntimeError):
                guest.platform_identity({**packed.captured, "usr/lib/libc.so.6": b"not an ELF"})


if __name__ == "__main__":
    unittest.main()
