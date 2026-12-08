# WitnessLane Examples

A curated showcase of **50 self-contained C, Rust, and mixed C/Rust FFI programs** covering all six WitnessLane checks (**40 defect cases**) plus a **10-case false-positive control suite**. Every defect file triggers its exact expected finding natively with a single `wl` command, and every false-positive control reports **zero findings**.

## Quick Start

Run any file directly with `wl` to compile, execute once under native observation, print the verdict, and open the interactive recording in the browser viewer:

```sh
wl examples/data-race/cross_language_write.c
wl examples/deadlock/rust_std_three_way_ffi.rs
wl examples/use-after-free/cross_ffi_c_alloc_rust_read.rs
wl examples/false-positives/atomic_rel_acq_rust.rs
```

Add `--no-open` for headless/CLI-only output, or `--verbose` to inspect per-check coverage details:

```sh
wl examples/deadlock/c_high_churn_deadlock.c --no-open
```

> **Single-file mixed C/Rust format:** Programs marked **C + Rust FFI** embed the companion unit inside a `// Rust code /* ... */` or `// C code /* ... */` comment block so `wl` compiles and links both languages into one native executable automatically.

## Overview

| Folder | Check / Purpose | Cases | Expected Result |
| --- | --- | ---: | --- |
| [`data-race/`](data-race/) | Unsynchronized concurrent memory accesses | 8 | `Data race: finding` |
| [`deadlock/`](deadlock/) | Live circular mutex wait cycles | 8 | `Mutex deadlock: finding` |
| [`mutex-misuse/`](mutex-misuse/) | Invalid mutex protocol operations | 6 | `Invalid mutex operation: finding` |
| [`use-after-free/`](use-after-free/) | Reads/writes after a heap allocation is freed | 8 | `Use after free: finding` |
| [`double-free/`](double-free/) | Releasing the same heap generation twice | 5 | `Double free: finding` |
| [`invalid-free/`](invalid-free/) | Freeing interior or out-of-bounds pointers | 5 | `Invalid free: finding` |
| [`false-positives/`](false-positives/) | Tricky bug-free concurrent & heap programs | 10 | **0 findings** |
| **Total** | **All 6 checks + false-positive controls** | **50** | **40/40 detected · 0/10 FP** |

---

## 1. Data Races (`data-race/` — 8 cases)

Concurrent unsynchronized memory accesses across threads—including cross-language FFI writes, partial byte overlaps, `memcpy` ranges, floating-point struct fields, missing locks on one side, and Rust `UnsafeCell` / `static mut` races.

| File | Mode | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`cross_language_write.c`](data-race/cross_language_write.c) | C + Rust FFI | C and Rust threads concurrently write the same shared scalar after a start barrier | `Data race` |
| [`partial_overlap_ffi.rs`](data-race/partial_overlap_ffi.rs) | C + Rust FFI | Wide Rust write overlaps a narrower C write on shared storage | `Data race` |
| [`read_write_ffi.c`](data-race/read_write_ffi.c) | C + Rust FFI | Concurrent non-atomic read and write on shared storage across FFI | `Data race` |
| [`memcpy_overlap.c`](data-race/memcpy_overlap.c) | C | Two pthreads `memcpy` into overlapping byte slices (`[0..16)` and `[8..24)`) | `Data race` |
| [`struct_double_field.c`](data-race/struct_double_field.c) | C | Concurrent writes to a heap struct's `double` field across two threads | `Data race` |
| [`one_side_locked.c`](data-race/one_side_locked.c) | C | One thread locks `pthread_mutex_t` before writing `shared`; the other forgets to lock | `Data race` |
| [`rust_unsafecell_heap.rs`](data-race/rust_unsafecell_heap.rs) | Rust | Two threads race on a heap-allocated `Arc<Shared(UnsafeCell<u64>)>` | `Data race` |
| [`rust_static_mut.rs`](data-race/rust_static_mut.rs) | Rust | Unsynchronized concurrent read/write on a `static mut COUNTER` | `Data race` |

```sh
wl examples/data-race/cross_language_write.c
```

---

## 2. Mutex Deadlocks (`deadlock/` — 8 cases)

Live circular wait cycles captured while threads are actively blocked—covering `pthread_mutex_t`, Rust `std::sync::Mutex`, cross-FFI mutex calls, function-pointer dispatch, macros, `dyn Trait` objects, decoy try-locks, and 20,000-iteration lock churn before deadlock.

| File | Mode | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`three_way_pthread_ffi.c`](deadlock/three_way_pthread_ffi.c) | C + Rust FFI | 3-thread circular `pthread_mutex_t` deadlock across C and Rust calls | `Mutex deadlock` |
| [`rust_std_three_way_ffi.rs`](deadlock/rust_std_three_way_ffi.rs) | C + Rust FFI | 3-thread `std::sync::Mutex` wait cycle interleaved with C FFI calls | `Mutex deadlock` |
| [`decoy_three_way_ffi.c`](deadlock/decoy_three_way_ffi.c) | C + Rust FFI | 3-thread active deadlock cycle alongside decoy `trylock` activity | `Mutex deadlock` |
| [`mixed_ffi_pthread_cycle.rs`](deadlock/mixed_ffi_pthread_cycle.rs) | C + Rust FFI | Rust threads synchronized by `std::sync::Barrier` deadlock on C `pthread_mutex_t` locks | `Mutex deadlock` |
| [`c_fnptr_deadlock.c`](deadlock/c_fnptr_deadlock.c) | C | AB/BA deadlock where `pthread_mutex_lock` is invoked indirectly via a function pointer | `Mutex deadlock` |
| [`c_high_churn_deadlock.c`](deadlock/c_high_churn_deadlock.c) | C | Two threads perform 20,000 lock/unlock churn iterations before entering an AB/BA deadlock | `Mutex deadlock` |
| [`rust_dyn_trait_deadlock.rs`](deadlock/rust_dyn_trait_deadlock.rs) | Rust | AB/BA `std::sync::Mutex` deadlock routed through `Arc<dyn Locker>` trait objects | `Mutex deadlock` |
| [`rust_macro_deadlock.rs`](deadlock/rust_macro_deadlock.rs) | Rust | AB/BA `std::sync::Mutex` deadlock where lock acquisitions are hidden inside a `macro_rules!` | `Mutex deadlock` |

```sh
wl examples/deadlock/rust_std_three_way_ffi.rs
```

---

## 3. Mutex Misuse (`mutex-misuse/` — 6 cases)

Invalid mutex lifecycle and ownership operations observed directly on the live mutex protocol.

| File | Mode | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`nonowner_unlock_ffi.c`](mutex-misuse/nonowner_unlock_ffi.c) | C + Rust FFI | A non-owner thread unlocks a `PTHREAD_MUTEX_ERRORCHECK` mutex held by `main` (`EPERM`) | `Invalid mutex operation` |
| [`errorcheck_relock_ffi.rs`](mutex-misuse/errorcheck_relock_ffi.rs) | C + Rust FFI | Same thread attempts to relock an already-held `PTHREAD_MUTEX_ERRORCHECK` mutex (`EDEADLK`) | `Invalid mutex operation` |
| [`post_destroy_ffi.rs`](mutex-misuse/post_destroy_ffi.rs) | C + Rust FFI | Mutex operation attempted after `pthread_mutex_destroy` across FFI | `Invalid mutex operation` |
| [`recursive_overunlock_ffi.c`](mutex-misuse/recursive_overunlock_ffi.c) | C + Rust FFI | Extra unbalanced unlock after matching recursive lock/unlock pairs (`EPERM`) | `Invalid mutex operation` |
| [`fnptr_invalid_unlock.c`](mutex-misuse/fnptr_invalid_unlock.c) | C | Non-owner thread unlocks a held mutex indirectly through a function pointer | `Invalid mutex operation` |
| [`cross_thread_post_destroy.c`](mutex-misuse/cross_thread_post_destroy.c) | C | Worker thread destroys a mutex, then `main` attempts to lock it after `pthread_join` | `Invalid mutex operation` |

```sh
wl examples/mutex-misuse/nonowner_unlock_ffi.c
```

---

## 4. Use After Free (`use-after-free/` — 8 cases)

Accesses to freed heap generations—including cross-language ownership handoffs, `realloc` relocation aliases, branch-selected aliases, cross-thread struct pointers, nested structs, function-pointer cleanup callbacks, and Rust raw pointers passed via atomics.

| File | Mode | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`cross_ffi_c_alloc_rust_read.rs`](use-after-free/cross_ffi_c_alloc_rust_read.rs) | C + Rust FFI | C `malloc`s and `free`s a heap buffer while Rust reads the dangling pointer | `Use after free` |
| [`foreign_tail_uaf_ffi.rs`](use-after-free/foreign_tail_uaf_ffi.rs) | C + Rust FFI | Stale foreign read across FFI after allocation release | `Use after free` |
| [`realloc_stale_alias_ffi.c`](use-after-free/realloc_stale_alias_ffi.c) | C + Rust FFI | Read through an old pointer alias after a nonzero `realloc` retires the generation | `Use after free` |
| [`branched_late_uaf_ffi.c`](use-after-free/branched_late_uaf_ffi.c) | C + Rust FFI | Branch-selected local alias read after a volatile prelude and `free()` | `Use after free` |
| [`struct_pthread_uaf.c`](use-after-free/struct_pthread_uaf.c) | C | Worker pthread frees `ctx.b` embedded in a shared struct before `main` reads `*ctx.b` | `Use after free` |
| [`nested_struct_uaf.c`](use-after-free/nested_struct_uaf.c) | C | Helper frees nested `o->inner` heap buffer before `main` reads `o->inner[0]` | `Use after free` |
| [`callback_fnptr_uaf.c`](use-after-free/callback_fnptr_uaf.c) | C | Heap buffer freed via an indirect `free_cb` function pointer before dereference | `Use after free` |
| [`rust_atomic_rawptr_uaf.rs`](use-after-free/rust_atomic_rawptr_uaf.rs) | Rust | `Box::into_raw` address sent via `AtomicUsize`, dropped on a worker, then read in `main` | `Use after free` |

```sh
wl examples/use-after-free/cross_ffi_c_alloc_rust_read.rs
```

---

## 5. Double Free (`double-free/` — 5 cases)

Repeated releases of the same heap allocation generation through aliases, `realloc`-retired pointers, intervening allocations, or pointer-array helpers.

| File | Mode | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`aliased_double_free_c_ffi.c`](double-free/aliased_double_free_c_ffi.c) | C + Rust FFI | Second `free()` on one allocation through a retained local alias (C-entry) | `Double free` |
| [`aliased_double_free_rust_ffi.rs`](double-free/aliased_double_free_rust_ffi.rs) | C + Rust FFI | Second `free()` on one allocation through a retained local alias (Rust-entry) | `Double free` |
| [`realloc_retired_double_free.rs`](double-free/realloc_retired_double_free.rs) | C + Rust FFI | Calling `free()` on a stale pointer already retired by a successful `realloc` | `Double free` |
| [`interleaved_double_free_ffi.c`](double-free/interleaved_double_free_ffi.c) | C + Rust FFI | Second release separated by intervening heap allocations | `Double free` |
| [`array_helper_double_free.c`](double-free/array_helper_double_free.c) | C | Helper `release_slot(slots, 1)` called twice on the same heap slot | `Double free` |

```sh
wl examples/double-free/realloc_retired_double_free.rs
```

---

## 6. Invalid Free (`invalid-free/` — 5 cases)

Attempts to pass non-base addresses (interior struct/array pointers or one-past-the-end pointers) to `free()`.

| File | Mode | What It Demonstrates | Expected Finding |
| --- | --- | --- | --- |
| [`interior_struct_field.c`](invalid-free/interior_struct_field.c) | C | Passing an interior array element pointer (`&b.data[3]`) to `free()` via a helper | `Invalid free` |
| [`interior_pointer_c_ffi.c`](invalid-free/interior_pointer_c_ffi.c) | C + Rust FFI | Freeing a dynamically offset interior pointer derived across FFI (C-entry) | `Invalid free` |
| [`interior_pointer_rust_ffi.rs`](invalid-free/interior_pointer_rust_ffi.rs) | C + Rust FFI | Freeing a dynamically offset interior pointer derived across FFI (Rust-entry) | `Invalid free` |
| [`one_past_end_c_ffi.c`](invalid-free/one_past_end_c_ffi.c) | C + Rust FFI | Freeing a legal one-past-the-end pointer instead of the allocation base (C-entry) | `Invalid free` |
| [`one_past_end_rust_ffi.rs`](invalid-free/one_past_end_rust_ffi.rs) | C + Rust FFI | Freeing a legal one-past-the-end pointer instead of the allocation base (Rust-entry) | `Invalid free` |

```sh
wl examples/invalid-free/interior_struct_field.c
```

---

## 7. False-Positive Controls (`false-positives/` — 10 cases)

All ten programs below are **intentionally bug-free** and exercise tricky concurrency or memory patterns that commonly trigger false alarms in static or heuristic tools. WitnessLane reports **0 findings** on all ten (while honestly reporting partial process-boundary coverage instead of overclaiming full-process proof).

| File | Mode | Why It Is Safe (Must Report 0 Findings) | Expected Result |
| --- | --- | --- | --- |
| [`atomic_rel_acq_c.c`](false-positives/atomic_rel_acq_c.c) | C | Producer initializes heap buffer and publishes via C11 `_Atomic` `Release`/`Acquire` handoff | 0 findings |
| [`atomic_rel_acq_rust.rs`](false-positives/atomic_rel_acq_rust.rs) | Rust | `UnsafeCell` write is ordered before read via `AtomicU32` `Release`/`Acquire` synchronization | 0 findings |
| [`disjoint_struct_memcpy.c`](false-positives/disjoint_struct_memcpy.c) | C | Concurrent threads write disjoint fields (`a` vs `b`) and disjoint `memcpy` slices of one struct | 0 findings |
| [`mutex_ordered_race_ffi.rs`](false-positives/mutex_ordered_race_ffi.rs) | C + Rust FFI | Cross-language accesses to shared storage are properly ordered by a shared mutex | 0 findings |
| [`historical_lock_inversion.c`](false-positives/historical_lock_inversion.c) | C + Rust FFI | Acquires locks in AB order and later in BA order sequentially—no simultaneous wait cycle occurs | 0 findings |
| [`recursive_lock_balanced.c`](false-positives/recursive_lock_balanced.c) | C + Rust FFI | Balanced nested recursive mutex lock/unlock pairs across FFI | 0 findings |
| [`heap_generation_reuse.c`](false-positives/heap_generation_reuse.c) | C + Rust FFI | Valid sequential `malloc`, `calloc`, and `realloc` generations that may reuse the same address | 0 findings |
| [`failed_realloc_still_live.rs`](false-positives/failed_realloc_still_live.rs) | C + Rust FFI | A failed `realloc` leaves the original allocation live, readable, and validly freed afterward | 0 findings |
| [`c_strdup_qsort_free.c`](false-positives/c_strdup_qsort_free.c) | C | Multi-threaded libc `strdup`, `qsort`, and `free` churn on disjoint per-thread buffers | 0 findings |
| [`rust_poisoned_mutex_recovery.rs`](false-positives/rust_poisoned_mutex_recovery.rs) | Rust | A worker panics while holding `Mutex<u32>`, and `main` safely recovers via `into_inner()` | 0 findings |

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
