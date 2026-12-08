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

[Quick Start](#quick-start) · [See It In Action](#see-it-in-action) · [How It Works](#how-it-works) · [Compared to Other Tools](#compared-to-other-tools) · [Scope & Limitations](#scope--limitations)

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
Validating the recording...
Recording ready: target timeout
Automatic review: 1 WitnessLane finding(s).
  Mutex deadlock: finding, 1 mutex wait cycle evaluated, 1 finding(s)
```

`wl` saves the recording and opens the interactive local replay viewer, mapping threads, locks, and edges directly back to your original source lines:

![WitnessLane Interactive GUI — Wait Cycle View](assets/gui-preview.png)

<details>
<summary><b>See a cross-language Data Race in Split View (Functions + Finding)</b></summary>

<br/>

WitnessLane detects C, Rust, and cross-FFI data races natively on stable Rust via vector clocks—connecting both racing threads directly to the conflicting memory range, byte-level overlap map, and source lines in a resizable split view:

![WitnessLane Interactive GUI — Cross-Language Data Race](assets/gui-race.png)

</details>

<details>
<summary><b>See a cross-language Use-After-Free in the GUI</b></summary>

<br/>

Even when a process exits `0` because the allocator reused a freed address, WitnessLane links the allocation, release, and stale FFI access onto one timeline:

![WitnessLane Interactive GUI — Cross-Language Use-After-Free](assets/gui-uaf.png)

</details>

---

## How It Works

![How WitnessLane Works](assets/architecture.png)

1. **Tree-sitter AST Splitter ([`vendor/tree-sitter/`](vendor/tree-sitter/))** — Parses real C and Rust syntax trees to separate the host and embedded foreign units, masking excluded text with spaces while preserving every newline so both compilers keep exact original line numbers.
2. **Shared LLVM Observer Pass & Link-Time Interposition ([`tools/capture/llvm-observer/`](tools/capture/llvm-observer/), [`native/generic/`](native/generic/))** — Runs one LLVM IR plugin over both Clang and `rustc` before codegen to instrument C and Rust memory accesses (including `memcpy`/`memmove`), atomics, barriers, and **unconditional `std::sync::Mutex::lock` / `try_lock` / `MutexGuard::drop` bodies** (catching macros, generics, indirect callbacks, and trait objects). At link time, `-Wl,--wrap=` interposes `pthread_create`/`pthread_join`/`pthread_detach`, `pthread_mutex_*`, and `malloc`/`calloc`/`realloc`/`free` process-wide so helper wrappers, function pointers, and FFI transfers cannot bypass observation.
3. **Runtime Heap Shadow Table, Quarantine & Lock-Free Recording ([`native/recorder/`](native/recorder/))** — Streams per-thread events through lock-free shared-memory slots (using direct Linux x86-64 syscalls at bootstrap). Every allocation is tracked in a runtime interval shadow table with a monotonic generation ID (`Gen #1`) and bounded quarantine on `free`, resolving arbitrary pointer casts, mutable globals, interior pointers, and same-address allocator reuse across FFI:

![Allocation Generations — Catching Same-Address Reuse](assets/heap-generations.png)

4. **Native Vector-Clock Data-Race Engine & Frozen Kernel Wait-Cycle Snapshots** — Replays the recorded synchronization graph (`pthread_create`/`join`, `std::thread`, mutex `unlock → lock` handoffs, barriers, and `release → acquire` / `seq_cst` atomics) with per-thread vector clocks to prove unordered overlapping byte accesses natively across C and Rust—no `--tsan-companion` required. On stall deadline, the supervisor samples `/proc/<pid>/task` (`stat`, `wchan`, `syscall`) before and after stopping the process, confirms threads remain blocked on `SYS_futex`, reads target futex words, and cross-checks them against the SHA-256-linked native lock journal to prove closed wait cycles.
5. **Process Auditing & Honest Verdicts ([`native/loader-audit/`](native/loader-audit/))** — Audits `ld.lld` linking and tracks loaded libraries via Linux `LD_AUDIT`. Every check reports **Finding**, **No Counterexample**, **Incomplete** (when visibility/provenance is partial), or **Not Run / Unsupported**—and tags offline or unverified runs **Process-Unproved**.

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
| `wl` / `wl view <trace.json>` | Reopen the latest local run, or open any saved recording offline. |
| `bun start` | Launch the local browser workbench server directly. |

---

## Scope & Limitations

- **Compiled-ahead-of-time C, Rust, and mixed C/Rust on Linux x86-64:** Native coverage covers application C and Rust source supplied to WitnessLane and compiled into the target **before the target starts** (standalone single-file FFI repros—not multi-crate workspaces, separately built libraries, runtime-generated code, or `dlopen` modules). When an unobserved module may affect a participating thread or object, dependent conclusions stay **Incomplete**.
- **Positive defect witnesses vs. whole-process clean claims:**
  - **Local positive witness (`Finding`):** In a directly supervised capture with a verified executable and build receipt and no observed process boundary, a complete local defect witness (generation-backed heap UAF/double-free/invalid-free, mutex misuse, frozen futex wait-cycle deadlock, or launch-closed native data race) reports **`Finding`**, with any remaining whole-process coverage gap noted alongside.
  - **Whole-process clean claim (`No Counterexample`):** Claiming absence of counterexamples with full process coverage additionally requires verified `LD_AUDIT` loaded-object closure, untruncated channels, and compiler process-boundary coverage across every compiled unit. Otherwise checks without a finding remain **`Incomplete`** rather than claiming clean.
  - **Imported recordings:** Offline/imported traces cannot authenticate their producer and withhold automatic findings (**`Process-Unproved`**) while keeping raw diagnostics inspectable.
- **Supported primitives:** glibc `malloc`/`calloc`/`realloc`/`free` (nonzero `realloc` sizes; no custom `#[global_allocator]` or interposed allocators), standard Rust `std::alloc`, `pthread_create`/`join`/`detach`, `pthread_barrier_t`, private `pthread_mutex_t` (default, normal, error-checking, recursive), `std::sync::Mutex` (futex backend), and C/Rust atomics.
- **Explicitly out of scope:**
  - Stack-variable lifetimes (use-after-return / stack-use-after-scope) and general spatial bounds checking (buffer overflows)
  - Application-level concurrency/protocol bugs: ABA, lost updates made with legal atomics, write skew, quorum violations, and stale authorization
  - Starvation, livelock, and deadlocks involving unmodeled synchronization (`Condvar`, `RwLock`, channels, spinlocks)
  - Schedule exploration / exhaustive interleaving search or claims about unobserved executions (single-run dynamic analysis; up to 128 threads in wait snapshots; `--deadline` 1–60s)
- **Trust model:** The native target runs with your normal user permissions; the optional `--tsan-companion` runs isolated inside Linux Bubblewrap (`bwrap`).
