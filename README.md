<div align="center">

# WitnessLane

**See exactly how C and Rust break each other across an FFI boundary.**

A dynamic concurrency & memory-safety debugger, LLVM observer, and interactive replay viewer for **single-file mixed C/Rust FFI** programs on Linux x86-64.

![Platform](https://img.shields.io/badge/platform-Linux%20x86--64-0f172a?style=flat-square&logo=linux&logoColor=white)
![Target](https://img.shields.io/badge/target-Mixed%20C11%20%2F%20Rust%202024%20FFI-0f172a?style=flat-square)
![Engine](https://img.shields.io/badge/engine-LLVM%20Observer%20%2B%20Futex%20Snapshot-064e3b?style=flat-square)

<br/>

> *"Show me software with zero bugs, and I'll show you software with zero users."*
> — **Lauren Tan**, SpaceX SI

[Quick Start](#quick-start) · [See It In Action](#see-it-in-action) · [How It Works](#how-it-works) · [Compared to Other Tools](#compared-to-other-tools) · [Benchmarks](benchmarks/README.md) · [Scope & Limitations](#scope--limitations)

</div>

---

## Why WitnessLane?

Once a raw pointer, heap allocation, or mutex crosses between C and Rust, standard toolchains go blind:

- **Rust's borrow checker stops at `extern "C"`.** Neither compiler tracks what the other side does with shared memory or locks.
- **Sanitizers split across mixed builds.** Clang `-fsanitize=address`/`thread` leaves stable Rust uninstrumented; full Rust TSan requires nightly `-Zbuild-std`, still hangs on live circular deadlocks, and false-alarms on safe lock-order reversals.
- **Address-only checks miss recycled heap slots.** When C frees a buffer and the allocator hands that address to a new allocation, a stale Rust read hits live memory and silently corrupts data.

Point **`wl`** at a single mixed C/Rust file—no source rewrites, no custom lock APIs, no build scripts. WitnessLane instruments both languages through one LLVM pass, proves concrete defects from one real Linux run, and opens a source-linked replay viewer.

---

## See It In Action

```sh
$ wl examples/deadlock/shutdown_cycle_ffi.rs
Analyzing source...
Compiling the selected source...
Recording one execution...
...
Validating the recording...
Recording ready: target timeout
Automatic review: 1 WitnessLane finding(s).
...
  Mutex deadlock: finding, 1 mutex wait cycle evaluated, 1 finding(s)
Automatic review: capture evidence is incomplete.
```

`wl` saves the recording and opens the local replay viewer. Select **Jump to first finding** to see why shutdown stalled. The main thread holds `STATE` while waiting for the C worker to finish. The worker calls back into Rust and waits for the same mutex.

![Two-thread wait cycle through a join and the STATE mutex, with the blocked Rust call highlighted on line 14](assets/gui-preview.png)

<details>
<summary><b>Cross-language data race in split view</b></summary>

In [`cross_language_write.c`](examples/data-race/cross_language_write.c), a C write and a Rust read overlap by four bytes. Select either thread in the finding to inspect its source line.

![Function map and four-byte overlap between a C write on line 45 and a Rust read on line 70, with the read selected in the event list](assets/gui-race.png)

</details>

<details>
<summary><b>Use after free across the FFI boundary</b></summary>

In this run, [`cross_ffi_c_alloc_rust_read.rs`](examples/use-after-free/cross_ffi_c_alloc_rust_read.rs) exited with status `0`. The replay shows C freeing the buffer on line 27 and Rust reading through the stale pointer on line 11.

![Allocation at event 8, completed release at event 17, and the highlighted Rust read at event 20](assets/gui-uaf.png)

</details>

---

## How It Works

![How WitnessLane Works](assets/architecture.png)

1. **Split the file ([`vendor/tree-sitter/`](vendor/tree-sitter/))** — You pass `wl` a single file containing both C and Rust. Tree-sitter parses it and splits out the C and Rust parts into two separate files, blanking out the other language with spaces so every original line number stays exact. Clang and `rustc` then compile both halves down to **LLVM IR** (the shared middle format both compilers use before generating machine code).
2. **Observe in the middle ([`tools/capture/llvm-observer/`](tools/capture/llvm-observer/))** — Instead of modifying your source code, WitnessLane inserts one shared LLVM observer pass right between LLVM IR and final machine code. Because both C and Rust pass through this same middleman, one pass watches memory reads/writes, `memcpy`/`memmove`, atomics, heap calls, and locks (`pthread_mutex_t` and `std::sync::Mutex`) across both languages before building the binary.
3. **Attach around precompiled libraries ([`native/generic/`](native/generic/), [`native/launcher/global_alloc.rs`](native/launcher/global_alloc.rs), [`native/loader-audit/`](native/loader-audit/))** — Libraries that are already compiled (like `libc`, `libpthread`, and Rust `std`) don't go through the LLVM pass. To make sure calls into them—or calls through function pointers—don't slip by unnoticed, WitnessLane wraps `malloc`/`free` and `pthread_*` at link time (`-Wl,--wrap=`), hooks Rust's global allocator into the same tracker, and watches which shared libraries load at startup (`LD_AUDIT`). If anything runs outside what WitnessLane can safely observe, it marks coverage **`Incomplete`** instead of guessing.
4. **Run once & prove bugs ([`native/recorder/`](native/recorder/), [`src/core/`](src/core/))** — WitnessLane runs the program once and records every memory access, allocation, and lock event. Each C and Rust allocation gets a unique generation ID (`Gen #1`), and freed blocks are briefly held aside so a stale pointer still gets caught even if the allocator reuses the same address:

![Allocation Generations — Catching Same-Address Reuse](assets/heap-generations.png)

From that recording, WitnessLane replays thread synchronization (`pthread`, `std::thread`, mutexes, barriers, and atomics) with vector clocks to prove cross-language data races natively on stable Rust. If the program hangs at `--deadline`, it freezes the process and inspects Linux kernel futex waits to prove live deadlock cycles. Every check reports **Finding**, **No Counterexample**, **Incomplete**, or **Not Run / Unsupported** (and tags imported offline runs **Process-Unproved**).

> Want to try it right away? See [`examples/README.md`](examples/README.md) for **50 ready-to-run mixed C + Rust FFI programs** (40 cross-FFI defects + 10 false-positive controls). Exploring the codebase? See [`src/README.md`](src/README.md) for a plain-English map of the ~50k-line architecture across the Rust CLI, analysis engine, browser GUI, and local server.

---

## Bugs WitnessLane Catches

| Family | Check | What WitnessLane Proves |
| --- | --- | --- |
| **Heap** | **Use after free** | Stale reads/writes on retired or quarantined allocation generations, including same-address reuse, `realloc` moves, pointer casts, and mutable-global escapes across FFI. |
| **Heap** | **Double free** | Releasing the same allocation generation twice across either language, including synchronized worker threads and custom allocator wrappers. |
| **Heap** | **Invalid free** | Interior pointers, one-past-the-end pointers, stack/static frees, cross-allocator releases (`malloc` vs. `std::alloc`), and Rust `Layout` mismatches. |
| **Memory** | **Data race** | Unsynchronized overlapping byte accesses **natively on stable Rust + C** across globals, heap, stack, struct fields, partial byte overlaps, and `memcpy` (plus optional `--tsan-companion` for an isolated second opinion). |
| **Mutexes** | **Invalid mutex operation** | Non-owner unlocks (`EPERM`), error-check self-relocks (`EDEADLK`), destroy-while-locked (`EBUSY`), unowned default unlocks, and post-destroy ops. |
| **Mutexes** | **Mutex deadlock** | Live closed wait cycles proved from frozen Linux futex snapshots across `pthread_mutex_t` (including wrappers, macros, arrays, struct fields, and FFI peers) and `std::sync::Mutex` (including macros, generics, callbacks, and trait objects). |

---

## Compared to Other Tools

![WitnessLane Compared to Other Tools](assets/tool-comparison.png)

- **vs. [Deloxide](https://github.com/Emivvvvv/deloxide):** Deloxide requires rewriting your code around its custom tracked-lock API, lacks `trylock` in its C bindings, and only checks deadlocks. WitnessLane runs on **unmodified `pthread_mutex_t` and `std::sync::Mutex`**, catches live deadlocks *alongside* cross-FFI heap lifetime, invalid mutex ops, and data races, and gives you a unified source-linked split-view replay GUI.
- **vs. Clang ASan/TSan & Valgrind:** On stable Rust, Clang sanitizers only see the C half of the binary (full Rust TSan requires nightly `-Zbuild-std`). Meanwhile, TSan and Helgrind's lock-order graphs hang on real circular deadlocks, false-alarm on safe AB/BA lock reversals, and Helgrind triggers false positives on Rust's Linux futex primitives. WitnessLane covers both languages on **stable Rust** natively in one pass.

---

## Benchmarks

We compared WitnessLane with ASan, TSan, Valgrind Memcheck, Valgrind Helgrind and Deloxide on **1,182 small mixed C and Rust programs**. In the latest expansion, WitnessLane detected all 48 heap errors and 19 of 24 data races on every trial. It withheld a verdict on the other five races. The [benchmark report](benchmarks/README.md) covers all six checks, the controls and the limits of these results. [Per-program results](benchmarks/results.csv) are available for all three trials.

---

## Quick Start

### 1. Install
Requires **Linux x86-64** with `cargo`, `rustc` (pinned in `rust-toolchain.toml`), `clang`/`clang++`, and `bun` (pinned in `.bun-version`). For native capture, `llvm-config`, `opt`, and `ld.lld` should also be on `PATH`.

```sh
git clone https://github.com/locainin/WitnessLane.git
cd WitnessLane
./install.sh
```

`./install.sh` opens an interactive menu (**Install**, **Update**, **Uninstall**, **Check toolchain**, **Exit**), or accepts direct subcommands:

```sh
./install.sh install     # Install or rebuild wl & viewer assets (prefix via WL_PREFIX, default ~/.local)
./install.sh doctor      # Check local compiler and runtime toolchain health
./install.sh update      # Fast-forward from origin and reinstall
./install.sh uninstall   # Remove installed wl binaries, cache, and local state
```

### 2. CLI Options & Viewer Commands

| Command / Flag | Purpose |
| --- | --- |
| `wl <file.c\|file.rs>` | Instrument both units, run once, print verdict, and open the local split-view replay GUI. |
| `wl --tsan-companion <file>` | Add an optional isolated LLVM-IR ThreadSanitizer companion run alongside native checks. |
| `wl --env NAME=VAL <file>` | Pass an environment variable to the target process (repeatable). |
| `wl --deadline SECONDS <file>` | Set the stall deadline before freezing threads for wait-cycle inspection. |
| `wl --no-open <file>` | Print the terminal verdict and trace path without opening a browser tab. |
| `wl --verbose <file>` | Show full per-check coverage and provenance details. |
| `wl doctor` / `wl setup` | Verify your local compiler profile (`doctor`) or prepare the TSan companion (`setup`). |
| `wl` | Open the welcome screen and choose a recording. |
| `wl view [trace.json]` | Open a saved recording offline. Omit the path to resume the latest local run. |
| `bun start` | Launch the local browser workbench server directly. |

---

## Scope & Limitations

- **Single-file C, Rust, and mixed C/Rust on Linux x86-64:** WitnessLane instruments the C and Rust source you pass to `wl` (single-file FFI programs—not multi-crate workspaces, external prebuilt libraries, JIT code, or `dlopen` plugins).
- **Verdicts:**
  - **`Finding`** — WitnessLane caught and proved a concrete bug in this run.
  - **`No Counterexample`** — The full run was observed cleanly and no bugs occurred in that execution.
  - **`Incomplete`** — Part of the run couldn't be fully observed (such as an uninstrumented library or a full trace buffer), so WitnessLane won't falsely report it as clean.
  - **`Process-Unproved`** — An imported recording opened offline; raw events stay viewable, while automatic verdicts are withheld.
- **Supported primitives:** glibc `malloc`/`calloc`/`realloc`/`free` (nonzero `realloc` sizes; no custom `#[global_allocator]`), standard Rust `std::alloc`, `pthread_create`/`join`/`detach`, `pthread_barrier_t`, private `pthread_mutex_t` (default, normal, error-checking, recursive), `std::sync::Mutex`, and C/Rust atomics.
- **Out of scope:** Stack use-after-return, buffer overflows, logic bugs made with valid atomics (ABA, lost updates, write skew), starvation/livelock, unmodeled sync (`Condvar`, `RwLock`, channels, spinlocks), and multi-schedule fuzzing (WitnessLane analyzes one real execution at a time, up to 128 threads in wait snapshots, `--deadline` 1–60s).
- **Sandboxing:** The native target runs with your normal user permissions; the optional `--tsan-companion` runs isolated inside Linux Bubblewrap (`bwrap`).
