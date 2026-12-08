# Select and prepare the worker compiler toolchains

import os
import re
import subprocess
from pathlib import Path

from .common import TSAN_COMMIT, TSAN_CRATES, TSAN_NIGHTLY, TSAN_TARGET, command


def build_environment(staging, sysroot):
    return {
        "PATH": "/usr/bin:/bin", "HOME": str(Path.home()),
        "CARGO_HOME": os.environ.get("CARGO_HOME", str(Path.home() / ".cargo")),
        "RUSTC": str(sysroot / "bin/rustc"), "CARGO_INCREMENTAL": "0", "CARGO_PROFILE_DEV_DEBUG": "0",
        "CARGO_TERM_COLOR": "never", "LANG": "C", "TMPDIR": str(staging),
    }


def compatible_bun_version(version):
    match = re.fullmatch(r"1\.4\.(0|[1-9][0-9]{0,15})", version)
    return bool(match and 4 <= int(match.group(1)) <= 9007199254740991)


def worker_bun_version():
    version = command("/usr/bin/bun", "--version")
    if not compatible_bun_version(version):
        raise RuntimeError("The worker requires stable Bun 1.4.4 or later in the 1.4 series")
    return version


def qualified_clang(version):
    # Build details may follow the exact qualified version token
    return version.partition("\n")[0].split()[:3] == ["clang", "version", "23.1.5"]


def qualified_opt(version):
    return any(line.split()[:3] == ["LLVM", "version", "23.1.5"] for line in version.splitlines())


def observer_toolchain():
    # The nightly and Clang pair is the one exercised by the worker's race controls
    sysroot = Path(command("/usr/bin/rustup", "run", TSAN_NIGHTLY, "rustc", "--print", "sysroot"))
    version = command(str(sysroot / "bin/rustc"), "--version", "--verbose")
    if f"commit-hash: {TSAN_COMMIT}" not in version.splitlines():
        raise RuntimeError("The pinned Rust nightly does not match the observer worker profile")
    if not qualified_clang(command("/usr/bin/clang", "--version")):
        raise RuntimeError("The observer worker profile requires Clang 23.1.5")
    return sysroot


def worker_profiles(sysroot, runtime, symbolizer, requested):
    if requested in ("auto", "observe"):
        return ["observe"]
    runtime_available = runtime.is_file() and runtime.with_suffix(".a.syms").is_file()
    rust_available = (sysroot is None or ((sysroot / "lib/rustlib/src/rust/library/Cargo.lock").is_file() and
                                          os.access(sysroot / "bin/cargo", os.X_OK)))
    available = runtime_available and rust_available and symbolizer.is_file() and os.access(symbolizer, os.X_OK)
    if not available:
        raise RuntimeError("The TSan profile requires its runtime, symbolizer, and pinned Rust sources")
    return ["observe", "observe-tsan"]


def ordinary_std_libraries(sysroot):
    files = [path for path in ordinary_runtime_files(sysroot / "lib/rustlib" / TSAN_TARGET / "lib") if path.suffix == ".rlib"]
    if not 20 <= len(files) <= 40:
        raise RuntimeError("The ordinary Rust standard library is incomplete")
    for name in ("core", "alloc", "std"):
        if len([path for path in files if re.fullmatch(r"lib" + name + r"-[a-f0-9]+\.rlib", path.name)]) != 1:
            raise RuntimeError("The ordinary Rust standard library is incomplete or ambiguous")
    return files


def ordinary_runtime_files(directory):
    # The installed manifest defines which ordinary runtime files belong together
    manifest = directory.parent.parent / ("manifest-rust-std-" + TSAN_TARGET)
    prefix = "file:lib/rustlib/" + TSAN_TARGET + "/lib/"
    files = []
    for line in manifest.read_text().splitlines():
        if not line.startswith(prefix):
            continue
        name = line[len(prefix):]
        if not re.fullmatch(r"[A-Za-z0-9_.+-]+", name):
            raise RuntimeError("The Rust standard library manifest contains an invalid path")
        if name.startswith("librustc-nightly_rt."):
            continue
        path = directory / name
        if not path.is_file():
            raise RuntimeError("The ordinary Rust standard library is incomplete")
        files.append(path)
    return sorted(files)


def std_libraries(build):
    # A complete, unique closure prevents rustc from finding an uninstrumented crate
    files = sorted(build.glob("*/*/out/*.rlib"))
    names = []
    for path in files:
        match = re.fullmatch(r"lib([a-z0-9_]+)-[a-f0-9]+\.rlib", path.name)
        if not match:
            raise RuntimeError("The instrumented Rust standard library has an unexpected artifact")
        names.append(match.group(1))
    if len(names) != len(TSAN_CRATES) or set(names) != TSAN_CRATES:
        raise RuntimeError("The instrumented Rust standard library is incomplete or ambiguous")
    return files


def prepare_tsan_std(staging, sysroot):
    project = staging / "tsan-stdlib"
    (project / "src").mkdir(parents=True)
    (project / "Cargo.toml").write_text('[package]\nname = "witness-tsan-stdlib"\nversion = "0.1.0"\nedition = "2024"\n')
    (project / "src/main.rs").write_text("fn main() {}\n")
    env = build_environment(staging, sysroot)
    env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join([
        "-Zsanitizer=thread", "-Zexternal-clangrt", "-Clinker=/usr/bin/clang", "-Clink-arg=-fsanitize=thread",
        "--remap-path-prefix", str(Path.home()) + "=/host-home",
        "--remap-path-prefix", str(staging) + "=/build",
    ])
    print("Building the instrumented Rust standard library offline", flush=True)
    subprocess.run([str(sysroot / "bin/cargo"), "build", "-Zbuild-std", "--offline", "--jobs=2", "--target", TSAN_TARGET],
                   cwd=project, env=env, check=True)
    files = std_libraries(project / "target" / TSAN_TARGET / "debug/build")
    std = next(path for path in files if path.name.startswith("libstd-"))
    if "__tsan_" not in command("/usr/bin/nm", "-u", str(std)):
        raise RuntimeError("The Rust standard library lacks ThreadSanitizer instrumentation")
    return files

