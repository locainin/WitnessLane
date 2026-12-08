# WitnessLane Examples

A curated showcase of **50 self-contained mixed C + Rust FFI programs** covering all six WitnessLane checks (**40 defect cases**) plus a **10-case false-positive control suite**. Every single file exercises **both C and Rust across an `extern "C"` FFI boundary** (zero single-language files), every defect triggers its exact expected finding natively with a single `wl` command, and every false-positive control reports **zero findings**.

## Quick Start

Run any file directly with `wl` to compile both languages, link them into one native binary, execute once under native observation, print the verdict, and open the interactive recording in the browser viewer:

```sh
wl examples/data-race/cross_language_write.c
wl examples/deadlock/rust_std_three_way_ffi.rs
wl examples/use-after-free/cross_ffi_c_alloc_rust_read.rs
wl examples/false-positives/ordered_race_control.c
```

Add `--no-open` for headless/CLI-only output, or `--verbose` to inspect per-check coverage details:

```sh
wl examples/deadlock/callback_reentry_ffi.c --no-open
```

## Overview

| Folder | Check / Purpose | Cases | Expected Result |
| --- | --- | ---: | --- |
| [`data-race/`](data-race/) | Unsynchronized concurrent memory accesses across FFI | 8 | `Data race: finding` |
| [`deadlock/`](deadlock/) | Live circular mutex wait cycles across FFI | 8 | `Mutex deadlock: finding` |
| [`mutex-misuse/`](mutex-misuse/) | Invalid mutex protocol operations across FFI | 6 | `Invalid mutex operation: finding` |
| [`use-after-free/`](use-after-free/) | Reads/writes after a heap allocation is freed across FFI | 8 | `Use after free: finding` |
| [`double-free/`](double-free/) | Releasing the same heap generation twice across FFI | 5 | `Double free: finding` |
| [`invalid-free/`](invalid-free/) | Freeing interior or out-of-bounds pointers across FFI | 5 | `Invalid free: finding` |
| [`false-positives/`](false-positives/) | Tricky bug-free mixed C/Rust concurrent & heap programs | 10 | **0 findings** |
| **Total** | **All 6 checks + false-positive controls (100% mixed C + Rust)** | **50** | **40/40 detected · 0/10 FP** |

---

## 1. Data Races (`data-race/` — 8 cases)

Concurrent unsynchronized memory accesses across C and Rust threads—including cross-language scalar writes, partial byte overlaps, `memcpy` ranges, floating-point struct fields, one-side-locked updates, and Rust `UnsafeCell` / `static mut` races with C FFI workers.

| File | Entry Host | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`cross_language_write.c`](data-race/cross_language_write.c) | C + Rust FFI | C and Rust threads concurrently write the same shared scalar after a start barrier | `Data race` |
| [`partial_overlap_ffi.rs`](data-race/partial_overlap_ffi.rs) | Rust + C FFI | Wide Rust write overlaps a narrower C write on shared storage | `Data race` |
| [`read_write_ffi.c`](data-race/read_write_ffi.c) | C + Rust FFI | Concurrent non-atomic read and write on shared storage across FFI | `Data race` |
| [`memcpy_overlap.c`](data-race/memcpy_overlap.c) | C + Rust FFI | C `memcpy` writes `[0..16)` while Rust FFI concurrently writes overlapping bytes `[8..24)` | `Data race` |
| [`struct_double_field.c`](data-race/struct_double_field.c) | C + Rust FFI | C and Rust FFI threads concurrently write a heap struct's `double`/`f64` field | `Data race` |
| [`one_side_locked.c`](data-race/one_side_locked.c) | C + Rust FFI | C thread locks `pthread_mutex_t` before writing `shared`; Rust FFI writes it unlocked | `Data race` |
| [`rust_unsafecell_heap.rs`](data-race/rust_unsafecell_heap.rs) | Rust + C FFI | Rust thread and C FFI worker race on a heap-allocated `Arc<Shared(UnsafeCell<u64>)>` | `Data race` |
| [`rust_static_mut.rs`](data-race/rust_static_mut.rs) | Rust + C FFI | Unsynchronized concurrent Rust read and C FFI write on `static mut COUNTER` | `Data race` |

```sh
wl examples/data-race/cross_language_write.c
```

---

## 2. Mutex Deadlocks (`deadlock/` — 8 cases)

Live circular wait cycles captured while threads are actively blocked—covering `pthread_mutex_t`, Rust `std::sync::Mutex`, cross-FFI mutex calls, re-entrant callbacks, shutdown cycles, function-pointer dispatch, `dyn Trait` objects backed by C mutexes, and decoy try-locks.

| File | Entry Host | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`three_way_pthread_ffi.c`](deadlock/three_way_pthread_ffi.c) | C + Rust FFI | 3-thread circular `pthread_mutex_t` deadlock across C and Rust calls | `Mutex deadlock` |
| [`rust_std_three_way_ffi.rs`](deadlock/rust_std_three_way_ffi.rs) | Rust + C FFI | 3-thread `std::sync::Mutex` wait cycle interleaved with C FFI calls | `Mutex deadlock` |
| [`decoy_three_way_ffi.c`](deadlock/decoy_three_way_ffi.c) | C + Rust FFI | 3-thread active deadlock cycle alongside decoy `trylock` activity | `Mutex deadlock` |
| [`mixed_ffi_pthread_cycle.rs`](deadlock/mixed_ffi_pthread_cycle.rs) | Rust + C FFI | Rust threads synchronized by `std::sync::Barrier` deadlock on C `pthread_mutex_t` locks | `Mutex deadlock` |
| [`callback_reentry_ffi.c`](deadlock/callback_reentry_ffi.c) | C + Rust FFI | C holds a lock, calls Rust, and Rust re-enters a C callback requesting the same lock | `Mutex deadlock` |
| [`shutdown_cycle_ffi.rs`](deadlock/shutdown_cycle_ffi.rs) | Rust + C FFI | Rust and C shutdown threads deadlock across mutex acquisition and thread join | `Mutex deadlock` |
| [`c_fnptr_deadlock.c`](deadlock/c_fnptr_deadlock.c) | C + Rust FFI | AB/BA deadlock where `pthread_mutex_lock` is dispatched via a function pointer and Rust callback | `Mutex deadlock` |
| [`rust_dyn_trait_deadlock.rs`](deadlock/rust_dyn_trait_deadlock.rs) | Rust + C FFI | AB/BA deadlock routed through `Arc<dyn Locker>` trait objects backed by Rust `Mutex` and C `pthread_mutex_t` | `Mutex deadlock` |

```sh
wl examples/deadlock/rust_std_three_way_ffi.rs
```

---

## 3. Mutex Misuse (`mutex-misuse/` — 6 cases)

Invalid mutex lifecycle and ownership operations observed directly on the live mutex protocol across C and Rust FFI.

| File | Entry Host | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`nonowner_unlock_ffi.c`](mutex-misuse/nonowner_unlock_ffi.c) | C + Rust FFI | A non-owner thread unlocks a `PTHREAD_MUTEX_ERRORCHECK` mutex held by `main` (`EPERM`) | `Invalid mutex operation` |
| [`errorcheck_relock_ffi.rs`](mutex-misuse/errorcheck_relock_ffi.rs) | Rust + C FFI | Same thread attempts to relock an already-held `PTHREAD_MUTEX_ERRORCHECK` mutex (`EDEADLK`) | `Invalid mutex operation` |
| [`post_destroy_ffi.rs`](mutex-misuse/post_destroy_ffi.rs) | Rust + C FFI | Mutex operation attempted after `pthread_mutex_destroy` across FFI | `Invalid mutex operation` |
| [`recursive_overunlock_ffi.c`](mutex-misuse/recursive_overunlock_ffi.c) | C + Rust FFI | Extra unbalanced unlock after matching recursive lock/unlock pairs (`EPERM`) | `Invalid mutex operation` |
| [`fnptr_invalid_unlock.c`](mutex-misuse/fnptr_invalid_unlock.c) | C + Rust FFI | Non-owner worker invokes `pthread_mutex_unlock` indirectly via a function pointer through Rust FFI | `Invalid mutex operation` |
| [`cross_thread_post_destroy.c`](mutex-misuse/cross_thread_post_destroy.c) | C + Rust FFI | Worker thread destroys a mutex, then Rust FFI triggers a post-destroy lock after `pthread_join` | `Invalid mutex operation` |

```sh
wl examples/mutex-misuse/nonowner_unlock_ffi.c
```

---

## 4. Use After Free (`use-after-free/` — 8 cases)

Accesses to freed heap generations across FFI—including cross-language ownership handoffs, `realloc` relocation aliases, branch-selected aliases, wide aligned allocations, function-pointer cleanup callbacks, and Rust raw pointers passed via atomics.

| File | Entry Host | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`cross_ffi_c_alloc_rust_read.rs`](use-after-free/cross_ffi_c_alloc_rust_read.rs) | Rust + C FFI | C `malloc`s and `free`s a heap buffer while Rust reads the dangling pointer | `Use after free` |
| [`foreign_post_free_uaf_ffi.c`](use-after-free/foreign_post_free_uaf_ffi.c) | C + Rust FFI | C frees a heap allocation and then passes the stale pointer to Rust FFI for a read | `Use after free` |
| [`foreign_tail_uaf_ffi.rs`](use-after-free/foreign_tail_uaf_ffi.rs) | Rust + C FFI | Stale foreign tail read across FFI after allocation release | `Use after free` |
| [`realloc_stale_alias_ffi.c`](use-after-free/realloc_stale_alias_ffi.c) | C + Rust FFI | Read through an old pointer alias after a nonzero `realloc` retires the generation | `Use after free` |
| [`branched_late_uaf_ffi.c`](use-after-free/branched_late_uaf_ffi.c) | C + Rust FFI | Branch-selected local alias read after a volatile prelude and `free()` | `Use after free` |
| [`wide_aligned_uaf_ffi.rs`](use-after-free/wide_aligned_uaf_ffi.rs) | Rust + C FFI | Wide aligned heap allocation freed and then accessed across FFI | `Use after free` |
| [`callback_fnptr_uaf.c`](use-after-free/callback_fnptr_uaf.c) | C + Rust FFI | C frees a heap buffer via an indirect `free_cb` function pointer before Rust FFI reads it | `Use after free` |
| [`rust_atomic_rawptr_uaf.rs`](use-after-free/rust_atomic_rawptr_uaf.rs) | Rust + C FFI | C-allocated pointer stored in `AtomicUsize`, freed via C FFI on a worker, then read in Rust `main` | `Use after free` |

```sh
wl examples/use-after-free/cross_ffi_c_alloc_rust_read.rs
```

---

## 5. Double Free (`double-free/` — 5 cases)

Repeated releases of the same heap allocation generation across FFI through aliases, `realloc`-retired pointers, intervening allocations, or pointer-array helpers.

| File | Entry Host | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`aliased_double_free_c_ffi.c`](double-free/aliased_double_free_c_ffi.c) | C + Rust FFI | Second `free()` on one allocation through a retained local alias (C-entry) | `Double free` |
| [`aliased_double_free_rust_ffi.rs`](double-free/aliased_double_free_rust_ffi.rs) | Rust + C FFI | Second `free()` on one allocation through a retained local alias (Rust-entry) | `Double free` |
| [`realloc_retired_double_free.rs`](double-free/realloc_retired_double_free.rs) | Rust + C FFI | Calling `free()` on a stale pointer already retired by a successful `realloc` | `Double free` |
| [`interleaved_double_free_ffi.c`](double-free/interleaved_double_free_ffi.c) | C + Rust FFI | Second release separated by intervening heap allocations | `Double free` |
| [`array_helper_double_free.c`](double-free/array_helper_double_free.c) | C + Rust FFI | Slot mutated across Rust FFI and then freed twice via `release_slot(slots, 1)` | `Double free` |

```sh
wl examples/double-free/realloc_retired_double_free.rs
```

---

## 6. Invalid Free (`invalid-free/` — 5 cases)

Attempts to pass non-base addresses (interior struct/array pointers or one-past-the-end pointers derived across FFI) to `free()`.

| File | Entry Host | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`interior_struct_field.c`](invalid-free/interior_struct_field.c) | C + Rust FFI | Rust FFI returns an interior element pointer (`&b.data[3]`) and C passes it to `free()` | `Invalid free` |
| [`interior_pointer_c_ffi.c`](invalid-free/interior_pointer_c_ffi.c) | C + Rust FFI | Freeing a dynamically offset interior pointer derived across FFI (C-entry) | `Invalid free` |
| [`interior_pointer_rust_ffi.rs`](invalid-free/interior_pointer_rust_ffi.rs) | Rust + C FFI | Freeing a dynamically offset interior pointer derived across FFI (Rust-entry) | `Invalid free` |
| [`one_past_end_c_ffi.c`](invalid-free/one_past_end_c_ffi.c) | C + Rust FFI | Freeing a legal one-past-the-end pointer instead of the allocation base (C-entry) | `Invalid free` |
| [`one_past_end_rust_ffi.rs`](invalid-free/one_past_end_rust_ffi.rs) | Rust + C FFI | Freeing a legal one-past-the-end pointer instead of the allocation base (Rust-entry) | `Invalid free` |

```sh
wl examples/invalid-free/interior_struct_field.c
```

---

## 7. False-Positive Controls (`false-positives/` — 10 cases)

All ten mixed C + Rust FFI programs below are **intentionally bug-free** and exercise tricky concurrency or memory patterns that commonly trigger false alarms in static or heuristic tools. WitnessLane reports **0 findings** on all ten.

| File | Entry Host | Why It Is Safe (Must Report 0 Findings) | Expected Result |
| --- | --- | --- | --- |
| [`ordered_race_control.c`](false-positives/ordered_race_control.c) | C + Rust FFI | Cross-language reads/writes are properly synchronized by happens-before ordering | 0 findings |
| [`disjoint_bytes_race_control.c`](false-positives/disjoint_bytes_race_control.c) | C + Rust FFI | C and Rust threads concurrently access disjoint byte ranges of one shared allocation | 0 findings |
| [`mutex_ordered_race_ffi.rs`](false-positives/mutex_ordered_race_ffi.rs) | Rust + C FFI | Cross-language accesses to shared storage are properly ordered by a shared mutex | 0 findings |
| [`handoff_history_control.rs`](false-positives/handoff_history_control.rs) | Rust + C FFI | Clean cross-thread heap ownership handoff across FFI without stale accesses | 0 findings |
| [`historical_lock_inversion.c`](false-positives/historical_lock_inversion.c) | C + Rust FFI | Acquires locks in AB order and later in BA order sequentially—no simultaneous wait cycle occurs | 0 findings |
| [`recursive_lock_balanced.c`](false-positives/recursive_lock_balanced.c) | C + Rust FFI | Balanced nested recursive mutex lock/unlock pairs across FFI | 0 findings |
| [`mutex_transition_control.c`](false-positives/mutex_transition_control.c) | C + Rust FFI | Valid mutex destroy, re-initialization, and reuse lifecycle across FFI | 0 findings |
| [`heap_generation_reuse.c`](false-positives/heap_generation_reuse.c) | C + Rust FFI | Valid sequential `malloc`, `calloc`, and `realloc` generations that may reuse the same address | 0 findings |
| [`failed_realloc_still_live.rs`](false-positives/failed_realloc_still_live.rs) | Rust + C FFI | A failed `realloc` leaves the original allocation live, readable, and validly freed afterward | 0 findings |
| [`null_release_control.rs`](false-positives/null_release_control.rs) | Rust + C FFI | `free(NULL)` across FFI is a defined no-op and must not report an invalid free | 0 findings |

```sh
wl examples/false-positives/historical_lock_inversion.c --no-open
```

---

## Run All 50 Examples (Headless Check)

```sh
for f in examples/*/*.c examples/*/*.rs; do
  echo "=== $f ==="
  wl "$f" --no-open --deadline 6 2>&1 | grep -E "finding,|Automatic review:"
done
```
