# WitnessLane on mixed C and Rust programs

We tested [WitnessLane][project] on 1,110 small programs that combine C and Rust. We labeled each program before testing and ran it three times.

**WitnessLane detected the known error in 305 of 307 programs on all three runs** (915/921 runs, 99.35%). It withheld a verdict on the C and Rust versions of the same invalid free.

In this study, a **safe program** is one designed to avoid the specific error being tested. We used 803 such programs as controls. WitnessLane assessed 1,812 of their 2,409 runs (75.2%) and reported **no false positives**. Table 4 explains why the remaining 597 runs received no assessment.

These results cover only the events WitnessLane examined. They cannot establish soundness across all thread schedules. We plan to measure scalability on real-world open-source projects next.

## Benchmark directory

| Directory | Purpose | Contents |
| --- | --- | --- |
| `synthetic/` | Set 1 · Development cases | 170 programs with errors, 200 controls |
| `examples/` | Set 2 · Packet processing and ownership transfers | 75 programs with errors, 295 controls |
| `holdout/` | Set 3 · Signal processing, lock cycles and cleanup | 62 programs with errors, 308 controls |
| `runner/` | Benchmark execution | Builds programs, runs tools and scores results |
| `tests/` | Runner tests | Checks dataset selection, scoring and reporting |

Each set has **370 programs**. Set 2 combines 348 files in the benchmark’s `examples/` directory with 22 [examples from WitnessLane][examples].

<details>
<summary><strong>Six subdirectories in each dataset</strong></summary>

| Memory errors | Concurrency errors |
| --- | --- |
| `use-after-free/` | `data-race/` |
| `double-free/` | `invalid-mutex-operation/` |
| `invalid-free/` | `mutex-deadlock/` |

Each file contains both languages. In a pair, the `.c` version starts in C and the `.rs` version starts in Rust. The `_control` suffix marks a safe program.

For example, in `sync_reply.c` a worker can read a reply too early. In `sync_reply_control.c` the worker waits until the reply is ready.

</details>

<details>
<summary><strong>How the runner selects and scores programs</strong></summary>

`main.py` selects the dataset and tools. `runner/cases.py` loads each set. For Set 2, we excluded 28 project examples that closely matched Set 1. Set 3 combines 40 existing tests with 330 new files.

`runner/scoring.py` interprets WitnessLane’s output and `runner/report.py` counts outcomes. `pyproject.toml` configures the Python checks.

</details>

## Table 1. How did WitnessLane compare with each specialist?

Each comparison uses the same files and trial numbers, though thread schedules can differ. We measure detection across **all scheduled runs with known errors** and false positives across **only the control runs both tools assessed**. Multiple findings in one run count once.

| Problem | Specialist | WitnessLane detected | Specialist detected | WitnessLane false positives | Specialist false positives |
| --- | --- | ---: | ---: | ---: | ---: |
| Heap errors | ASan | 162/168 (96.4%) | 168/168 | 0/726 | 0/726 |
| Heap errors | Memcheck | 162/168 (96.4%) | 168/168 | 0/720 | 0/720 |
| Data races | TSan | 198/198 | 186/198 (93.9%) | 0/924 | 18/924 (1.9%) |
| Data races | Helgrind | 198/198 | 189/198 (95.5%) | 0/792 | 225/792 (28.4%) |
| Mutex misuse | Helgrind | 153/153 | 153/153 | 0/141 | 0/141 |
| Deadlocks | Deloxide | 381/381 | 381/381 | — | — |

AddressSanitizer (ASan) and Valgrind Memcheck caught the invalid free. WitnessLane caught the races that ThreadSanitizer (TSan) and Valgrind Helgrind missed. It also detected all 21 deadlock runs outside the Deloxide adapter’s scope. The dashes mean the tools had no jointly assessed deadlock controls. WitnessLane needs a snapshot of blocked threads to check for a cycle.

### How did WitnessLane perform on the 678 new programs?

The 348 new files in Set 2 and 330 in Set 3 cover 228 safe heap operations, 228 safe concurrency cases, 144 deadlock cases and 78 mutex cases. All 108 new programs with known errors involve locks. WitnessLane detected those errors in 324/324 runs. It assessed 1,320 of the 1,710 new control runs without reporting a false positive. The remaining 390 received no assessment.

## Table 2. Which problems did each tool detect every time?

In Set 1, a scenario counts once if the tool detected it in **all six attempts** across the C and Rust entry points. A dash means the category was outside the comparison. Each specialist has its own denominator.

| Problem | Scenarios | WitnessLane | ASan | Memcheck | TSan | Helgrind | Deloxide |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Use after free | 11 | 11 | 11 | 11 | — | — | — |
| Double free | 8 | 8 | 8 | 8 | — | — | — |
| Invalid free | 6 | 5 | 6 | 6 | — | — | — |
| Data race | 30 | 30 | — | — | 28 | 27 | — |
| Invalid mutex operation | 4 | 4 | — | — | — | 4 | — |
| Deadlock | 26 | 26 | — | — | — | — | 25 |
| **Every time / eligible** | **85** | **84/85** | **25/25** | **25/25** | **28/30** | **31/34** | **25/25** |

## Table 3. Where did the tools disagree?

These are the Set 1 scenarios where at least one tool missed a problem, withheld a verdict or could not run.

| Scenario | WitnessLane | Specialists | What happened |
| --- | ---: | --- | --- |
| End cursor | 0/6 | ASan and Memcheck 6/6 each | WitnessLane could not connect the returned pointer to its allocation. |
| Leader election | 6/6 | TSan 0/6, Helgrind 6/6 | A reader can run before the leader finishes writing. |
| Reply | 6/6 | TSan 0/6, Helgrind 6/6 | A worker can read a reply during the update. |
| Publication, broadcast, worker snapshot | 18/18 | TSan 18/18, Helgrind 9/18 | Helgrind missed one entry point in each pair on all three runs. |
| Three-way deadlock after try-locks | 6/6 | Deloxide adapter skipped | The adapter cannot preserve the try-lock behavior. |

## Table 4. How often did each tool report a false positive?

A **false positive** occurs when a tool reports an error that the program does not contain. Each fraction uses the control runs that tool assessed. Table 1 uses only the runs both tools assessed.

| Tool and scope | Set 1 | Set 2 | Set 3 | False positives / assessed runs | Without assessment |
| --- | ---: | ---: | ---: | ---: | ---: |
| WitnessLane · all six | 0/411 | 0/708 | 0/693 | 0/1,812 | 597 |
| ASan · heap | 0/180 | 0/360 | 0/360 | 0/900 | 0 |
| Memcheck · heap | 0/174 | 0/360 | 0/360 | 0/894 | 6 |
| TSan · races | 18/210 | 0/360 | 0/360 | 18/930 (1.9%) | 0 |
| Helgrind · races | 72/195 | 90/300 | 69/303 | 231/798 (28.9%) | 132 |
| Helgrind · mutex misuse | 0/24 | 0/51 | 0/66 | 0/141 | 21 |
| Deloxide · deadlocks | 0/180 | 0/108 | 0/120 | 0/408 | 0 |

**Why couldn’t WitnessLane assess 597 control runs?**

- **417 deadlock checks** had no blocked threads to examine because every lock request completed.
- **174 use-after-free checks** recorded allocations and releases but could not link a memory access to a specific allocation.
- **6 race checks** on readiness masks lacked enough evidence about memory lifetimes and the order of accesses across threads.

Set 1 accounts for 189 of the 597 runs, including 186 completed lock sequences and three runs of `close_handle_control.c`.

WitnessLane assessed all 117 runs of the 39 condition-variable controls. It checked 8,067 access pairs and reported no false positives. We verified 366 waits across 85 runs. In the other 32 runs, the condition was already satisfied.

TSan flagged six controls using atomic fences on every run. Helgrind flagged 77 race controls on all three runs, including 20 files using an atomic readiness mask. Its 153 unresolved runs had race reports outside the scoring criteria. Memcheck warned about the requested size in six failed allocation runs.

## Table 5. Which known problems went undetected?

A **false negative** occurs when a tool finishes a check and misses a known problem. A withheld verdict also leaves the problem undetected. The last column counts both.

| Tool and scope | False negatives / decided runs | No verdict | Undetected / scheduled |
| --- | ---: | ---: | ---: |
| WitnessLane · all six | 0/915 | 6 | 6/921 (0.7%) |
| ASan · heap | 0/168 | 0 | 0/168 |
| Memcheck · heap | 0/168 | 0 | 0/168 |
| TSan · races | 12/198 (6.1%) | 0 | 12/198 (6.1%) |
| Helgrind · races | 9/198 (4.5%) | 0 | 9/198 (4.5%) |
| Helgrind · mutex misuse | 0/153 | 0 | 0/153 |
| Deloxide · deadlocks | 0/381 | 0 | 0/381 |

## What can a developer see?

In **162 of 198** race recordings, the viewer linked a C access and a Rust access to their source lines. In [one example][race-source], C writes under a lock at line 19. Rust writes to the same location without it at line 51. The [split view][race-view] shows how to inspect both threads.

Replay showed the expected number and length of cycles in all 216 new deadlock runs. Both entry points in the grain silos scenario produced three independent two-thread cycles every time.

In the [shutdown example][shutdown-source], the main thread holds `STATE` while waiting for a C worker to finish. The worker calls back into Rust and waits for `STATE`. The viewer connects the two waits to the source so the developer can see why neither thread can proceed.

![WitnessLane replay showing the waiting threads, the STATE mutex and the Rust callback][shutdown-view]

<details>
<summary>Test conditions and reproducibility</summary>

We tested WitnessLane at [commit `1d9d00960765f19a921142893a0a45daf13ace7b`][revision] on December 19, 2026 using Linux x86-64, Clang 23.1.5, Rust 1.99.1, Rust nightly 2026-08-01, Valgrind 3.25.1 and Deloxide 1.1.0. The release build ran with its TSan companion disabled. Each target had four seconds. A timeout alone earned no credit.

[Memcheck](https://valgrind.org/docs/manual/mc-manual.html) and [Helgrind](https://valgrind.org/docs/manual/hg-manual.html) ran on unsanitized binaries with default suppressions. Leak reports were outside the heap comparison. We required a matching diagnostic tied to a sample frame in Valgrind's completed XML. Reports confined to runtime code or unrelated checks counted as unresolved. A lock-order warning alone does not show a blocked cycle. Deloxide used copies adapted to its blocking lock API.

To list the programs without compiling them, run `python3 benchmarks/main.py --tool wl --suite synthetic --list` from the repository root with Python 3.11 or later. Replace `synthetic` with `examples` or `holdout` for the other sets.

**Try Memcheck on a safe program**

On Linux x86-64, put Bun, Clang, rustup and Valgrind on `PATH`. Run these commands from the repository root. The [runner](runner/compiler.py) uses rustup to find the same Rust nightly for every specialist, including Valgrind's unsanitized builds.

```sh
bun install --frozen-lockfile
rustup toolchain install nightly-2026-08-01 --profile minimal
valgrind --tool=memcheck /bin/true
python3 benchmarks/main.py --tool memcheck --filter copied_value_control.c
```

The `/bin/true` check lets Valgrind load any missing debug symbols before the timed run, which disables network lookups. If Valgrind reports a startup redirection error, install the matching glibc debug symbols and repeat the check.

The last command should print `memcheck CLEAN` and exit with status 0. Change `.c` to `.rs` to start the same example in Rust.

**Other tools**

- **Helgrind** comes with Valgrind. Try `--tool helgrind --filter data-race/ordered_race_control.c`.
- **ASan and TSan** need Clang's sanitizer runtimes. For TSan, install `rust-src` with `rustup component add rust-src --toolchain nightly-2026-08-01`, then run `wl setup` with Clang 23.1.5 and `llvm-symbolizer` on `PATH`. The runner reads the instrumented standard library from the same user cache.
- **Deloxide** needs the [1.1.0 source package](https://static.crates.io/crates/deloxide/deloxide-1.1.0.crate). Extract it with `tar -xzf deloxide-1.1.0.crate`. In the extracted directory, run `cargo +nightly-2026-08-01 build --locked` and `export DELOXIDE_DIR="$PWD"`, then return to the repository root.

We ran [main.py](main.py) three times for each suite, passing the WitnessLane release binary via `--cli` with `--no-tsan --deadline 4`. Use `--tool wl` for WitnessLane alone.

For one comparison, use `--against memcheck` or `--against helgrind`. With Helgrind, use `--filter "Data race"` or `--filter "Invalid mutex operation"` to reproduce the two rows separately.

We ran all 3,330 WitnessLane trials on this build. We reused 5,496 specialist results after matching the source hashes and trial numbers. We resumed interrupted batches and verified exactly one result for each scheduled file, tool and trial across all 8,826 results.

The input check in `tests/cases.py` identifies the corpus by `b061a1c40698bc2f5d0d44023e30289b52b1ee37f120118058a2ddfebce24468` (SHA-256). All 1,110 files remain distinct after normalizing names, comments, strings, whitespace and the order of the C and Rust sections. Normalizing numbers too leaves 1,102 structures. All eight collisions are in Set 1. Runs, entry-point pairs and workloads that reuse a protocol or computation are correlated.

All 3,330 saved WitnessLane recordings matched their inputs and showed a C/Rust call. Replay reproduced the finding counts for all 915 detections. Future versions, inputs and thread schedules may produce different results. We did not measure debugging speed or developer comprehension.

</details>

[project]: https://github.com/locainin/WitnessLane
[revision]: https://github.com/locainin/WitnessLane/commit/1d9d00960765f19a921142893a0a45daf13ace7b
[examples]: https://github.com/locainin/WitnessLane/tree/1d9d00960765f19a921142893a0a45daf13ace7b/examples
[race-source]: https://github.com/locainin/WitnessLane/blob/1d9d00960765f19a921142893a0a45daf13ace7b/examples/data-race/one_side_locked.c#L19-L51
[shutdown-source]: https://github.com/locainin/WitnessLane/blob/1d9d00960765f19a921142893a0a45daf13ace7b/examples/deadlock/shutdown_cycle_ffi.rs
[race-view]: https://raw.githubusercontent.com/locainin/WitnessLane/1d9d00960765f19a921142893a0a45daf13ace7b/assets/gui-race.png
[shutdown-view]: https://raw.githubusercontent.com/locainin/WitnessLane/1d9d00960765f19a921142893a0a45daf13ace7b/assets/gui-preview.png
