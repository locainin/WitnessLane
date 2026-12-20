"""Build both source units with the same detector and a single linked runtime."""

import os
import shutil
import subprocess
from dataclasses import dataclass
from enum import StrEnum
from functools import cache
from pathlib import Path

from . import deloxide
from .cases import ROOT, Case

NIGHTLY = "nightly-2026-08-01"


class Tool(StrEnum):
    ASAN = "asan"
    TSAN = "tsan"
    DELOXIDE = "deloxide"
    MEMCHECK = "memcheck"
    HELGRIND = "helgrind"


@dataclass(frozen=True)
class Toolchain:
    rustc: str
    clang: str
    tsan: Path | None = None
    deloxide: Path | None = None


@cache
def toolchain(tool: Tool, profile: Path) -> Toolchain:
    # Resolve once before starting workers so every case uses the same compilers
    clang = shutil.which("clang")
    if not clang:
        raise ValueError("Install Clang and put clang on PATH")
    if not shutil.which("bun"):
        raise ValueError("Install Bun and run bun install --frozen-lockfile in the repository root")
    if tool in (Tool.MEMCHECK, Tool.HELGRIND) and not shutil.which("valgrind"):
        raise ValueError(f"Install Valgrind to run {tool}")
    if not shutil.which("rustup"):
        raise ValueError(f"Install rustup, then run rustup toolchain install {NIGHTLY}")

    # Some rustup versions download an absent toolchain even during a lookup
    lookup = subprocess.run(
        ["rustup", "which", "--toolchain", NIGHTLY, "rustc"],
        env={**os.environ, "RUSTUP_AUTO_INSTALL": "0"},
        capture_output=True,
        text=True,
        check=False,
    )
    rustc = lookup.stdout.strip()
    if lookup.returncode or not os.access(rustc, os.X_OK):
        raise ValueError(f"Missing Rust compiler. Run rustup toolchain install {NIGHTLY}")

    if tool == Tool.TSAN:
        # Follow the same cache location as wl setup
        base = Path(os.environ.get("XDG_CACHE_HOME", ""))
        root = (base if base.is_absolute() else Path.home() / ".cache") / "witnesslane/tsan"
        active = root / "active"
        name = active.read_text().strip() if active.is_file() else ""
        if not name.startswith("gen-") or Path(name).name != name or not (root / name / "lib").is_dir():
            raise ValueError("Missing or invalid TSan standard library. Run wl setup")
        return Toolchain(rustc, clang, tsan=root / name)
    if tool == Tool.DELOXIDE:
        crate = Path(os.environ.get("DELOXIDE_DIR") or profile / "deloxide-1.1.0").resolve()
        lib = crate / "target/debug"
        files = (crate / "include/deloxide.h", lib / "libdeloxide.so", lib / "libdeloxide.rlib")
        if not all(path.is_file() for path in files):
            raise ValueError(
                "Set DELOXIDE_DIR to the Deloxide 1.1.0 source directory "
                f"and run cargo +{NIGHTLY} build --locked there"
            )
        return Toolchain(rustc, clang, deloxide=crate)
    return Toolchain(rustc, clang)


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
    tools = toolchain(tool, profile)
    # Reuse the repository parser and keep both compiler inputs in the temporary workspace
    extract = ROOT.parents[1] / "scripts/build.sh"
    work = Path(checked([str(extract), "extract", str(case.path)], scratch))
    if work.parent != scratch:
        raise ValueError("Unexpected extraction directory")
    c = [tools.clang, "-std=c11", "-pthread", "-g", "-O0", "-fno-omit-frame-pointer"]
    rust = [
        tools.rustc,
        "--edition=2024",
        "--crate-name",
        "benchmark",
        "--target",
        "x86_64-unknown-linux-gnu",
        "-g",
        "-Copt-level=0",
        "-Cforce-frame-pointers=yes",
        f"-Clinker={tools.clang}",
    ]
    link = ["-pthread", "-ldl", "-lm", "-lrt", "-lutil"]
    if tools.deloxide:
        crate = tools.deloxide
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
        if tools.tsan:
            # The standalone build reuses the instrumented stdlib without the WitnessLane observer
            rust.append(f"--sysroot={tools.tsan}")

    if case.path.suffix == ".c":
        checked([*rust, "--crate-type", "staticlib", "source.rs", "-o", "foreign.a"], work)
        checked([*c, "source.c", "foreign.a", *link, "-o", "sample"], work)
    else:
        checked([*c, "-c", "source.c", "-o", "foreign.o"], work)
        flags = [f"-Clink-arg={flag}" for flag in ["foreign.o", *link]]
        checked([*rust, "source.rs", *flags, "-o", "sample"], work)
    return work / "sample"
