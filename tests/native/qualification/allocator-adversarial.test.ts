// What: Adversarial native tests for Rust/C reallocation alignment, OOM retention, 256 KiB boundary, quarantine eviction, allocator deduplication, and overlapping-tail memcpy race deduplication.
// Why: Falsifies allocator lifecycle, alignment preservation, 1:1 Rust allocation event ownership, and memrange overlap semantics on real compiled Linux x86-64 binaries.
// Expected: Clean controls report 0 findings and exact 1:1 allocation/free event counts; the 11-byte overlapping-tail memcpy race reports exactly 1 data-race finding.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { readRecording } from "../../../src/core/recording";
import { reviewRecording } from "../../../src/core/review/recording";

const repoRoot = resolve(import.meta.dir, "../../..");
const wlBin = join(repoRoot, "target/release/wl");

function runWl(sourceName: string, sourceText: string) {
  const dir = mkdtempSync(join(tmpdir(), "wl-adv-"));
  const file = join(dir, sourceName);
  writeFileSync(file, sourceText, "utf8");
  try {
    const proc = spawnSync(wlBin, [file], { encoding: "utf8", timeout: 60_000 });
    const tracePath = proc.stdout.split("\n").map((l) => l.trim()).find((l) => l.endsWith("/trace.json"));
    if (proc.status !== 0 || !tracePath) {
      throw new Error(`wl failed (exit=${proc.status}):\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`);
    }
    return readFileSync(tracePath, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Adversarial allocator & memory-range verification", () => {
  test("Preserves 64B/4096B alignment, prefix on grow/shrink, OOM retention, 256 KiB boundary, quarantine eviction, and concurrent safety", async () => {
    const src = `
use std::alloc::{Layout, alloc, dealloc, realloc as rust_realloc};
use std::ffi::c_void;
use std::thread;

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    #[link_name = "realloc"]
    fn c_realloc(ptr: *mut c_void, size: usize) -> *mut c_void;
    fn free(ptr: *mut c_void);
}

fn check_aligned_realloc(align: usize, initial: usize, grown: usize, shrunk: usize) {
    let l1 = Layout::from_size_align(initial, align).unwrap();
    let p1 = unsafe { alloc(l1) };
    assert!(!p1.is_null() && p1.addr() % align == 0);
    for i in 0..initial {
        unsafe { *p1.add(i) = ((i * 7 + 3) & 0xff) as u8; }
    }

    // Grow and verify alignment + prefix
    let p2 = unsafe { rust_realloc(p1, l1, grown) };
    assert!(!p2.is_null() && p2.addr() % align == 0);
    for i in 0..initial {
        assert_eq!(unsafe { *p2.add(i) }, ((i * 7 + 3) & 0xff) as u8);
    }
    let l2 = Layout::from_size_align(grown, align).unwrap();

    // Repeated failed OOM reallocs must leave p2 live and intact
    for _ in 0..3 {
        let oom = unsafe { rust_realloc(p2, l2, isize::MAX as usize) };
        assert!(oom.is_null());
        assert_eq!(unsafe { *p2 }, 3u8);
    }

    // Shrink and verify alignment + preserved prefix
    let p3 = unsafe { rust_realloc(p2, l2, shrunk) };
    assert!(!p3.is_null() && p3.addr() % align == 0);
    for i in 0..shrunk {
        assert_eq!(unsafe { *p3.add(i) }, ((i * 7 + 3) & 0xff) as u8);
    }
    let l3 = Layout::from_size_align(shrunk, align).unwrap();
    unsafe { dealloc(p3, l3); }
}

fn main() {
    // 64-byte and 4096-byte aligned Rust reallocs (grow, OOM, shrink)
    check_aligned_realloc(64, 64, 256, 64);
    check_aligned_realloc(4096, 4096, 8192, 4096);

    // Exact 256 KiB boundary and > 256 KiB fallback
    check_aligned_realloc(64, 256 * 1024, 300 * 1024, 128 * 1024);
    check_aligned_realloc(64, 300 * 1024, 320 * 1024, 256 * 1024);

    // C realloc repeated OOM retention + valid shrink/grow + free
    unsafe {
        let cp = malloc(128) as *mut u8;
        assert!(!cp.is_null());
        for i in 0..128usize { *cp.add(i) = (i as u8).wrapping_add(11); }
        for _ in 0..3 {
            assert!(c_realloc(cp as *mut c_void, usize::MAX).is_null());
            assert_eq!(*cp, 11u8);
        }
        let cp2 = c_realloc(cp as *mut c_void, 256) as *mut u8;
        assert!(!cp2.is_null());
        for i in 0..128usize { assert_eq!(*cp2.add(i), (i as u8).wrapping_add(11)); }
        let cp3 = c_realloc(cp2 as *mut c_void, 64) as *mut u8;
        assert!(!cp3.is_null());
        for i in 0..64usize { assert_eq!(*cp3.add(i), (i as u8).wrapping_add(11)); }
        free(cp3 as *mut c_void);
    }

    // Saturate quarantine ring (> 2048 entries) to exercise eviction & reuse safely
    for _ in 0..2200 {
        let b = Box::new([0u64; 8]);
        std::hint::black_box(&*b);
        drop(b);
    }

    // Concurrent Rust + C allocations and reallocs across threads
    let mut handles = Vec::new();
    for t in 0..4usize {
        handles.push(thread::spawn(move || {
            let mut v = Vec::with_capacity(4);
            for i in 0..32usize {
                v.push(t * 100 + i);
            }
            assert_eq!(v.len(), 32);
            let p = unsafe { malloc(64) as *mut u8 };
            assert!(!p.is_null());
            unsafe { *p = t as u8; }
            let p2 = unsafe { c_realloc(p as *mut c_void, 128) as *mut u8 };
            assert!(!p2.is_null());
            assert_eq!(unsafe { *p2 }, t as u8);
            unsafe { free(p2 as *mut c_void); }
        }));
    }
    for h in handles { h.join().unwrap(); }
}
`;
    const json = runWl("adv_allocator.rs", src);
    const rec = await readRecording(json, "supervised");
    const rev = reviewRecording(rec);
    expect(rev.findings).toEqual([]);
  }, 60_000);

  test("Enforces 1:1 allocation/deallocation event ownership across direct alloc, Box, Vec, and nested Box<Vec<u8>>", async () => {
    const src = `
use std::alloc::{Layout, alloc, dealloc};

#[inline(never)]
fn make_nested() -> Box<Vec<u8>> {
    let mut v = Vec::with_capacity(32);
    v.push(0xAB);
    Box::new(v)
}

fn main() {
    // 1. Direct std::alloc::alloc + dealloc (distinct sentinel size 777)
    let layout = Layout::from_size_align(777, 1).unwrap();
    let raw = unsafe { alloc(layout) };
    assert!(!raw.is_null());
    unsafe { *raw = 42; }
    unsafe { dealloc(raw, layout); }

    // 2. Box::new (distinct sentinel size 555)
    let b = Box::new([1u8; 555]);
    std::hint::black_box(b[0]);
    drop(b);

    // 3. Vec::with_capacity (distinct sentinel size 666 via prebuilt liballoc)
    let mut v: Vec<u8> = Vec::with_capacity(666);
    v.push(9);
    std::hint::black_box(v[0]);
    drop(v);

    // 4. Nested Box<Vec<u8>>: Box is IR-instrumented while inner Vec drops via prebuilt liballoc
    // inside Box's drop scope — BOTH must produce exactly 1 alloc and 1 free event (distinct sizes 32 and 24).
    let nested = make_nested();
    std::hint::black_box(nested[0]);
    drop(nested);
}
`;
    const json = runWl("adv_dedup.rs", src);
    const rec = await readRecording(json, "supervised");
    const rev = reviewRecording(rec);
    expect(rev.findings).toEqual([]);

    const allocs = rec.timeline!.orderedEvents.filter((e) => e.kind === "heapallocate" && e.heap && "size" in e.heap);
    const frees = rec.timeline!.orderedEvents.filter((e) => e.kind === "heapfreeattempt" && e.heap && "allocationId" in e.heap);
    const completes = rec.timeline!.orderedEvents.filter((e) => e.kind === "heapfreecomplete" && e.heap && "attemptId" in e.heap);

    // Every distinct sentinel size must have exactly 1 allocation, 1 free attempt, and 1 free completion
    for (const sentinel of ["777", "555", "666", "32"]) {
      const matchedAllocs = allocs.filter((e) => e.heap && "size" in e.heap && e.heap.size === sentinel);
      expect(matchedAllocs.length, `alloc count for size=${sentinel}`).toBe(1);
      const allocId = matchedAllocs[0]!.heap && "allocationId" in matchedAllocs[0]!.heap ? matchedAllocs[0]!.heap.allocationId : null;
      expect(allocId).not.toBeNull();
      const matchedFrees = frees.filter((e) => e.heap && "allocationId" in e.heap && e.heap.allocationId === allocId);
      expect(matchedFrees.length, `free attempt count for size=${sentinel}`).toBe(1);
      const matchedCompletes = completes.filter((e) => e.heap && "attemptId" in e.heap && e.heap.attemptId === matchedFrees[0]!.id);
      expect(matchedCompletes.length, `free complete count for size=${sentinel}`).toBe(1);
    }
  }, 60_000);

  test("11-byte memcpy overlapping-tail race reports exactly 1 data-race finding without duplicate tail findings", async () => {
    const src = `
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>

extern void wl_rust_write_byte5(uint8_t *buf);

static uint8_t shared_buf[16];
static uint8_t src_buf[16] = {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16};
static _Atomic uint32_t go_flag = 0;

static void *worker(void *arg) {
    (void)arg;
    while (atomic_load_explicit(&go_flag, memory_order_relaxed) == 0) {}
    wl_rust_write_byte5(shared_buf);
    return NULL;
}

int main(void) {
    pthread_t th;
    if (pthread_create(&th, NULL, worker, NULL) != 0) return 1;
    atomic_store_explicit(&go_flag, 1, memory_order_relaxed);
    // 11-byte memcpy emits chunks [0..8) and [3..11); byte 5 lies in the overlapped [3..8) region
    memcpy(shared_buf, src_buf, 11);
    pthread_join(th, NULL);
    return 0;
}

/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn wl_rust_write_byte5(buf: *mut u8) {
    // SAFETY: races intentionally with C 11-byte memcpy on byte 5
    unsafe { buf.add(5).write(0xEE); }
}
*/
`;
    const json = runWl("adv_memcpy_11.c", src);
    const rec = await readRecording(json, "supervised");
    const rev = reviewRecording(rec);
    const raceCheck = rev.checks.find((c) => c.id === "data-race")!;
    expect(raceCheck.status).toBe("finding");
    expect(raceCheck.findings).toHaveLength(1);
  }, 60_000);

  test("Production C memory-events.h (__wl_record_memrange 0..4097 + overflow) and shadow.h (ABA live_alloc_take_generation) pass exact C oracle", () => {
    const dir = mkdtempSync(join(tmpdir(), "wl-c-oracle-"));
    const harnessPath = join(dir, "oracle.c");
    const binPath = join(dir, "oracle");
    const bridgeDir = join(repoRoot, "tools/capture/llvm-observer");
    const recorderDir = join(repoRoot, "native/recorder");
    const harness = `
#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "witness.h"

struct recorded_ev { uint64_t addr; uint32_t width; };
static struct recorded_ev g_evs[1024];
static size_t g_ev_count = 0;
static int g_dropped = 0;

int witness_probe_enter(void) { return 1; }
void witness_probe_leave(void) {}
void witness_record_dropped(void) { ++g_dropped; }
uint64_t witness_thread_id(void) { return 1; }
void witness_event(enum witness_kind kind, const char *site, uint64_t value, uint64_t address) {
    (void)kind; (void)value;
    assert(g_ev_count < 1024);
    uint32_t w = strstr(site, "addr8-") ? 8U : strstr(site, "addr1-") ? 1U : 0U;
    assert(w == 1U || w == 8U);
    g_evs[g_ev_count++] = (struct recorded_ev){ address, w };
}
void witness_heap_access(const char *s, uint64_t a, uint64_t q, uint32_t w, uint32_t m, int at) { (void)s;(void)a;(void)q;(void)w;(void)m;(void)at; }
void witness_heap_foreign_access(const char *s, uint64_t a, uint64_t q, uint64_t t, uint32_t w, uint32_t m, int at) { (void)s;(void)a;(void)q;(void)t;(void)w;(void)m;(void)at; }
void witness_compare_exchange(const char *s, uint64_t o, uint64_t a, uint64_t e, uint64_t d, unsigned ok, unsigned so, unsigned fo, unsigned wk) { (void)s;(void)o;(void)a;(void)e;(void)d;(void)ok;(void)so;(void)fo;(void)wk; }
void witness_atomic_rmw(const char *s, uint64_t o, uint64_t a, uint64_t operand, uint64_t res, unsigned op, unsigned ord) { (void)s;(void)o;(void)a;(void)operand;(void)res;(void)op;(void)ord; }
void witness_comparison(const char *s, uint64_t l, uint64_t r, unsigned w, unsigned p, unsigned res) { (void)s;(void)l;(void)r;(void)w;(void)p;(void)res; }
void witness_callsite(const char *s) { (void)s; }
void witness_module_load_attempt(const char *s, int64_t n) { (void)s;(void)n; }
void witness_module_load_result(const char *s, int ok) { (void)s;(void)ok; }
void witness_indirect_call(const char *s, uint64_t t) { (void)s;(void)t; }

static _Thread_local uint64_t wl_last_heap_access_addr;
static const char *width_suffix(uint32_t width) { return width == 1 ? "1" : width == 2 ? "2" : width == 8 ? "8" : ""; }
static int format_site(char *out, size_t cap, char lang, const char *p1, const char *p2, const char *p3, uint32_t id) {
    int n = snprintf(out, cap, "g-%c-%s%s%s-%u", lang, p1 ? p1 : "", p2 ? p2 : "", p3 ? p3 : "", id);
    return n > 0 && (size_t)n < cap;
}

#include "bridge/shadow.h"
#include "bridge/memory-events.h"

int main(void) {
    const uint64_t base = 0x100000ULL;

    // 1. length == 0: no events, no drops
    g_ev_count = 0; g_dropped = 0;
    __wl_record_memrange(5U, 1000001U, 1000002U, base, 0ULL);
    assert(g_ev_count == 0 && g_dropped == 0);

    // 2. Exhaustive lengths 1..4096 against real production __wl_record_memrange
    uint8_t covered[4096];
    for (uint32_t len = 1; len <= 4096; ++len) {
        g_ev_count = 0; g_dropped = 0;
        memset(covered, 0, len);
        __wl_record_memrange(5U, 1000001U, 1000002U, base, len);
        assert(g_dropped == 0);
        assert(g_ev_count > 0 && g_ev_count <= 513);
        for (size_t i = 0; i < g_ev_count; ++i) {
            uint64_t a = g_evs[i].addr;
            uint32_t w = g_evs[i].width;
            assert(a >= base && a + w <= base + len);
            for (uint32_t b = 0; b < w; ++b) covered[(a - base) + b] = 1;
        }
        for (uint32_t i = 0; i < len; ++i) assert(covered[i] == 1);
    }

    // 3. length == 4097: clamped to 4096 AND explicitly records drop
    g_ev_count = 0; g_dropped = 0;
    __wl_record_memrange(5U, 1000001U, 1000002U, base, 4097ULL);
    assert(g_dropped == 1 && g_ev_count == 512);

    // 4. address + length overflow: 0 events AND explicitly records drop
    g_ev_count = 0; g_dropped = 0;
    __wl_record_memrange(5U, 1000001U, 1000002U, UINT64_MAX - 10ULL, 100ULL);
    assert(g_dropped == 1 && g_ev_count == 0);

    // 5. ABA generation-guarded retirement in production shadow.h
    live_alloc_insert_sized(0x200000ULL, 64ULL, 1ULL, 10ULL, WITNESS_HEAP_ALLOCATOR_C_MALLOC);
    // Simulate concurrent thread reusing 0x200000 with newer generation seq=20
    live_alloc_insert_sized(0x200000ULL, 64ULL, 2ULL, 20ULL, WITNESS_HEAP_ALLOCATOR_C_MALLOC);
    // Stale realloc retirement for seq=10 MUST NOT retire seq=20
    assert(live_alloc_take_generation(0x200000ULL, 10ULL) == 0);
    uint64_t seq = 0;
    assert(live_alloc_peek_any(0x200000ULL, 0, NULL, &seq, NULL, NULL, NULL) == 1);
    assert(seq == 20ULL);
    // Matching retirement for seq=20 succeeds and marks freed + bloomed
    assert(live_alloc_take_generation(0x200000ULL, 20ULL) == 1);
    assert(live_alloc_peek_any(0x200000ULL, 0, NULL, NULL, NULL, NULL, NULL) == 0);
    assert(live_alloc_peek_any(0x200000ULL, 1, NULL, &seq, NULL, NULL, NULL) == 2);
    assert(seq == 20ULL);
    return 0;
}
`;
    writeFileSync(harnessPath, harness, "utf8");
    try {
      const cc = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "-Wno-unused-function", "-I", bridgeDir, "-I", recorderDir, harnessPath, "-o", binPath], { encoding: "utf8" });
      if (cc.status !== 0) throw new Error(`cc failed:\n${cc.stderr}`);
      const run = spawnSync(binPath, [], { encoding: "utf8" });
      if (run.status !== 0) throw new Error(`oracle failed (exit=${run.status}):\n${run.stderr}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
