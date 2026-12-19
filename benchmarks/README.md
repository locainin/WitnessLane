# WitnessLane on mixed C and Rust programs

We compared [WitnessLane][project] at [commit `1d9d009`][revision] with five specialist tools on **1,182 small mixed C and Rust programs**. We labeled each program before testing and ran three trials per eligible tool. The [per-program results](results.csv) include all scheduled trials.

**WitnessLane detected the known error in 372 of 379 programs on all three trials** (1,116/1,137 runs, 98.15%). It withheld a verdict in all three trials for seven programs. Two exercise the same invalid free and five contain data races.

A **control** is designed to avoid the specific error under test. All 803 controls exited successfully on every trial. WitnessLane raised **no false alarms in 1,812 assessed runs** (75.2% of 2,409). The other 597 runs finished without enough evidence to assess the target check. Table 4 breaks down those runs and compares them with the specialists.

The small programs let us check reports against known errors and compare tools on the same inputs. These observations cannot establish soundness across all thread schedules. We plan to evaluate scalability on larger open-source projects.

## Benchmark directory

| Directory | Purpose | Contents |
| --- | --- | --- |
| `synthetic/` | Set 1 · Development cases | 170 programs with errors, 200 controls |
| `examples/` | Set 2 · Packet processing and ownership transfers | 111 programs with errors, 295 controls |
| `holdout/` | Set 3 · Signal processing, lock cycles and cleanup | 98 programs with errors, 308 controls |
| `runner/` | Benchmark execution | Builds programs, runs tools and scores results |
| `tests/` | Runner tests | Checks dataset selection, scoring and reporting |

Set 1 has 370 programs. Sets 2 and 3 each have 406. Set 2 combines 384 files in the benchmark’s `examples/` directory with 22 [examples from WitnessLane][examples]. Set 3 combines 366 new files with 40 existing tests.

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

## Table 1. How did WitnessLane compare with each specialist?

Each comparison uses the same files and trial numbers, though thread schedules can differ. We measure detection across **all scheduled runs with known errors** and false positives across **only the control runs both tools assessed**. Multiple findings in one run count once.

| Problem | Specialist | WitnessLane detected | Specialist detected | WitnessLane false positives | Specialist false positives |
| --- | --- | ---: | ---: | ---: | ---: |
| Heap errors | ASan | 306/312 (98.1%) | 312/312 | 0/726 | 0/726 |
| Heap errors | Memcheck | 306/312 (98.1%) | 312/312 | 0/720 | 0/720 |
| Data races | TSan | 255/270 (94.4%) | 256/270 (94.8%) | 0/924 | 18/924 (1.9%) |
| Data races | Helgrind | 255/270 (94.4%) | 261/270 (96.7%) | 0/792 | 225/792 (28.4%) |
| Mutex misuse | Helgrind | 153/153 | 153/153 | 0/141 | 0/141 |
| Deadlocks | Deloxide | 381/381 | 381/381 | — | — |

AddressSanitizer (ASan) and Valgrind Memcheck caught both versions of the invalid free. WitnessLane detected the Set 1 races that ThreadSanitizer (TSan) and Valgrind Helgrind missed. Both race specialists detected five additional programs in Sets 2 and 3 where WitnessLane withheld a verdict.

WitnessLane also detected all 21 deadlock runs outside the Deloxide adapter’s scope. The dashes mean the tools had no jointly assessed deadlock controls. WitnessLane needs a snapshot of blocked threads to check for a cycle.

### What did the expansion in Sets 2 and 3 add?

The first expansion added 108 programs with lock errors and 570 controls. We then selected 36 of those control scenarios and added a faulty version for each C and Rust entry point. This added **48 heap-error programs and 24 race programs**. We kept all controls and the same WitnessLane build. The table covers only the 180 programs with known errors introduced in the two expansions.

| Known error | Set 2 programs | Set 3 programs | WitnessLane detections | Specialist detections |
| --- | ---: | ---: | ---: | --- |
| Use after free | 8 | 8 | 48/48 | ASan and Memcheck each 48/48 |
| Double free | 8 | 8 | 48/48 | ASan and Memcheck each 48/48 |
| Invalid free | 8 | 8 | 48/48 | ASan and Memcheck each 48/48 |
| Data race | 12 | 12 | 57/72 | TSan 70/72, Helgrind 72/72 |
| Invalid mutex operation | 18 | 18 | 108/108 | Helgrind 108/108 |
| Deadlock | 36 | 36 | 216/216 | Deloxide 216/216 |

WitnessLane detected **175 of the 180 errors on all three trials** (525/540 runs). The five unresolved programs cover four situations. All 15 runs lacked sufficient evidence for a race verdict.

- The collector reused the previous batch’s readiness mask in both [C](examples/data-race/ready_mask_latency_quartile.c) and [Rust](examples/data-race/ready_mask_latency_quartile.rs).
- The coordinator read the last job’s result as soon as the [queue emptied](examples/data-race/pool_jitter.rs).
- The server [acknowledged the last request](examples/data-race/reply_sequence_loss.rs) before storing its reply.
- The producer [woke subscribers](holdout/data-race/subscription_envelope.rs) before filling the stream entry.

In each readiness-mask variant, the recorder skipped an atomic read-modify-write operation. In the other three programs it could not verify the Rust mutex lifecycle around a condition-variable wait. These gaps prevented the [runtime race analysis](../src/core/race/recorded/runtime-race.ts) from checking for unordered conflicts. WitnessLane could still identify some ordered accesses.

Both race specialists detected all five on every trial. TSan missed one trial each of the [prefix scan](holdout/data-race/scan_dynamic_range.rs) and the [wavefront calculation](holdout/data-race/wavefront_curvature.c). WitnessLane and Helgrind detected both on every trial.

Across the 570 controls in the expansion, WitnessLane assessed 1,320 of 1,710 runs without a false positive. The other 390 received no assessment. The 72 controls paired with the new faults account for 176 assessed runs out of 216. They count once in the totals.

For example, the [balance calculator](examples/double-free/copyout_balance.c) copies out the running balances and frees the input buffer in Rust. Its C caller frees the same buffer again. In the [control](examples/double-free/copyout_balance_control.c), the caller leaves cleanup to Rust. We matched each pair by workload and entry language. Some pairs differ in several steps of the protocol.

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
| WitnessLane · all six | 0/411 | 0/708 | 0/693 | 0/1,812 | 597 |
| ASan · heap | 0/180 | 0/360 | 0/360 | 0/900 | 0 |
| Memcheck · heap | 0/174 | 0/360 | 0/360 | 0/894 | 6 |
| TSan · races | 18/210 | 0/360 | 0/360 | 18/930 (1.9%) | 0 |
| Helgrind · races | 72/195 | 90/300 | 69/303 | 231/798 (28.9%) | 132 |
| Helgrind · mutex misuse | 0/24 | 0/51 | 0/66 | 0/141 | 21 |
| Deloxide · deadlocks | 0/180 | 0/108 | 0/120 | 0/408 | 0 |

**What happened in the 597 completed control runs excluded from the false-positive rate?**

| Target check | Excluded / scheduled | Why WitnessLane could not assess the check | Specialist results for those trials |
| --- | ---: | --- | --- |
| Deadlock | 417/417 | All 4,233 lock requests completed before the deadline. The detector takes a snapshot of waiting threads only at the deadline. | Deloxide returned 408 clean verdicts. Its adapter could not preserve try-locks in the other nine trials. |
| Use after free | 174/318 | The recorder captured allocations, releases, reads and writes, but no read or write tied to a specific allocation. | ASan and Memcheck each returned 174 clean verdicts. |
| Data race | 6/930 | Five Rust readiness-mask controls used an unsupported atomic `fetch_or`. In six trials the remaining evidence could establish neither ordering nor disjoint access. | TSan returned six clean verdicts. Helgrind raised six alarms. |

The [runner](runner/report.py) counts successful target exits separately from [assessments](runner/scoring.py). For example, `not-run` on a deadlock check refers to the cycle analysis. The program itself ran to completion. All 1,812 assessed runs had partial coverage. The specialist results cover 588 of the 597 exclusions on the same inputs and trial numbers. They do not change WitnessLane’s scores.

Of the 174 use-after-free runs, 165 had at least one access where the compiler could not track the pointer back to its allocation. The other nine involved three Rust controls that used [`Rc::make_mut`](holdout/use-after-free/publish_palette_control.rs) to make a private copy before calling C.

**Can the pinned build distinguish a cycle from threads that are merely waiting?**

We ran a separate [test of three workers](../tests/native/qualification/waits-matrix.test.ts) with both C and Rust entry points, three trials per mode. WitnessLane reported all six closed cycles. In six open chains it recorded two waits per run and reported no cycle. Both modes reached the same three-second deadline. The six normal completions also produced no cycle alarm. The open chains had incomplete verdicts and the normal completions had no wait snapshot. These 18 checks are separate from the benchmark totals.

A separate [condition-wait regression](../tests/fixtures/native/mutex/sleeping-waiter.c) exposed a limit of the pinned build. One thread sleeps in `pthread_cond_wait` while two others deadlock on the released mutex and a second mutex. With a two-second deadline, `1d9d009` retained a snapshot but withheld a verdict in all three trials. The corrected build at `9e81557` reported the cycle in all three trials. This C-only regression is outside the mixed-language benchmark totals.

WitnessLane assessed all 117 runs of the 39 condition-variable controls. It checked 8,067 access pairs and reported no false positives. We verified 366 waits across 85 runs. In the other 32 runs, the condition was already satisfied.

TSan flagged six controls using atomic fences on every run. Helgrind flagged 77 race controls on all three runs, including 20 files using an atomic readiness mask. Its 153 unresolved runs had race reports outside the scoring criteria. Memcheck warned about the requested size in six failed allocation runs.

## Table 5. Which known problems went undetected?

A **false negative** occurs when a tool finishes a check and misses a known problem. A withheld verdict also leaves the problem undetected. The last column counts both.

| Tool and scope | False negatives / decided runs | No verdict | Undetected / scheduled |
| --- | ---: | ---: | ---: |
| WitnessLane · all six | 0/1,116 | 21 | 21/1,137 (1.8%) |
| ASan · heap | 0/312 | 0 | 0/312 |
| Memcheck · heap | 0/312 | 0 | 0/312 |
| TSan · races | 14/270 (5.2%) | 0 | 14/270 (5.2%) |
| Helgrind · races | 9/270 (3.3%) | 0 | 9/270 (3.3%) |
| Helgrind · mutex misuse | 0/153 | 0 | 0/153 |
| Deloxide · deadlocks | 0/381 | 0 | 0/381 |

## What can a developer see?

Of the 270 runs with known races, WitnessLane reported a race in 255. In **219 of those 255 recordings**, the viewer linked a C access and a Rust access to their source lines. In [one example][race-source], C writes under a lock at line 19. Rust writes to the same location without it at line 51. The [split view][race-view] shows how to inspect both threads.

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
- **ASan and TSan** need Clang's sanitizer runtimes. For TSan, install `rust-src` with `rustup component add rust-src --toolchain nightly-2026-08-01`. After building the pinned detector below, run `"$wl" setup` with Clang 23.1.5 and `llvm-symbolizer` on `PATH`. The runner reads the instrumented standard library from the same user cache.
- **Deloxide** needs the [1.1.0 source package](https://static.crates.io/crates/deloxide/deloxide-1.1.0.crate). Extract it with `tar -xzf deloxide-1.1.0.crate`. In the extracted directory, run `cargo +nightly-2026-08-01 build --locked` and `export DELOXIDE_DIR="$PWD"`, then return to the repository root.

**Reproduce the pinned detector**

Keep the benchmark files in the current checkout. Build the detector separately from the recorded revision because that revision predates the expanded suites. Check that `clang --version` reports 23.1.5 before building. The build embeds a Clang-compiled loader component. We used Bun 1.4.5 and the Rust toolchain in the export.

```sh
detector=$(mktemp -d)
git archive 1d9d00960765f19a921142893a0a45daf13ace7b | tar -x -C "$detector"
(
    cd "$detector" &&
    bun install --frozen-lockfile &&
    cargo build --release --locked --target-dir target
)
wl="$detector/target/release/wl"
sha256sum "$wl"
```

The study executable’s SHA-256 was `644530184f15d27e0e64875a1d8c0e4c17d577c0068bfbed138ca214a66ca8e7`. A second build from the export reproduced it byte for byte on the study host.

Run [main.py](main.py) three times per suite with `--cli "$wl" --no-tsan --deadline 4`. Use `--tool wl` for WitnessLane alone. The control summary shows verified C/Rust target exits, assessments and alarms. A target can exit successfully while the runner returns status 1 for an inconclusive check.

For one comparison, use `--against memcheck` or `--against helgrind`. With Helgrind, use `--filter "Data race"` or `--filter "Invalid mutex operation"` to reproduce the two rows separately.

**Try two of the added scenarios**

The first command compares heap cleanup for both entry points and their controls. Memcheck identifies an attempt to free a stack buffer. The scorer requires an `InvalidFree` diagnostic with a frame in the sample and an explicit stack address or allocation description. The second command compares the Rust queue example, where TSan reported a race and WitnessLane withheld a verdict. The runner returns a nonzero status for an inconclusive comparison.

```sh
python3 benchmarks/main.py --suite examples --against memcheck --filter inline_uppercase --cli "$wl" --no-tsan
python3 benchmarks/main.py --suite examples --against tsan --filter pool_jitter.rs --cli "$wl" --no-tsan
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

**How to read the results**

Each row of [results.csv](results.csv) gives a repository-relative source path, the group that introduced it and one column per tool. The groups are `existing` (432 prior programs), `locks-controls` (678 programs in the first expansion) and `heap-race` (72 additional faulty programs). Each letter represents one trial in order. Empty cells are outside the tool’s comparison.

| Code | Outcome |
| --- | --- |
| D | Detected the labeled error |
| M | Finished the check and missed the labeled error |
| C | Clean control verdict |
| N | Control finished with partial coverage and no alarm |
| F | False positive on a control |
| I | No verdict, including checks that could not run |

We kept the original 8,826 results for the unchanged 1,110 programs after checking source hashes, tool eligibility and trial numbers. We added 648 results for the 72 new programs, each tested three times by WitnessLane and two applicable specialists. The tables count each scheduled file, tool and trial exactly once across 9,474 results.

We separately repeated all three trials for Set 1 and the 72 matching controls. Four of these 3,576 outcomes changed. TSan detected a race in one run of `sync_leader.c` and two runs of `sync_reply.c` that it previously missed. WitnessLane assessed one additional run of `ready_mask_latency_quartile_control.rs` with partial coverage and no alarm. We excluded these repeats from the tables.

The [corpus tests](tests/cases.py) check both SHA-256 digests.

| Item | SHA-256 |
| --- | --- |
| Input manifest | `0037bdbbd0a3a846dc8d79a74ffd85a2c4f224ff7156d0674404b053dc1cc1e5` |
| [Per-program results](results.csv) | `9e05aac5ef866dcaaf485766c495297dd460bfcb7fe37dc2cd5a2b6fbf4d91bd` |

All 1,182 files remain distinct after normalizing names, comments, strings, whitespace and the order of the C and Rust sections. Normalizing numbers too leaves 1,174 structures. All eight collisions are in Set 1. Runs, entry-point pairs and workloads that reuse a protocol or computation are correlated.

All 3,546 saved WitnessLane recordings matched their inputs and showed a C/Rust call. Replay reproduced the finding counts for all 1,116 detections. Future versions, inputs and thread schedules may produce different results. We did not measure debugging speed or developer comprehension.

</details>

[project]: https://github.com/locainin/WitnessLane
[revision]: https://github.com/locainin/WitnessLane/commit/1d9d00960765f19a921142893a0a45daf13ace7b
[examples]: https://github.com/locainin/WitnessLane/tree/1d9d00960765f19a921142893a0a45daf13ace7b/examples
[race-source]: https://github.com/locainin/WitnessLane/blob/1d9d00960765f19a921142893a0a45daf13ace7b/examples/data-race/one_side_locked.c#L19-L51
[shutdown-source]: https://github.com/locainin/WitnessLane/blob/1d9d00960765f19a921142893a0a45daf13ace7b/examples/deadlock/shutdown_cycle_ffi.rs
[race-view]: https://raw.githubusercontent.com/locainin/WitnessLane/1d9d00960765f19a921142893a0a45daf13ace7b/assets/gui-race.png
[shutdown-view]: https://raw.githubusercontent.com/locainin/WitnessLane/1d9d00960765f19a921142893a0a45daf13ace7b/assets/gui-preview.png
