# WitnessLane on mixed C and Rust programs

We compared [WitnessLane][project] at [commit `133cbb2`][revision] with five specialist tools on **816 distinct mixed C and Rust programs** (419 unique scenarios: 200 faulty, 219 controls). We labeled each program before testing and ran three trials per eligible tool across all 6,180 scheduled outcomes.

**WitnessLane detected the known error in 374 of 379 programs on all three trials** (1,122/1,137 runs, 98.7%). It withheld a verdict in all three trials for five programs: two exercise the same one-past-the-end invalid free and three contain Rust mutex/condvar data races.

A **control** is designed to avoid the specific error under test. All 437 controls exited cleanly with status 0 on every trial (1,311/1,311 runs). WitnessLane raised **no false alarms in 837 assessed runs** (63.8% of 1,311), including **100% of data-race controls** (318/318). The other 474 runs finished without enough evidence to assess the target check (417 completed deadlock controls and 57 use-after-free controls). Table 4 breaks down those runs and compares them with the specialists.

The small programs let us check reports against known errors and compare tools on the same inputs without template padding. These observations cannot establish soundness across all thread schedules. We plan to evaluate runtime overhead and practical scalability on larger open-source projects next.

## Benchmark directory

| Directory | Purpose | Programs | Unique scenarios |
| --- | --- | --- | --- |
| `synthetic/` | Set 1 · Development cases | 170 faulty, 200 controls (370) | 85 faulty, 100 controls |
| `examples/` | Set 2 · Packet processing and ownership transfers | 111 faulty, 97 controls (208) | 66 faulty, 49 controls |
| `holdout/` | Set 3 · Signal processing, lock cycles and cleanup | 98 faulty, 140 controls (238) | 49 faulty, 70 controls |
| `runner/` | Benchmark execution | Builds programs, runs tools and scores results | — |
| `tests/` | Runner tests | Checks dataset selection, scoring and reporting | — |

Set 1 has 370 programs. Set 2 combines 186 files in `benchmarks/examples/` with 22 [examples from WitnessLane][examples]. Set 3 has 238 files (including 40 held-out test scenarios). Each protocol in Sets 2 and 3 is represented once per entry language without repeating controls across extra arithmetic kernels.

<details>
<summary><strong>Six subdirectories in each dataset</strong></summary>

| Memory errors | Concurrency errors |
| --- | --- |
| `use-after-free/` | `data-race/` |
| `double-free/` | `invalid-mutex-operation/` |
| `invalid-free/` | `mutex-deadlock/` |

Each file contains both languages. In a pair, the `.c` version starts in C and the `.rs` version starts in Rust. The `_control` suffix marks the control. Programs labeled with errors deliberately exercise faulty operations and can crash or block. Use the benchmark runner with a deadline.

For example, in `sync_reply.c` a worker can read a reply too early. In `sync_reply_control.c` the worker waits until the reply is ready.

</details>

<details>
<summary><strong>How the runner selects and scores programs</strong></summary>

`main.py` selects the dataset and tools. `runner/cases.py` loads each set. For Set 2, we excluded 28 project examples that closely matched Set 1.

`runner/scoring.py` interprets WitnessLane’s output and `runner/report.py` counts outcomes. `pyproject.toml` configures the Python checks.

</details>

## Tool capabilities and setup comparison

| Tool | Error classes evaluated | Cross-language C/Rust source view | Source edits required | Toolchain / runtime setup |
| --- | --- | --- | --- | --- |
| **WitnessLane** | All 6 (UAF, double free, invalid free, data race, mutex misuse, deadlock) | Yes (interactive synchronized replay) | None | Pinned Clang/LLVM 23.1.5 + Rust nightly (shared LLVM pass) |
| **ASan** | Heap (UAF, double free, invalid free) | Stack traces only | None | Clang + Rust nightly `-Zsanitizer=address` |
| **Memcheck** | Heap (UAF, double free, invalid free) | Stack traces only | None | Valgrind + matching glibc debug symbols |
| **TSan** | Data races | Stack traces only | None | Clang + Rust nightly `-Zsanitizer=thread` + instrumented `std` |
| **Helgrind** | Data races, mutex misuse | Stack traces only | None | Valgrind + matching glibc debug symbols |
| **Deloxide** | Deadlocks (blocking mutexes only) | Cycle callback only | **Yes** (must rewrite mutex/lock calls; skips try-locks) | Deloxide crate built with matching Rust nightly |

Runtime and memory overhead are intentionally deferred to the open-source project evaluation, where workload execution is not dominated by single-millisecond process startup.

## Table 1. How did WitnessLane compare with each specialist?

Each comparison uses the same files and trial numbers, though thread schedules can differ. We measure detection across **all scheduled runs with known errors** and false positives across **only the control runs both tools assessed**. Multiple findings in one run count once.

| Problem | Specialist | WitnessLane detected | Specialist detected | WitnessLane false positives | Specialist false positives |
| --- | --- | ---: | ---: | ---: | ---: |
| Heap errors | ASan | 306/312 (98.1%) | 312/312 | 0/357 | 0/357 |
| Heap errors | Memcheck | 306/312 (98.1%) | 312/312 | 0/351 | 0/351 |
| Data races | TSan | 261/270 (96.7%) | 256/270 (94.8%) | 0/318 | 18/318 (5.7%) |
| Data races | Helgrind | 261/270 (96.7%) | 261/270 (96.7%) | 0/288 | 102/288 (35.4%) |
| Mutex misuse | Helgrind | 153/153 | 153/153 | 0/141 | 0/141 |
| Deadlocks | Deloxide | 381/381 | 381/381 | — | — |

AddressSanitizer (ASan) and Valgrind Memcheck caught both versions of the Set 1 one-past-the-end invalid free. On data races, WitnessLane detected 261/270 runs — ahead of ThreadSanitizer (256/270) and tied with Valgrind Helgrind (261/270) — with zero false positives. WitnessLane caught the Set 1 races that TSan and Helgrind missed, while both specialists caught three Rust mutex/condvar race programs in Sets 2 and 3 where WitnessLane withheld a verdict.

WitnessLane also detected all 21 deadlock runs outside the Deloxide adapter’s scope. The dashes mean the tools had no jointly assessed deadlock controls: WitnessLane requires a stopped-state snapshot of blocked threads to check for a cycle.

### What did the expansion in Sets 2 and 3 add?

Sets 2 and 3 introduce **180 faulty programs** across all six error categories (90 in Set 2, 90 in Set 3), paired 1:1 with controls plus 24 distinct standalone control protocols (204 newly added control programs total).

| Known error | Set 2 programs | Set 3 programs | WitnessLane detections | Specialist detections |
| --- | ---: | ---: | ---: | --- |
| Use after free | 8 | 8 | 48/48 | ASan and Memcheck each 48/48 |
| Double free | 8 | 8 | 48/48 | ASan and Memcheck each 48/48 |
| Invalid free | 8 | 8 | 48/48 | ASan and Memcheck each 48/48 |
| Data race | 12 | 12 | 63/72 | TSan 70/72, Helgrind 72/72 |
| Invalid mutex operation | 18 | 18 | 108/108 | Helgrind 108/108 |
| Deadlock | 36 | 36 | 216/216 | Deloxide 216/216 |

WitnessLane detected **177 of the 180 errors on all three trials** (531/540 runs, 98.3%). The three unresolved programs all involve Rust `Mutex` + `Condvar` waits where the recorder could not verify the Rust mutex lifecycle around the condition-variable wait:

- The coordinator read the last job’s result as soon as the [queue emptied](examples/data-race/pool_jitter.rs).
- The server [acknowledged the last request](examples/data-race/reply_sequence_loss.rs) before storing its reply.
- The producer [woke subscribers](holdout/data-race/subscription_envelope.rs) before filling the stream entry.

Both race specialists detected all three on every trial. TSan missed one trial each of the [prefix scan](holdout/data-race/scan_dynamic_range.rs) and the [wavefront calculation](holdout/data-race/wavefront_curvature.c); WitnessLane and Helgrind detected both on every trial.

Across the 204 expansion controls, WitnessLane assessed 345 of 612 runs without a false positive (the other 267 received no assessment). The 72 controls paired with the heap and race faults account for 177 assessed runs out of 216.

For example, the [balance calculator](examples/double-free/copyout_balance.c) copies out the running balances and frees the input buffer in Rust, and its C caller frees the same buffer again. In the [control](examples/double-free/copyout_balance_control.c), the caller leaves cleanup to Rust.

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
| End cursor | 0/6 | ASan and Memcheck 6/6 each | The attempted free of a one-past-the-end pointer lacked an allocation ID. The early exit also left the recording incomplete. |
| Leader election | 6/6 | TSan 0/6, Helgrind 6/6 | A reader can run before the leader finishes writing. |
| Reply | 6/6 | TSan 0/6, Helgrind 6/6 | A worker can read a reply during the update. |
| Publication, broadcast, worker snapshot | 18/18 | TSan 18/18, Helgrind 9/18 | Helgrind missed one entry point in each pair on all three runs. |
| Three-way deadlock after try-locks | 6/6 | Deloxide adapter skipped | The adapter cannot preserve the try-lock behavior. |

## Table 4. How often did each tool report a false positive?

A **false positive** occurs when a tool reports an error that the program does not contain. Each fraction uses the control runs that tool assessed. Table 1 uses only the runs both tools assessed.

| Tool and scope | Set 1 | Set 2 | Set 3 | False positives / assessed runs | Without assessment |
| --- | ---: | ---: | ---: | ---: | ---: |
| WitnessLane · all six | 0/411 | 0/165 | 0/261 | 0/837 | 474 |
| ASan · heap | 0/180 | 0/90 | 0/144 | 0/414 | 0 |
| Memcheck · heap | 0/174 | 0/90 | 0/144 | 0/408 | 6 |
| TSan · races | 18/210 | 0/36 | 0/72 | 18/318 (5.7%) | 0 |
| Helgrind · races | 72/195 | 9/30 | 21/63 | 102/288 (35.4%) | 30 |
| Helgrind · mutex misuse | 0/24 | 0/51 | 0/66 | 0/141 | 21 |
| Deloxide · deadlocks | 0/180 | 0/108 | 0/120 | 0/408 | 0 |

**What happened in the 474 completed control runs excluded from the false-positive rate?**

| Target check | Excluded / scheduled | Why WitnessLane could not assess the check | Specialist results for those trials |
| --- | ---: | --- | --- |
| Deadlock | 417/417 | All 4,233 lock requests completed before the deadline. The detector takes a snapshot of waiting threads only at the deadline. | Deloxide returned 408 clean verdicts. Its adapter could not preserve try-locks in the other nine trials. |
| Use after free | 57/156 | The recorder captured allocations, releases, reads and writes, but no read or write tied to a specific allocation (18 provenance controls + 1 [`Rc::make_mut`](holdout/use-after-free/publish_palette_control.rs) control). | ASan and Memcheck each returned 57 clean verdicts. |

Zero data-race controls were excluded (318/318 assessed, 0 false alarms). The [runner](runner/report.py) counts successful target exits separately from [assessments](runner/scoring.py). For example, `not-run` on a deadlock check refers to the cycle analysis; the program itself ran to completion. All 837 assessed WitnessLane control runs had partial coverage (`NO_ALARM`).

**Can the pinned build distinguish a cycle from threads that are merely waiting?**

We ran a separate [test of three workers](../tests/native/qualification/waits-matrix.test.ts) with both C and Rust entry points, three trials per mode (18 runs total). WitnessLane reported all six closed cycles. In six open chains it recorded two waits per run and reported no cycle. Both modes reached the same three-second deadline. The six normal completions also produced no cycle alarm. We also ran three trials of the [sleeping condition-waiter regression](../tests/fixtures/native/mutex/sleeping-waiter.c) (one thread asleep in `pthread_cond_wait` while two others deadlock on the released mutex and a second mutex); `133cbb2` reported the cycle in 3/3 trials. These supplemental checks are kept outside the mixed-language benchmark totals.

WitnessLane assessed all 24 runs of the 8 condition-variable controls with zero false positives. TSan flagged 6 controls using atomic fences on every run (18/318). Helgrind flagged 34 race controls on all three runs (102/288), including both atomic readiness-mask controls; its 51 unresolved runs (30 race, 21 mutex misuse) had reports outside the scoring criteria. Memcheck warned about the requested size in six failed-allocation runs.

## Table 5. Which known problems went undetected?

A **false negative** occurs when a tool finishes a check and misses a known problem. A withheld verdict also leaves the problem undetected. The last column counts both.

| Tool and scope | False negatives / decided runs | No verdict | Undetected / scheduled |
| --- | ---: | ---: | ---: |
| WitnessLane · all six | 0/1,122 | 15 | 15/1,137 (1.3%) |
| ASan · heap | 0/312 | 0 | 0/312 |
| Memcheck · heap | 0/312 | 0 | 0/312 |
| TSan · races | 14/270 (5.2%) | 0 | 14/270 (5.2%) |
| Helgrind · races | 9/270 (3.3%) | 0 | 9/270 (3.3%) |
| Helgrind · mutex misuse | 0/153 | 0 | 0/153 |
| Deloxide · deadlocks | 0/381 | 0 | 0/381 |

## What can a developer see?

In [one data-race example][race-source], C writes under a lock at line 19 while Rust writes to the same location without it at line 51; the [split view][race-view] links both accesses directly to their C and Rust source lines.

In the [shutdown example][shutdown-source], the main thread holds `STATE` while waiting for a C worker to finish, and the worker calls back into Rust and waits for `STATE`. The viewer connects both waits to the source so the developer can see why neither thread can proceed.

![WitnessLane replay showing the waiting threads, the STATE mutex and the Rust callback][shutdown-view]

<details>
<summary>Test conditions and reproducibility</summary>

We tested WitnessLane at [commit `133cbb2c0de3367230d6d62fe84317c5ee419fe4`][revision] on December 19, 2026 using Linux x86-64, Clang 23.1.5, Rust 1.99.1, Rust nightly 2026-08-01, Valgrind 3.25.1 and Deloxide 1.1.0. The release build ran with its TSan companion disabled. Each target had four seconds. A timeout alone earned no credit.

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
- **ASan and TSan** need Clang's sanitizer runtimes. For TSan, install `rust-src` with `rustup component add rust-src --toolchain nightly-2026-08-01`. After building the pinned detector below, run `"$wl" setup` with Clang 23.1.5 and `llvm-symbolizer` on `PATH`. The runner reads the instrumented standard library from the same user cache.
- **Deloxide** needs the [1.1.0 source package](https://static.crates.io/crates/deloxide/deloxide-1.1.0.crate). Extract it with `tar -xzf deloxide-1.1.0.crate`. In the extracted directory, run `cargo +nightly-2026-08-01 build --locked` and `export DELOXIDE_DIR="$PWD"`, then return to the repository root.

**Reproduce the pinned detector**

Keep the benchmark files in the current checkout. Build the detector separately from the recorded revision with `clang --version` reporting 23.1.5 (the build embeds a Clang-compiled loader component), Bun 1.4.5 and the Rust toolchain in the export.

```sh
detector=$(mktemp -d)
git archive 133cbb2c0de3367230d6d62fe84317c5ee419fe4 | tar -x -C "$detector"
(
    cd "$detector" &&
    bun install --frozen-lockfile &&
    cargo build --release --locked --target-dir target
)
wl="$detector/target/release/wl"
sha256sum "$wl"
```

The study executable’s SHA-256 was `c310039192a1124c5c4b57ef96c588cd7a70e2af1a185a4de8864248f17b3330`.

Run [main.py](main.py) three times per suite with `--cli "$wl" --no-tsan --deadline 4`. Use `--tool wl` for WitnessLane alone. The control summary shows verified C/Rust target exits, assessments and alarms. A target can exit successfully while the runner returns status 1 for an inconclusive check.

For one comparison, use `--against memcheck` or `--against helgrind`. With Helgrind, use `--filter "Data race"` or `--filter "Invalid mutex operation"` to reproduce the two rows separately.

**Try two of the added scenarios**

```sh
python3 benchmarks/main.py --suite examples --against memcheck --filter inline_uppercase --cli "$wl" --no-tsan
python3 benchmarks/main.py --suite examples --against tsan --filter ready_mask_latency_quartile --cli "$wl" --no-tsan
```

**Reproduce the separate wait checks**

Run the following from the same shell. Each pass runs both entry points with a closed cycle, an open chain and normal completion.

```sh
(
    cd "$detector" || exit 1
    export WITNESS_TEST_CLI="$wl" WITNESS_QUALIFICATION_NO_TSAN=1
    for trial in 1 2 3; do
        echo "Trial $trial"
        bun test tests/native/qualification/waits-matrix.test.ts \
            -t '^Mixed (c-ring\.c|rust-ring\.rs) (cycle|completed control|blocked chain)$' || exit 1
    done
)
```

**How the results were collected**

We ran WitnessLane freshly across all 816 programs (2,448 runs) at `133cbb2`, verifying C/Rust calls on 2,448/2,448 runs and clean target exits on all 1,311 control runs. Specialist outcomes for those exact unchanged 816 inputs were retained from the verified 3-trial runs, giving 6,180 total scheduled outcomes. All outcomes can be reproduced directly with `python3 benchmarks/main.py`.

The [corpus tests](tests/cases.py) check the input manifest digest.

| Item | SHA-256 |
| --- | --- |
| Input manifest | `185d0be89e02bafe850c76189fc6fc7a3f590fcde010c397af434ca7003d7132` |

All 816 files remain distinct after normalizing names, comments, strings, whitespace and the order of the C and Rust sections. Normalizing numbers too leaves 808 structures (all eight collisions are in Set 1). Future versions, inputs and thread schedules may produce different results. We did not measure runtime overhead, debugging speed or developer comprehension in this small-program study.

</details>

[project]: https://github.com/locainin/WitnessLane
[revision]: https://github.com/locainin/WitnessLane/commit/133cbb2c0de3367230d6d62fe84317c5ee419fe4
[examples]: https://github.com/locainin/WitnessLane/tree/133cbb2c0de3367230d6d62fe84317c5ee419fe4/examples
[race-source]: https://github.com/locainin/WitnessLane/blob/133cbb2c0de3367230d6d62fe84317c5ee419fe4/examples/data-race/one_side_locked.c#L19-L51
[shutdown-source]: https://github.com/locainin/WitnessLane/blob/133cbb2c0de3367230d6d62fe84317c5ee419fe4/examples/deadlock/shutdown_cycle_ffi.rs
[race-view]: https://raw.githubusercontent.com/locainin/WitnessLane/133cbb2c0de3367230d6d62fe84317c5ee419fe4/assets/gui-race.png
[shutdown-view]: https://raw.githubusercontent.com/locainin/WitnessLane/133cbb2c0de3367230d6d62fe84317c5ee419fe4/assets/gui-preview.png
