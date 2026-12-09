# Shared worker paths, source lists, and identities

import hashlib
import json
import re
import stat
import subprocess
from pathlib import Path

ROOT = Path(__file__).absolute().parents[2].resolve()
RECIPE = ROOT / "tools/worker/provision.py"
CACHE = ROOT / ".local-runs" / "worker"
ASSETS = (
    "scripts/build.sh", "native/recorder/witness.c", "native/recorder/witness.h", "native/recorder/libc-build-id.h",
    "native/recorder/witness-events.c", "native/recorder/witness-events-internal.h",
    "native/recorder/transport.c", "native/recorder/transport.h", "native/rust-runtime/witness.rs",
    "native/launcher/global_alloc.rs",
    "native/generic/witness-generic.h",
    "native/generic/locks.h", "native/generic/locks.c", "native/generic/locks.rs", "native/generic/check.rs",
    "native/generic/lock-threads.c", "native/generic/lock-barriers.c", "native/generic/locks-internal.h",
    "tools/capture/llvm-observer/pass.cpp", "tools/capture/llvm-observer/native-bridge.c",
    "tools/capture/llvm-observer/threads/rust-mutex.h",
    "tools/capture/llvm-observer/heap/model.h",
    "tools/capture/llvm-observer/threads/sync.h",
    "tools/capture/llvm-observer/process/provider.h",
    "tools/capture/llvm-observer/process/targets.h",
    "tools/capture/llvm-observer/threads/profile.h",
    "tools/capture/llvm-observer/heap/pointer-proof.h",
    "tools/capture/llvm-observer/threads/handoffs.h",
    "tools/capture/llvm-observer/threads/mixed-custody.h",
    "tools/capture/llvm-observer/process/recorder.h",
    "tools/capture/llvm-observer/heap/transfers.h",
    "tools/capture/llvm-observer/heap/analysis.h",
    "tools/capture/llvm-observer/process/mixed.h",
    "tools/capture/llvm-observer/pass/context.h",
    "tools/capture/llvm-observer/pass/process-boundaries.h",
    "tools/capture/llvm-observer/pass/heap-instrument.h",
    "tools/capture/llvm-observer/pass/instruction-instrument.h",
    "tools/capture/llvm-observer/bridge/shadow.h",
    "tools/capture/llvm-observer/bridge/quarantine.h",
    "tools/capture/llvm-observer/bridge/heap-hooks.h",
    "tools/capture/llvm-observer/bridge/wrap-alloc.h",
    "tools/capture/llvm-observer/bridge/memory-events.h",
    "tools/capture/llvm-observer/rust/mutex-sites.rs",
    "tools/capture/llvm-observer/rust/mutex-sites/calls.rs",
    "tools/capture/llvm-observer/rust/mutex-sites/operations.rs",
    "tools/capture/llvm-observer/rust/mutex-sites/custody.rs",
    "tools/capture/llvm-observer/rust/mutex-sites/inventory.rs",
    "tools/capture/llvm-observer/rust/pthread-custody.rs", "tools/capture/llvm-observer/rust/pthread-qsort.rs",
    "tools/capture/llvm-observer/rust/pthread-uses.rs",
    "tools/capture/llvm-observer/rust/pthread-uses/type_content.rs",
    "tools/capture/llvm-observer/rust/pthread-uses/calls.rs",
    "tools/capture/llvm-observer/rust/pthread-custody/hir.rs",
    "tools/capture/llvm-observer/rust/pthread-custody/operations.rs",
    "tools/capture/llvm-observer/rust/pthread-custody/storage.rs",
    "tools/capture/llvm-observer/rust/pthread-custody/checks.rs",
    "tools/capture/llvm-observer/rust/pthread-custody/lifecycle.rs",
    "tools/capture/llvm-observer/process-provider-effects.json",
)
PARSER_ASSETS = {
    "vendor/tree-sitter/tree-sitter-c.wasm": "vendor/tree-sitter/tree-sitter-c.wasm",
    "vendor/tree-sitter/tree-sitter-rust.wasm": "vendor/tree-sitter/tree-sitter-rust.wasm",
    "node_modules/web-tree-sitter/web-tree-sitter.wasm": "app/web-tree-sitter.wasm",
}
PROCESS_OWNER_SOURCES = (
    "native/worker/process-owner.c", "native/worker/process-owner-launch.c", "native/worker/process-owner.h",
)
TSAN_TARGET = "x86_64-unknown-linux-gnu"
LINKER_AUDIT_SOURCES = (
    "Cargo.toml", "Cargo.lock", "build.rs", "src/lib.rs", "src/private.rs", "src/bin/wl-linker-audit.rs",
    "native/loader-audit/observer.c",
    "src/linker_audit/mod.rs", "src/linker_audit/archive.rs", "src/linker_audit/inputs.rs", "src/linker_audit/elf.rs",
    "tsconfig.build.json",
)
TSAN_NIGHTLY = "nightly-2026-08-01"
TSAN_COMMIT = "ad3d0bc141a02cf446e384136d250a1f6950fed5"
TSAN_CRATES = {
    "addr2line", "adler2", "alloc", "cfg_if", "compiler_builtins", "core", "gimli", "hashbrown", "libc", "memchr",
    "miniz_oxide", "object", "panic_abort", "panic_unwind", "proc_macro", "rustc_demangle", "rustc_literal_escaper",
    "rustc_std_workspace_alloc", "rustc_std_workspace_core", "std", "std_detect", "unwind",
}


def command(*args):
    return subprocess.run(args, cwd=ROOT, check=True, text=True, capture_output=True).stdout.strip()


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


def valid_job_id(value):
    return bool(re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", value))


def candidate_id(candidate):
    # Only the expected regular files can form a candidate identity
    if candidate.is_symlink() or not candidate.is_dir():
        raise RuntimeError("The staged worker directory is invalid")
    limits = {"manifest.json": 256 * 1024, "kernel": 64 * 1024 * 1024, "guest.cpio.gz": 1024 * 1024 * 1024}
    if {path.name for path in candidate.iterdir()} != set(limits):
        raise RuntimeError("The staged worker has an unexpected file layout")
    for name, limit in limits.items():
        path = candidate / name
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= limit:
            raise RuntimeError("The staged worker contains an invalid file")
    manifest_path = candidate / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text())
    except (ValueError, OSError) as error:
        raise RuntimeError("The staged worker manifest is invalid") from error
    if not isinstance(manifest, dict) or manifest.get("format") != 2:
        raise RuntimeError("The staged worker manifest is incompatible")
    if digest(candidate / "kernel") != manifest.get("kernelSha256") or digest(candidate / "guest.cpio.gz") != manifest.get("imageSha256"):
        raise RuntimeError("The staged worker files do not match their manifest")
    return digest(manifest_path)

