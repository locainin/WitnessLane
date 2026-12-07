# Tools

Build, instrumentation, and capture helpers that let `wl` take a mixed C/Rust file, run it safely, and record what happened.

## What This Directory Does

When you run `wl` on a mixed C/Rust file, four things happen behind the scenes:

1. **Split the file (`standalone/`)** — Separates the C and Rust code into two real source files while remembering which original line everything came from.
2. **Add lightweight probes (`capture/generic/`, `capture/llvm-observer/`)** — Instruments memory accesses, allocations, frees, and mutex/barrier calls at both the source and compiler (LLVM IR) level so `wl` can see exact runtime behavior without changing program semantics.
3. **Build, run, and record (`capture/`)** — Compiles and links both languages together, runs the binary under a bounded supervisor (with optional TSan), and saves the trace into a recording the viewer can inspect.
4. **Run isolated server captures (`worker/`)** — Packages and supervises the isolated Linux guest worker used when captures run in a VM instead of directly on the host.

## LLVM Observer (`capture/llvm-observer/`)

**Why we need it:** Clang only sees the C unit and `rustc` only sees the Rust unit. Without a shared layer between them, a `malloc` in C followed by a stale read in Rust—or a `pthread_mutex_lock` in one language colliding with `std::sync::Mutex` in the other—cannot be linked onto one timeline.

**Why it plays a central role:** Both Clang and `rustc` lower to LLVM IR before code generation. `capture/llvm-observer/` runs one shared LLVM plugin across both IR modules without requiring any source rewrites, custom lock wrappers, or build-system changes. That single pass is what makes cross-language heap generation tracking, FFI pointer-borrow provenance, closed mutex custody, and process-boundary checks possible.

**How it works:** On each unit (`c.ll` and `rust.ll`), the pass runs in four stages before codegen:
- **Process boundaries (`process/`)** — Checks libc and peer FFI call surfaces so unverified external boundaries are flagged instead of silently trusted.
- **Heap & thread proofs (`heap/`, `threads/`)** — Traces pointer lineage across FFI borrows, local helpers, and `pthread_create` worker handoffs, and classifies closed C/Rust mutex storage before modifying any IR.
- **IR instrumentation (`pass/`)** — Inserts runtime recorder hooks around allocations, frees, memory accesses, mutexes, barriers, and atomics.
- **Inventory emission** — Writes source-mapped `WL_SITE`, `WL_SKIP`, and custody receipts so downstream analyzers can prove defects or conservatively withhold incomplete runs.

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
│   └── llvm-observer/           # Shared LLVM IR pass, runtime bridge, and rustc analysis drivers
│       ├── pass/                # Modular stages of the LLVM observer pass
│       ├── heap/                # Heap allocation, borrow transfer, and pointer-provenance proofs
│       ├── threads/             # Mutex/barrier custody and thread-handoff proofs
│       ├── process/             # Process-boundary and libc/std provider checks
│       └── rust/                # Standalone rustc drivers for Rust mutex/pthread analysis
└── worker/                      # Linux guest VM image builder, toolchain pinning, and host supervisor
```

## Contributor Note

`tools/capture/llvm-observer/pass.cpp` and its headers are embedded directly into `wl`. If you add, rename, or remove headers under `tools/capture/llvm-observer/`, keep the header lists in sync (`source.ts`, `src/compile/assets.tsv`, `src/compile/assets.rs`, `src/compile/plugin.rs`, `tools/worker/common.py`, and `src/server/worker/generation/store.ts`).
