# Verifies Cargo packaging includes required sources/assets and matches locked build inputs.
# Checks: allowlist completeness, forbidden scratch exclusions, and vendored dependency parity.
# Why: prevents broken release crates or drifted vendored dependencies.

"""Check that Cargo packages only reviewed project inputs."""

import json
import os
import subprocess
import tempfile
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def run(command, directory):
    environment = os.environ.copy()
    environment["CARGO_TERM_COLOR"] = "never"
    result = subprocess.run(command, cwd=directory, env=environment, check=False, capture_output=True, text=True)
    if result.returncode:
        raise AssertionError(f"{command!r} failed:\n{result.stderr}")
    return result


def write(path, text="fixture"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


class CargoPackageTests(unittest.TestCase):
    def package_include(self):
        manifest = tomllib.loads((ROOT / "Cargo.toml").read_text())
        include = manifest["package"].get("include")
        self.assertIsInstance(include, list)
        self.assertTrue(all(isinstance(pattern, str) for pattern in include))
        return include

    def test_worker_audit_profile_and_private_exclusions(self):
        manifest_data = tomllib.loads((ROOT / "Cargo.toml").read_text())
        self.assertEqual(manifest_data["profile"]["worker-audit"], {"inherits": "release", "codegen-units": 1})
        include = self.package_include()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            write(root / "Cargo.toml", f'[package]\nname = "pkg-fixture"\nversion = "0.1.0"\nedition = "2024"\ninclude = {json.dumps(include)}\n')
            write(root / "src/lib.rs", "pub fn marker() {}\n")
            run(["git", "init", "--quiet"], root)
            run(["git", "add", "Cargo.toml", "src/lib.rs"], root)
            run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "fixture"], root)
            allowed = {
                ".bun-version", ".gitignore", "examples/README.md", "native/recorder/witness.c",
                "scripts/build-web.ts", "src/core/runtime.ts", "tests/runners/release-check.ts",
                "tools/capture/llvm-observer/pass.cpp", "tools/worker/provision.py", "vendor/tree-sitter/tree-sitter-rust.wasm",
            }
            forbidden = {
                "Leaderboard/result.json", "private-source/secret.txt", "src/.private/record.json",
                "src/__pycache__/cache.pyc", "src/cache/target/object.o", "src/config/.env", "src/file.pyc",
                "src/node_modules/package/index.js",
            }
            for path in allowed | forbidden:
                write(root / path)
            selected = set(run(["cargo", "package", "--list", "--offline", "--allow-dirty"], root).stdout.splitlines())
            self.assertTrue(allowed <= selected, allowed - selected)
            self.assertFalse(forbidden & selected, forbidden & selected)

    def test_runtime_inputs_retained(self):
        self.package_include()
        selected = set(run(["cargo", "package", "--list", "--locked", "--offline", "--allow-dirty"], ROOT).stdout.splitlines())
        required = {
            "build.rs", "tools/build-styles.ts", "src/bin/wl-linker-audit.rs", "src/linker_audit/mod.rs",
            "tsconfig.build.json", "tsconfig.base.json", "tsconfig.server.json", "tsconfig.web.json", "tsconfig.web-worker.json",
            "src/types/web-tree-sitter-0.27.2.d.ts", "vendor/build-inputs/zod/index.js", "vendor/build-inputs/zod/LICENSE",
            "vendor/build-inputs/web-tree-sitter/web-tree-sitter.js", "vendor/build-inputs/web-tree-sitter/web-tree-sitter.wasm",
            "scripts/build-web.ts", "tests/runners/release-check.ts", "tools/worker/provision.py",
            "src/compile/assets.tsv", "src/compile/assets.rs", "src/compile/embedded_assets.rs",
            "native/capture-abi.cfg", "native/recorder/witness.c", "native/recorder/witness.h",
            "native/rust-runtime/witness.rs", "native/generic/locks.c", "native/loader-audit/observer.c",
            "native/worker/process-owner.c", "examples/README.md", "tools/capture/llvm-observer/pass.cpp",
            "tools/standalone/main.ts", "vendor/tree-sitter/tree-sitter-c.wasm", "vendor/tree-sitter/tree-sitter-rust.wasm",
        }
        for directory, pattern in (("src/core", "*.ts"), ("src/web/styles", "*.css"), ("native/recorder", "*.*"),
                                   ("native/generic", "*.*"), ("tools/capture/llvm-observer", "*.h")):
            found = {p.relative_to(ROOT).as_posix() for p in (ROOT / directory).rglob(pattern)}
            self.assertGreater(len(found), 0, directory)
            required.update(found)
        self.assertTrue(required <= selected, required - selected)
        self.assertFalse(any(p.startswith("Leaderboard/") or p.endswith(".zip") for p in selected))
        self.assertFalse(any(part in {"target", "node_modules", "__pycache__"} for p in selected for part in Path(p).parts))

    def test_build_inputs_match_locked_dependencies(self):
        inputs = ROOT / "vendor/build-inputs"
        dependencies = json.loads((ROOT / "package.json").read_text())["dependencies"]
        for package in ("zod", "web-tree-sitter"):
            installed = json.loads((ROOT / "node_modules" / package / "package.json").read_text())
            self.assertEqual(installed["version"], dependencies[package])
        with tempfile.TemporaryDirectory() as directory:
            output, metadata = Path(directory) / "zod.mjs", Path(directory) / "metafile.json"
            run(["bun", "--no-install", "build", "node_modules/zod/index.js", "--target=bun", "--format=esm",
                 f"--metafile={metadata}", f"--outfile={output}"], ROOT)
            zod = {str(Path(name).relative_to("node_modules")) for name in json.loads(metadata.read_text())["inputs"]}
        expected = zod | {
            "zod/package.json", "zod/LICENSE", "web-tree-sitter/package.json", "web-tree-sitter/LICENSE",
            "web-tree-sitter/web-tree-sitter.js", "web-tree-sitter/web-tree-sitter.wasm",
        }
        actual = {str(p.relative_to(inputs)) for folder in ("zod", "web-tree-sitter") for p in (inputs / folder).rglob("*") if p.is_file()}
        self.assertEqual(actual, expected)
        for name in expected:
            self.assertEqual((inputs / name).read_bytes(), (ROOT / "node_modules" / name).read_bytes(), name)


if __name__ == "__main__":
    unittest.main()
