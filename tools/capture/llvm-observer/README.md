# Inside `tools/capture/llvm-observer/`

Clang (C11) and `rustc` (Rust 2024) both compile down to LLVM IR. This folder contains the shared LLVM pass plugin and C runtime bridge that instruments both languages in the same binary so WitnessLane can watch memory, heap lifetimes, and locks across an FFI boundary without touching your source code.

![Inside the LLVM Observer](../../../assets/llvm-observer.png)

---

## What It Does

- **Tracks memory & atomics** — Hooks reads, writes, `memcpy`/`memset`, and C/Rust atomics (including initial values from `static`, `calloc`, `Box::new`, and `Arc::new`) so the data-race detector sees accesses on both sides of FFI.
- **Tracks heap lifetimes** — Records every C and Rust allocation in a runtime shadow table, holds freed blocks in a quarantine ring so reused addresses still catch use-after-free, and checks thread stack bounds to catch invalid stack frees.
- **Catches indirect calls at link time** — Wraps `malloc`, `calloc`, `realloc`, and `free` via `-Wl,--wrap=` so function pointers, callbacks, and library wrappers don't bypass observation.
- **Tracks locks & marks skips** — Instruments `pthread_mutex_t`, `pthread_barrier_t`, and `std::sync::Mutex` across FFI. If a function uses something out of scope (like inline assembly or `musttail`), it logs `WL_SKIP` so WitnessLane marks coverage incomplete instead of guessing.

---

## Folder Map

| Path | What's inside |
| --- | --- |
| [`pass.cpp`](pass.cpp) & [`pass/`](pass/) | The LLVM plugin (`wl-observe`) that rewrites IR to insert `__wl_*` probes and emits `WL_SITE` / `WL_SKIP` metadata. |
| [`heap/`](heap/), [`threads/`](threads/), [`process/`](process/) | Compile-time helpers for heap plans, Rust allocator discovery, mutex recognition, and external library checks. |
| [`native-bridge.c`](native-bridge.c) & [`bridge/`](bridge/) | C runtime linked into the target: shadow table (`shadow.h`), quarantine & stack bounds (`quarantine.h`), direct heap hooks (`heap-hooks.h`), `--wrap` hooks (`wrap-alloc.h`), and event emitters (`memory-events.h`). |
| [`rust/`](rust/) | Pre-LLVM Rust compiler passes that find `std::sync::Mutex` calls and `pthread_mutex_t` FFI usage while Rust types are still intact. |
| [`build.ts`](build.ts), [`inventory.ts`](inventory.ts), [`source.ts`](source.ts) | Builds/caches the `.so` plugin, parses `WL_SITE`/`WL_SKIP` into source-line mappings, and hashes observer files for build receipts. |

---

## Editing & Checking

If you add or rename a header under `pass/`, `heap/`, `threads/`, `process/`, or `bridge/`, update the five source manifests so Rust, TypeScript, and Python stay in sync:

[`src/compile/assets.tsv`](../../../src/compile/assets.tsv) · [`src/compile/assets.rs`](../../../src/compile/assets.rs) · [`source.ts`](source.ts) · [`src/server/worker/generation/store.ts`](../../../src/server/worker/generation/store.ts) · [`tools/worker/common.py`](../../worker/common.py)

```sh
./scripts/check.sh native   # Compile observer C/C++ with -Werror + cppcheck
bun run verify:static       # TypeScript types, arch lint, Rust Clippy, and native lint
```
