# Verifies worker observe and TSan profile selection, toolchain checks, and stdlib/linker closure.
# Checks: profile gating, Rust stdlib closure, approved compiler commits, and linker-audit packaging.
# Why: ensures worker staging fails closed on mismatched compilers or incomplete toolchains.

import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from tools.worker import archive as worker_archive
from tools.worker import candidate, guest, toolchain


class FakeArchive:
    def __init__(self):
        self.included, self.scanned, self.links = [], [], []

    def include(self, source, target=None):
        self.included.append((source, target))

    def dependencies(self, source, library_path=None):
        self.scanned.append(source)

    def parents(self, target):
        pass

    def entry(self, name, mode, data=b""):
        self.links.append((name, data))


class WorkerProfileTests(unittest.TestCase):
    def test_provision_cli_help(self):
        result = subprocess.run([sys.executable, "tools/worker/provision.py", "--help"], cwd=ROOT, text=True, capture_output=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Stage an isolated worker", result.stdout)

    def test_selects_available_profiles_and_excludes_sanitizers(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            root, runtime, symbolizer = base / "sysroot", base / "tsan.a", base / "llvm-symbolizer"
            root.mkdir()
            self.assertEqual(toolchain.worker_profiles(root, runtime, symbolizer, "auto"), ["observe"])
            with self.assertRaises(RuntimeError):
                toolchain.worker_profiles(root, runtime, symbolizer, "observe-tsan")
            (root / "lib/rustlib/src/rust/library").mkdir(parents=True)
            (root / "lib/rustlib/src/rust/library/Cargo.lock").touch()
            runtime.touch()
            runtime.with_suffix(".a.syms").touch()
            (root / "bin").mkdir()
            (root / "bin/cargo").touch()
            (root / "bin/cargo").chmod(0o755)
            symbolizer.touch()
            symbolizer.chmod(0o755)
            self.assertEqual(toolchain.worker_profiles(root, runtime, symbolizer, "observe-tsan"), ["observe", "observe-tsan"])

            lib = root / "lib/rustlib/x86_64-unknown-linux-gnu/lib"
            lib.mkdir(parents=True)
            for name in ("libstd-a.rlib", "libstd-a.so", "librustc-nightly_rt.tsan.a"):
                (lib / name).touch()
            prefix = "file:lib/rustlib/x86_64-unknown-linux-gnu/lib/"
            (lib.parent.parent / "manifest-rust-std-x86_64-unknown-linux-gnu").write_text(
                "\n".join(prefix + n for n in ("libstd-a.rlib", "libstd-a.so", "librustc-nightly_rt.tsan.a"))
            )
            self.assertEqual([p.name for p in toolchain.ordinary_runtime_files(lib)], ["libstd-a.rlib", "libstd-a.so"])

    def test_requires_approved_clang_rust_and_bun_versions(self):
        with tempfile.TemporaryDirectory() as directory:
            sysroot = Path(directory)
            state = {"rust": "ad3d0bc141a02cf446e384136d250a1f6950fed5", "clang": "23.1.5"}

            def fake_cmd(*args):
                if args[0] == "/usr/bin/rustup":
                    return str(sysroot)
                if args[0] == str(sysroot / "bin/rustc"):
                    return "commit-hash: " + state["rust"]
                if args[0] == "/usr/bin/clang":
                    return "clang version " + state["clang"] + "\nTarget: x86_64"
                raise AssertionError(args)

            with patch.object(toolchain, "command", side_effect=fake_cmd):
                self.assertEqual(toolchain.observer_toolchain(), sysroot)
                state["clang"] = "23.1.4"
                with self.assertRaises(RuntimeError):
                    toolchain.observer_toolchain()
                state["clang"] = "23.1.5"
                state["rust"] = "ad3d0bc141a02cf446e384136d250a1f6950fed6"
                with self.assertRaises(RuntimeError):
                    toolchain.observer_toolchain()

        self.assertTrue(toolchain.compatible_bun_version("1.4.5"))
        self.assertFalse(toolchain.compatible_bun_version("1.4.3"))
        self.assertFalse(toolchain.compatible_bun_version("1.5.0"))

    def test_validates_std_library_closure_and_linker_audit(self):
        names = (
            "addr2line adler2 alloc cfg_if compiler_builtins core gimli hashbrown libc memchr "
            "miniz_oxide object panic_abort panic_unwind proc_macro rustc_demangle "
            "rustc_literal_escaper rustc_std_workspace_alloc rustc_std_workspace_core std std_detect unwind"
        ).split()
        with tempfile.TemporaryDirectory() as directory:
            build = Path(directory)
            for name in names:
                out = build / name / "abc/out"
                out.mkdir(parents=True)
                (out / f"lib{name}-1234.rlib").write_bytes(b"rlib")
            self.assertEqual(len(toolchain.std_libraries(build)), len(names))
            (build / "core/abc/out/libcore-1234.rlib").unlink()
            with self.assertRaises(RuntimeError):
                toolchain.std_libraries(build)

        arc = FakeArchive()
        guest.package_assets(arc, Path("guest.js"), Path("observer.so"), linker_audit=Path("/fixture/wl-linker-audit"))
        self.assertIn((Path("/fixture/wl-linker-audit"), "app/wl-linker-audit"), arc.included)
        with patch.object(worker_archive, "command", return_value="libmissing.so => not found"), self.assertRaises(RuntimeError):
            worker_archive.Archive(io.BytesIO(), []).dependencies("/fixture/tool")

    def test_checks_observer_abi_version(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(candidate, "command", return_value="22.0.0"):
            with self.assertRaisesRegex(RuntimeError, "LLVM 23.1.5"):
                candidate.build_observer(Path(directory))


if __name__ == "__main__":
    unittest.main()
