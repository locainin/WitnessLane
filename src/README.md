# Inside `src/` — Codebase Map

At first glance, `src/` looks big (~49.3k lines of code across 370 code files). In reality, it is split cleanly into **four focused parts**, each with one clear job:

| Area | Language | Size (`cloc`) | Share | What It Does |
| --- | --- | ---: | ---: | --- |
| **Rust CLI & Runtime Supervisor** (`src/*.rs`, `compile/`, `capture/`, `process/`, `launch_observation/`, `recording/`, `prelaunch/`, `linker_audit/`, `wait_snapshot/`, `viewer/`, `toolchain/`, `cli/`) | Rust | ~16.2k LOC (84 files) | 33% | The `wl` command-line binary: compiles C + Rust with instrumentation, runs and supervises the target process, freezes deadlocked threads to read Linux kernel futex waits, audits loaded libraries, and bundles the offline HTML viewer. |
| **[`web/`](web/)** | TypeScript, CSS, HTML | ~14.4k LOC (117 files) | 29% | The entire interactive browser GUI—no heavy JS framework. Renders the split-view workspace, function/relationship map, event timeline, mutex wait-cycle & misuse diagrams, data-race conflict diagram, and source inspector. |
| **[`core/`](core/)** | TypeScript | ~13.1k LOC (121 files) | 27% | Pure, deterministic analysis and proof engine shared by both the CLI and the browser Web Worker: validates recordings, runs native vector-clock data-race detection, tracks heap generations, proves mutex wait cycles, and enforces honest `Finding` / `No Counterexample` / `Incomplete` verdicts. |
| **[`server/`](server/)** | TypeScript | ~5.5k LOC (47 files) | 11% | The optional local workbench server (`bun start`) and Tree-sitter C/Rust parser worker for live source editing, inspection, and capture from the browser. |

> **What lives outside `src/`?** The low-level C/C++/Rust instrumentation that runs *inside* the target program lives in two sibling folders: [`tools/capture/llvm-observer/`](../tools/capture/llvm-observer/) (the shared Clang + `rustc` LLVM IR plugin) and [`native/`](../native/) (the lock-free ring-buffer recorder, `-Wl,--wrap=` link interposition wrappers, and `LD_AUDIT` loader observer — ~16.8k LOC combined).

---

## How a Run Flows Through `src/`

```
wl my_program.c
  │
  ├─► Rust CLI & Build (cli/, compile/, toolchain/)
  │     Splits C/Rust, compiles with LLVM observer + -Wl,--wrap= interposition
  │
  ├─► Process Supervision & Kernel Capture (capture/, process/, prelaunch/,
  │     launch_observation/, linker_audit/, wait_snapshot/, recording/)
  │     Runs the binary, verifies loader identity, collects ring-buffer events,
  │     and freezes deadlocked threads to read /proc/<pid>/task futex waits
  │
  ├─► Analysis & Proof Engine (core/)
  │     Validates trace.json, checks vector-clock data races, heap generations,
  │     and closed mutex wait cycles -> emits honest verdicts
  │
  └─► Interactive Replay GUI (viewer/ + web/)
        Packages a self-contained HTML viewer (or serves live via server/)
        with split-view Functions + Finding Evidence + source inspector
```

---

## Directory-by-Directory Guide

### 1. Rust CLI, Build & Supervision (`~16.2k LOC`)

Most top-level `.rs` files and Rust folders work together to build and supervise one safe local execution:

- **`main.rs` & `cli/`** — Parses `wl` commands (`wl <file>`, `wl doctor`, `wl setup`, `wl view`), formats terminal summaries, and dispatches runs.
- **`compile/` & `compile.rs` & `toolchain/`** — Checks your local Clang/`rustc`/`lld` toolchain, builds the LLVM observer plugin, and compiles single-file C, Rust, or mixed C/Rust programs with link-time interposition.
- **`capture/` & `capture.rs` & `prelaunch/` & `process/`** — Stages private scratch directories, launches the instrumented binary with bounded memory/time budgets, enforces deadlines, and collects the lock-free recorder stream (`recorder_transport.rs`).
- **`launch_observation/` & `linker_audit/` & `bin/wl-linker-audit.rs`** — Verifies which shared libraries and `libc` actually loaded (`LD_AUDIT` + vDSO/ELF checks) so WitnessLane knows whether process observation is complete.
- **`wait_snapshot/` & `wait_snapshot.rs`** — When a target stalls at deadline, pauses the process and reads `/proc/<pid>/task` (`stat`, `wchan`, `syscall`, and futex memory words) to capture ground-truth kernel wait state.
- **`recording/` & `bridge.rs` & `companion_sandbox.rs`** — Writes bounded `trace.json` recordings, invokes the shared TypeScript analysis bridge, and isolates optional `--tsan-companion` runs inside Linux Bubblewrap (`bwrap`).
- **`viewer/` & `viewer.rs`** — Bundles `dist/` web assets plus the recording into a single self-contained offline HTML file and launches your browser.

### 2. Interactive Browser GUI — `src/web/` (`~14.4k LOC`)

Pure TypeScript + CSS + inline SVG (bundled by Bun into `dist/`):

- **`web/finding/`** (~3.1k LOC) — Dedicated visualizers for each bug family:
  - `finding/race/` — Connected horizontal data-race diagram (`conflict-diagram.ts`), byte-overlap bar, and happens-before explanation (`order.ts`).
  - `finding/mutex/` — Interactive circular wait-cycle graph (`wait-cycle-view.ts`) and invalid-operation lifecycle view (`misuse-view.ts`).
  - `finding/detector/` & `finding/picture.ts` — Heap lifetime views (use-after-free, double free, invalid free) and optional TSan companion walkthroughs.
- **`web/replay/`** (~2.4k LOC) — Replay controls, playback loop, resizable split-view workspace (`finding-workspace.ts`, `graph.ts`), and finding navigation.
- **`web/graph/`** (~1.3k LOC) — Interactive zoomable Function & Relationship map connecting C and Rust callables and shared resources.
- **`web/workspace/` & `web/styles/`** (~2.1k LOC) — Resizable pane splitters, layout state, and Dark/Light theme CSS tokens.
- **`web/interaction/` & `web/review/` & `web/source/` & `web/capture/`** — Event-flow canvas, Automatic Review summary panel, line-accurate source excerpts, and live workbench capture controls.

### 3. Analysis & Proof Engine — `src/core/` (`~13.1k LOC`)

Zero-DOM pure TypeScript logic that runs identically in CLI validation and in the browser's Web Worker:

- **`core/race/`** (~2.3k LOC) — Native cross-language vector-clock race engine (`runtime-race.ts` and `recorded/runtime/` submodules for clock graphs, sync edges, atomic sync, and storage access), byte-interval overlap checks, and partial-order verification.
- **`core/recording/`** (~2.2k LOC) — Strict schema validation and integrity checks for `trace.json` envelopes, raw channels, and compiler inventories.
- **`core/heap/`** (~1.5k LOC) — Allocation generation lifecycle tracking, quarantine resolution, and use-after-free / double-free / invalid-free proofs.
- **`core/mutex/` & `core/wait/`** (~1.6k LOC) — Native mutex ownership journals, misuse checks (`EPERM`/`EDEADLK`/`EBUSY`), and closed wait-cycle proof from frozen kernel futex snapshots.
- **`core/coverage/` & `core/review/`** — Determines whether each check has enough proof to issue **Finding** / **No Counterexample** or must stay **Incomplete**.
- **`core/graph/` & `core/replay/` & `core/trace/`** — Indexing, replay cursor projection, and call-relationship graph builders.

### 4. Local Workbench Server — `src/server/` (`~5.5k LOC`)

Powers `bun start` when you want to edit, inspect, and record files directly in the browser:

- **`server/worker/`** (~2.2k LOC) — Manages local capture jobs, status polling, cancellation, and archive streaming.
- **`server/parsers/`** (~1.9k LOC) — Runs Tree-sitter C and Rust parsers in a bounded child process to extract functions, FFI crossings, and embedded foreign regions.
- **`server/` (root)** (~1.3k LOC) — Lightweight HTTP routing, static asset serving (`dist/`), and request safety limits.

---

## Quick "Where Do I Look?" Cheat Sheet

| If you want to change... | Start here |
| --- | --- |
| How the Data Race diagram looks | [`src/web/finding/race/conflict-diagram.ts`](web/finding/race/conflict-diagram.ts) & [`src/web/styles/finding-evidence.css`](web/styles/finding-evidence.css) |
| How Mutex Deadlock / Misuse diagrams look | [`src/web/finding/mutex/wait-cycle-view.ts`](web/finding/mutex/wait-cycle-view.ts) & [`misuse-view.ts`](web/finding/mutex/misuse-view.ts) |
| Split-view layout & draggable resize handles | [`src/web/replay/finding-workspace.ts`](web/replay/finding-workspace.ts), [`src/web/replay/graph.ts`](web/replay/graph.ts), [`src/web/workspace/layout.ts`](web/workspace/layout.ts) |
| Native data-race detection rules | [`src/core/race/recorded/runtime-race.ts`](core/race/recorded/runtime-race.ts) & [`runtime/`](core/race/recorded/runtime/) |
| Heap use-after-free / double-free / invalid-free rules | [`src/core/heap/`](core/heap/) |
| Deadlock cycle proof & futex snapshots | [`src/core/wait/`](core/wait/) & [`src/wait_snapshot.rs`](wait_snapshot.rs) |
| CLI flags, compilation, or link-time wrapping | [`src/cli/`](cli/) & [`src/compile/`](compile/) |
| How the offline HTML viewer is packaged | [`src/viewer.rs`](viewer.rs) |
