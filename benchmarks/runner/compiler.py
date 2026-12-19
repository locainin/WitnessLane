"""Build both source units with the same detector and a single linked runtime."""

import os
import subprocess
from enum import StrEnum
from pathlib import Path

from . import deloxide
from .cases import ROOT, Case


class Tool(StrEnum):
    ASAN = "asan"
    TSAN = "tsan"
    DELOXIDE = "deloxide"
    MEMCHECK = "memcheck"
    HELGRIND = "helgrind"


def checked(args: list[str], directory: Path) -> str:
    return subprocess.run(
        args,
        capture_output=True,
        check=True,
        text=True,
        cwd=directory,
        env={**os.environ, "TMPDIR": str(directory)},
        timeout=90,
    ).stdout.strip()


def dependency_flags(lib: Path) -> list[str]:
    # Cargo can place dependencies in a common directory or individual crate outputs
    candidates = [lib / "deps", *sorted(lib.glob("build/*/*/out"))]
    return [f"-Ldependency={directory}" for directory in candidates if directory.is_dir()]


def build(tool: Tool, case: Case, profile: Path, scratch: Path) -> Path:
    # Reuse the repository parser and keep both compiler inputs in the temporary workspace
    extract = ROOT.parents[1] / "scripts/build.sh"
    work = Path(checked([str(extract), "extract", str(case.path)], scratch))
    if work.parent != scratch:
        raise ValueError("Unexpected extraction directory")
    rustc = profile / "rustup/toolchains/nightly-2026-08-01-x86_64-unknown-linux-gnu/bin/rustc"
    clang = profile / "llvm/usr/bin/clang"
    c = [str(clang), "-std=c11", "-pthread", "-g", "-O0", "-fno-omit-frame-pointer"]
    rust = [
        str(rustc),
        "--edition=2024",
        "--crate-name",
        "benchmark",
        "--target",
        "x86_64-unknown-linux-gnu",
        "-g",
        "-Copt-level=0",
        "-Cforce-frame-pointers=yes",
        f"-Clinker={clang}",
    ]
    link = ["-pthread", "-ldl", "-lm", "-lrt", "-lutil"]
    if tool == Tool.DELOXIDE:
        crate = profile / "deloxide-1.1.0"
        lib = crate / "target/debug"
        if deloxide.adapt(work):
            rust += ["--extern", f"deloxide={lib}/libdeloxide.rlib", *dependency_flags(lib)]
        else:
            c += [f"-I{crate}/include"]
            link += [f"-L{lib}", f"-Wl,-rpath,{lib}", "-ldeloxide"]
    elif tool in (Tool.TSAN, Tool.ASAN):
        kind = "thread" if tool == Tool.TSAN else "address"
        sanitizer = f"-fsanitize={kind}"
        c.append(sanitizer)
        rust += [f"-Zsanitizer={kind}", "-Zexternal-clangrt"]
        link.append(sanitizer)
        if tool == Tool.TSAN:
            # The standalone build reuses the instrumented stdlib without the WitnessLane observer
            root = profile / "cache/witnesslane/tsan"
            active = (root / "active").read_text().strip()
            if not active.startswith("gen-") or Path(active).name != active:
                raise ValueError("Invalid TSan standard library generation")
            rust.append(f"--sysroot={root / active}")

    if case.path.suffix == ".c":
        checked([*rust, "--crate-type", "staticlib", "source.rs", "-o", "foreign.a"], work)
        checked([*c, "source.c", "foreign.a", *link, "-o", "sample"], work)
    else:
        checked([*c, "-c", "source.c", "-o", "foreign.o"], work)
        flags = [f"-Clink-arg={flag}" for flag in ["foreign.o", *link]]
        checked([*rust, "source.rs", *flags, "-o", "sample"], work)
    return work / "sample"
