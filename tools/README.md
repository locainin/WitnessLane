# Tools

Build, instrumentation, and capture helpers that let `wl` take a mixed C/Rust file, run it safely, and record what happened.

## What This Directory Does

When you run `wl` on a mixed C/Rust file, four things happen behind the scenes:

1. **Split the file (`standalone/`)** — Separates the C and Rust code into two real source files while remembering which original line everything came from.
2. **Add lightweight probes (`capture/generic/`, `capture/llvm-observer/`)** — Instruments memory accesses, allocations, frees, and mutex/barrier calls at both the source and compiler (LLVM IR) level so `wl` can see exact runtime behavior without changing program semantics.
3. **Build, run, and record (`capture/`)** — Compiles and links both languages together, runs the binary under a bounded supervisor (with optional TSan), and saves the trace into a recording the viewer can inspect.
4. **Run isolated server captures (`worker/`)** — Packages and supervises the isolated Linux guest worker used when captures run in a VM instead of directly on the host.

## Folder Structure

```text
tools/
├── build-styles.ts              # Builds the CSS bundle used by the browser viewer
├── standalone/                  # Helper embedded into `wl` to split files, plan runs, and normalize traces
├── capture/                     # Full build-and-run capture pipeline
│   ├── build/                   # Compiles and links the C and Rust units together
│   ├── generic/                 # Source-level prep, AST probes, preflight checks, and hang/wait monitoring
│   ├── io/                      # Bounded readers for target stdout/stderr and probe streams
│   ├── linker/                  # Checks linked ELF objects and archives for mixed C/Rust symbol binding
│   ├── records/                 # Parses and validates raw runtime event streams
│   └── llvm-observer/           # LLVM compiler pass, C runtime bridge, and rustc analysis drivers
│       ├── pass/                # Modular stages of the LLVM observer pass
│       ├── heap/                # Heap allocation, borrow transfer, and pointer-provenance proofs
│       ├── threads/             # Mutex/barrier custody and thread-handoff proofs
│       ├── process/             # Process-boundary and libc/std provider checks
│       └── rust/                # Standalone rustc drivers for Rust mutex/pthread analysis
└── worker/                      # Linux guest VM image builder, toolchain pinning, and host supervisor
```

## Contributor Notes

- **Observer header manifests:** `tools/capture/llvm-observer/pass.cpp` and its headers are embedded directly into `wl`. If you add, rename, or remove headers under `tools/capture/llvm-observer/`, keep the header lists in sync (`source.ts`, `src/compile/assets.tsv`, `src/compile/assets.rs`, `src/compile/plugin.rs`, `tools/worker/common.py`, and `src/server/worker/generation/store.ts`) and verify with `pytest tests/scripts -q`.
- **Native compiler & static checks:** Run `./scripts/check.sh native` after editing C or C++ files here to enforce strict `-Werror` builds and exhaustive `cppcheck`.
