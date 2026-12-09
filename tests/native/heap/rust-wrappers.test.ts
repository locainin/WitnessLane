// What: Tests Rust global allocation, heap wrapper coverage, and hidden-effect proof rejection.
// Why: Exercises compiled Rust/C binaries and LLVM observer hooks for Rust Box, allocator mismatches, volatile/atomic wrappers, and realloc.
// Expected: Standard allocations and pure wrappers are tracked accurately; allocator/layout mismatches and hidden effects fail closed.

import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilerSiteId } from "../../../src/core/capture/compiler-inventory";
import { matchedNativeHeapEvents } from "../../../src/core/heap/recorded/binding";
import { heapChecks } from "../../../src/core/heap/recorded/checks";
import { type Recording, readRecordingValue } from "../../../src/core/recording/index";
import { reviewRecording } from "../../../src/core/review/recording";
import { canonicalSiteMap, sha256 } from "../../../src/core/trace";
import { captureObserved } from "../../fixtures/tools/observer/capture";
import { command, compileHarness, replaceOnce } from "../../fixtures/tools/observer/probes";

describe("Rust global allocation", () => {
  test("Observes standard Rust Box allocations with layout and zero findings", async () => {
    const source = `use std::hint::black_box;
fn main() {
    let value = Box::new(black_box(42_u64));
    let observed = *value;
    drop(value);
    println!("{observed}");
}
`;
    const { recording, inventory, rustIR, stdout, builds } = await captureObserved(source);
    expect(stdout).toBe("42\n");
    expect(rustIR?.original).toContain("__rust_alloc");
    expect(rustIR?.original).toContain("__rust_dealloc");
    expect(builds.some(({ command: cmd }) => cmd[0] === "ar")).toBe(false);
    expect(inventory.skipped).not.toContainEqual(expect.objectContaining({
      language: "rust", operation: "rust-global-allocator", reason: "unsupported-allocator",
    }));
    if (!recording.timeline) throw new Error("Expected a validated Rust recording");
    const alloc = recording.timeline.orderedEvents.find(({ kind }) => kind === "heapallocate");
    const attempt = recording.timeline.orderedEvents.find(({ kind }) => kind === "heapfreeattempt");
    expect(alloc?.heap).toMatchObject({ allocator: "rust-global", size: "8", layout: { size: "8", alignment: "8" } });
    expect(attempt?.heap).toMatchObject({ allocator: "rust-global", layout: { size: "8", alignment: "8" } });
    const checks = reviewRecording(recording).checks.filter(({ family }) => family === "heap");
    expect(checks).toHaveLength(3);
    for (const check of checks) expect(check.findings).toHaveLength(0);
  }, 120_000);

  test("Detects Rust Box::into_raw freed by C free as allocator-mismatch", async () => {
    const source = `unsafe extern "C" {
    fn free_in_c(ptr: *mut u64);
}
fn main() {
    let raw = Box::into_raw(Box::new(std::hint::black_box(42_u64)));
    unsafe { free_in_c(raw); }
}
/*
#include <stdint.h>
#include <stdlib.h>
void free_in_c(uint64_t *ptr) { free(ptr); }
*/
`;
    const { recording } = await captureObserved(source);
    if (!recording.timeline || !recording.native) throw new Error("Expected validated native recording");
    const invalidFree = heapChecks(recording.timeline, recording.native.envelope.rawChannels, recording.native.envelope)["invalid-free"];
    expect(invalidFree?.status).toBe("finding");
    expect(invalidFree?.findings).toHaveLength(1);
    expect(invalidFree?.findings[0]?.detail).toMatchObject({ kind: "allocation", reasons: ["allocator-mismatch"] });
  }, 120_000);

  test("Detects C malloc freed by Rust Box::from_raw as allocator-mismatch", async () => {
    const source = `#include <stdint.h>
#include <stdlib.h>
extern void drop_in_rust(uint64_t *ptr);
int main(void) {
    uint64_t *p = malloc(sizeof(uint64_t));
    if (!p) return 1;
    *p = 42;
    drop_in_rust(p);
    return 0;
}
/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn drop_in_rust(ptr: *mut u64) {
    let _boxed = unsafe { Box::from_raw(ptr) };
}
*/
`;
    const { recording } = await captureObserved(source);
    if (!recording.timeline || !recording.native) throw new Error("Expected validated native recording");
    const invalidFree = heapChecks(recording.timeline, recording.native.envelope.rawChannels, recording.native.envelope)["invalid-free"];
    expect(invalidFree?.status).toBe("finding");
    expect(invalidFree?.findings).toHaveLength(1);
    expect(invalidFree?.findings[0]?.detail).toMatchObject({ kind: "allocation", reasons: ["allocator-mismatch"] });
  }, 120_000);

  test("Detects Rust layout mismatch when Box::from_raw uses wrong type", async () => {
    const source = `fn main() {
    let raw = Box::into_raw(Box::new(std::hint::black_box(42_u64)));
    let _wrong = unsafe { Box::from_raw(raw as *mut u32) };
}
`;
    const { recording } = await captureObserved(source);
    if (!recording.timeline || !recording.native) throw new Error("Expected validated native recording");
    const invalidFree = heapChecks(recording.timeline, recording.native.envelope.rawChannels, recording.native.envelope)["invalid-free"];
    expect(invalidFree?.status).toBe("finding");
    expect(invalidFree?.findings).toHaveLength(1);
    expect(invalidFree?.findings[0]?.detail).toMatchObject({ kind: "allocation", reasons: ["layout-mismatch"] });
  }, 120_000);

  test("Runs a counting global allocator and marks heap checks incomplete", async () => {
    const source = await readFile("tests/fixtures/native/heap/rust-counting-allocator.rs", "utf8");
    const { recording, inventory, builds, stdout } = await captureObserved(source);
    expect(stdout).toBe("value=42 allocations=1 releases=1\n");
    expect(inventory.skipped).toContainEqual(expect.objectContaining({ operation: "rust-global-allocator", reason: "unsupported-allocator" }));
    expect(builds.some(({ command: cmd }) => cmd[0] === "ar" && cmd[1] === "d")).toBe(true);
    const checks = reviewRecording(recording).checks.filter(({ family }) => family === "heap");
    expect(checks).toHaveLength(3);
    expect(checks.every(({ status }) => status === "incomplete")).toBe(true);
    if (!recording.timeline || !recording.native) throw new Error("Expected native compiler evidence");
    const skipped = recording.timeline.bundle.siteMap.find((site) => site.label === "Unsupported rust-global-allocator");
    expect(skipped).toBeDefined();
    const altered = structuredClone(recording.native.envelope);
    altered.timeline.siteMap = altered.timeline.siteMap.filter(({ id }) => id !== skipped?.id);
    altered.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(altered.timeline.siteMap));
    await expect(readRecordingValue(altered)).rejects.toThrow("Skipped heap site is missing from source map");
  }, 120_000);
});

describe("Rust heap wrapper coverage", () => {
  function rawChannel(recording: Recording) {
    const channel = recording.native?.envelope.rawChannels?.events;
    if (!channel || !channel.text.endsWith("\n")) throw new Error("Expected raw diagnostic events");
    return channel;
  }

  for (const control of [
    { name: "volatile", value: "37", atomic: false, read: /\bload volatile i64\b/g, write: /\bstore volatile i64\b/g },
    { name: "atomic", value: "41", atomic: true, read: /\bload atomic i64\b/g, write: /\bstore atomic i64\b/g },
  ] as const) test(`Tracks Rust ${control.name} heap access`, async () => {
    const source = await readFile(`tests/fixtures/native/heap/rust-${control.name}-wrapper.rs`, "utf8");
    const { recording, inventory, rustIR } = await captureObserved(source);
    if (!recording.timeline || !recording.native || !rustIR) throw new Error("Expected a compiled native recording");
    const trace = recording.timeline;
    for (const operation of [control.read, control.write]) {
      const before = rustIR.original.match(operation)?.length ?? 0;
      expect(before).toBeGreaterThan(0);
      expect(rustIR.observed.match(operation)?.length ?? 0).toBe(before);
    }
    const allocation = trace.orderedEvents.find(({ kind }) => kind === "heapallocate");
    const release = trace.orderedEvents.find(({ kind }) => kind === "heapfreeattempt");
    const completion = trace.orderedEvents.find(({ kind }) => kind === "heapfreecomplete");
    if (!allocation?.heap || !("address" in allocation.heap) || !release?.heap || !("allocationId" in release.heap)) {
      throw new Error("Expected an allocation and release attempt");
    }
    const address = allocation.heap.address;
    expect(release.heap).toMatchObject({ allocationId: allocation.id, address });
    expect(completion?.heap).toMatchObject({ attemptId: release.id });
    const accesses = trace.orderedEvents.filter(({ kind }) => kind === "heapaccess");
    expect(accesses.map(({ heap }) => heap)).toMatchObject([
      { allocationId: allocation.id, address, widthBytes: 8, mode: "write", atomicity: control.atomic ? "atomic" : "non-atomic" },
      { allocationId: allocation.id, address, widthBytes: 8, mode: "read", atomicity: control.atomic ? "atomic" : "non-atomic" },
    ]);
    expect(inventory.skipped.filter(({ operation, reason }) => operation === "heap-access" && reason === "unsupported-provenance")).toEqual([]);
    const scalarSites = new Set(inventory.sites.filter((site) =>
      (site.kind === "valueread" || site.kind === "valuewrite") && site.atomic === control.atomic && site.widthBytes === 8)
      .map(compilerSiteId));
    const scalar = trace.orderedEvents.filter((event) => event.siteId && scalarSites.has(event.siteId) &&
      event.memory?.address === address && event.value === control.value);
    expect(scalar.map(({ kind }) => kind).sort()).toEqual(["valueread", "valuewrite"]);
    const bound = matchedNativeHeapEvents(trace, rawChannel(recording).text);
    for (const event of [allocation, release, completion, ...accesses]) expect(bound.has(event!.id)).toBe(true);
  }, 120_000);

  test("Tracks atomic ordering Release Acquire", async () => {
    const fixture = await readFile("tests/fixtures/native/heap/rust-atomic-wrapper.rs", "utf8");
    const source = fixture.replace("store(41, Ordering::Relaxed)", "store(41, Ordering::Release)")
      .replace("load(Ordering::Relaxed)", "load(Ordering::Acquire)");
    const { recording, inventory } = await captureObserved(source);
    if (!recording.timeline) throw new Error("Expected a native recording");
    const allocation = recording.timeline.orderedEvents.find(({ kind }) => kind === "heapallocate");
    expect(recording.timeline.orderedEvents.filter(({ kind }) => kind === "heapaccess").map(({ heap }) => heap)).toMatchObject([
      { allocationId: allocation?.id, widthBytes: 8, mode: "write", atomicity: "atomic" },
      { allocationId: allocation?.id, widthBytes: 8, mode: "read", atomicity: "atomic" },
    ]);
    const sites = inventory.sites.filter((site) => site.atomic && (site.kind === "valueread" || site.kind === "valuewrite"));
    expect(sites.map((site) => "order" in site ? site.order : undefined)).toEqual(["release", "acquire"]);
  }, 120_000);

  test("Tracks Rust wrapper and C borrow", async () => {
    const fixture = await readFile("tests/fixtures/native/heap/rust-volatile-wrapper.rs", "utf8");
    const rust = fixture.replace("    fn free(pointer: *mut c_void);", "    fn free(pointer: *mut c_void);\n    fn c_peek(pointer: *mut u64) -> u64;")
      .replace("        let observed = core::ptr::read_volatile(pointer);", "        assert_eq!(c_peek(pointer), 37);\n        let observed = core::ptr::read_volatile(pointer);");
    const source = `${rust}\n/* C\n#include <stdint.h>\nuint64_t c_peek(uint64_t *pointer) { return *(volatile uint64_t *)pointer; }\nEND C */\n`;
    const { recording, inventory } = await captureObserved(source);
    if (!recording.timeline) throw new Error("Expected a compiled native recording");
    const events = recording.timeline.orderedEvents;
    const allocation = events.find(({ kind }) => kind === "heapallocate");
    const accesses = events.filter(({ kind }) => kind === "heapaccess");
    expect(accesses.map(({ heap }) => heap)).toMatchObject([
      { allocationId: allocation?.id, widthBytes: 8, mode: "write" },
      { allocationId: allocation?.id, widthBytes: 8, mode: "read" },
      { allocationId: allocation?.id, widthBytes: 8, mode: "read" },
    ]);
    expect(accesses.map(({ siteId }) => recording.timeline!.bundle.siteMap.find(({ id }) => id === siteId)?.language))
      .toEqual(["rust", "c", "rust"]);
    expect(inventory.skipped.filter(({ operation, reason }) => operation === "heap-access" && reason === "unsupported-provenance")).toEqual([]);
  }, 120_000);

  test("Tracks byte wrapper across realloc", async () => {
    const source = `use core::ffi::c_void;
unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn realloc(pointer: *mut c_void, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
}
fn main() {
    unsafe {
        let original = malloc(1).cast::<u8>();
        if original.is_null() { std::process::exit(2); }
        core::ptr::write_volatile(original, 37);
        let resized = realloc(original.cast(), 2).cast::<u8>();
        if resized.is_null() { free(original.cast()); std::process::exit(2); }
        core::ptr::write_volatile(resized, 41);
        let observed = core::ptr::read_volatile(resized);
        free(resized.cast());
        assert_eq!(observed, 41);
    }
}
`;
    const { recording, inventory } = await captureObserved(source);
    if (!recording.timeline) throw new Error("Expected a native recording");
    const events = recording.timeline.orderedEvents;
    const allocations = events.filter(({ kind }) => kind === "heapallocate");
    expect(allocations).toHaveLength(2);
    expect(allocations[0]?.id).not.toBe(allocations[1]?.id);
    expect(events.filter(({ kind }) => kind === "heapaccess").map(({ heap }) => heap)).toMatchObject([
      { allocationId: allocations[0]?.id, widthBytes: 1, mode: "write" },
      { allocationId: allocations[1]?.id, widthBytes: 1, mode: "write" },
      { allocationId: allocations[1]?.id, widthBytes: 1, mode: "read" },
    ]);
    expect(events.filter(({ kind }) => kind === "heapfreeattempt").at(-1)?.heap).toMatchObject({ allocationId: allocations[1]?.id });
    expect(inventory.skipped.filter(({ operation, reason }) => operation === "heap-access" && reason === "unsupported-provenance")).toEqual([]);
  }, 120_000);
});

describe("Rust heap wrapper proof", () => {
  test("Rejects hidden wrapper effects", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-rust-wrapper-proof-"));
    try {
      const source = await readFile("tests/fixtures/native/heap/rust-volatile-wrapper.rs", "utf8");
      const { rustIR } = await captureObserved(source);
      if (!rustIR) throw new Error("Expected Rust compiler IR");
      const base = rustIR.original;
      const load = /^(\s*%_0 = load volatile i64, ptr %src, align 8, !dbg !\d+)$/m;
      const extraRead = replaceOnce(base, load, "  %hidden_read = load i64, ptr %src, align 8\n$1");
      const extraWrite = replaceOnce(base, load, "  store i64 17, ptr %src, align 8\n$1");
      const escaped = replaceOnce(replaceOnce(base, /^; core::ptr::read_volatile::<u64>/m,
        "@heap_proof_slot = internal global ptr null\n\n$&"), load, "  store ptr %src, ptr @heap_proof_slot\n$1");
      const external = replaceOnce(base, /^(define )internal (i64 @[^\s]*read_volatile[^\s]*\()/m, "$1$2");
      const harness = compileHarness(work);
      const input = join(work, "wrapper.ll");
      const results: string[] = [];
      for (const ir of [base, extraRead, extraWrite, escaped, external]) {
        await writeFile(input, ir);
        results.push(command(harness, ["--wrappers", input]).trim());
      }
      expect(results).toEqual(["accepted\naccepted", "accepted\nrejected", "accepted\nrejected", "accepted\nrejected", "accepted\nrejected"]);
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 120_000);
});
