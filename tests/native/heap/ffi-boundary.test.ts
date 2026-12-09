// What: Tests FFI pointer provenance boundaries and Rust/C allocation ownership.
// Why: Exercises compiled C/Rust binaries and observer hooks across FFI borders to catch ABI, escape, or interposition regressions.
// Expected: Borrowed C/Rust pointers retain provenance; escaping or interposed allocations fail closed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heapChecks } from "../../../src/core/heap/recorded/checks";
import { isWrappedHeapSite } from "../../../src/core/trace/site-id";
import { captureObserved, strictSource } from "../../fixtures/tools/observer/capture";

describe("Heap FFI boundary", () => {
  const cEntry = `#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
extern uint32_t foreign_update(uint8_t *value);
int main(void) {
  uint8_t *value = malloc(1);
  if (!value) return 2;
  *value = 3;
  uint32_t observed = foreign_update(value);
  int valid = observed == 7 && *value == 7;
  free(value);
  puts(valid ? "ffi=7" : "ffi=unexpected");
  return valid ? 0 : 1;
}
/*
#[unsafe(no_mangle)]
pub unsafe extern "C" fn foreign_update(value: *mut u8) -> u32 {
    unsafe {
        *value += 4;
        (*value) as u32
    }
}
*/
`;

  const rustEntry = `use core::ffi::c_void;
unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(value: *mut c_void);
    fn foreign_update(value: *mut u8) -> u32;
}
fn main() {
    unsafe {
        let value = malloc(1).cast::<u8>();
        if value.is_null() { std::process::exit(2); }
        *value = 3;
        let observed = foreign_update(value);
        let valid = observed == 7 && *value == 7;
        free(value.cast());
        println!("{}", if valid { "ffi=7" } else { "ffi=unexpected" });
        if !valid { std::process::exit(1); }
    }
}
/* C
#include <stdint.h>
uint32_t foreign_update(uint8_t *value) {
    *value += 4;
    return *value;
}
END C */
`;

  for (const [name, host, source, foreign] of [
    ["C", "C", cEntry, "rust"],
    ["Rust", "Rust", rustEntry, "c"],
  ] as const) {
    test(`Tracks ${name} to ${foreign} pointer provenance`, async () => {
      await strictSource(source, host);
      const { recording, inventory, stdout, cIR, rustIR } = await captureObserved(source, {}, {}, { retainCIr: true });
      expect(stdout).toBe("ffi=7\n");
      const senderIR = host === "C" ? cIR : rustIR?.observed;
      const receiverIR = host === "C" ? rustIR?.observed : cIR;
      expect(senderIR).toMatch(/call i32 @__wl_heap_borrow_foreign_update\(ptr [^,]+, i64 /);
      expect(senderIR).toContain("call i32 @__wl_heap_transfer_same(");
      expect(receiverIR).toMatch(/define hidden i32 @__wl_heap_borrow_foreign_update\(ptr [^,]+, i64 /);
      if (!recording.timeline || !recording.native?.envelope.rawChannels) throw new Error("Expected native evidence");
      const trace = recording.timeline;
      const allocations = trace.orderedEvents.filter((event) => event.kind === "heapallocate" && !isWrappedHeapSite(event.siteId));
      const releases = trace.orderedEvents.filter((event) => event.kind === "heapfreeattempt" && !isWrappedHeapSite(event.siteId));
      const completions = trace.orderedEvents.filter((event) => event.kind === "heapfreecomplete" && !isWrappedHeapSite(event.siteId));
      expect(allocations).toHaveLength(1);
      expect(releases).toHaveLength(1);
      expect(completions).toHaveLength(1);
      const allocation = allocations[0]!;
      if (!allocation.heap || !("size" in allocation.heap)) throw new Error("Expected allocation evidence");
      const address = allocation.heap.address;
      expect(allocation.heap).toMatchObject({ allocationId: allocation.id, size: "1", allocator: "c-malloc" });
      expect(releases[0]?.heap).toMatchObject({ address, allocationId: allocation.id });
      const accesses = trace.orderedEvents.filter((event) => event.kind === "heapaccess");
      expect(accesses).toHaveLength(5);
      expect(accesses.every((event) => event.threadId === allocation.threadId && event.heap &&
        "allocationId" in event.heap && event.heap.allocationId === allocation.id)).toBe(true);
      expect(accesses.filter((event) => trace.bundle.siteMap.find((site) => site.id === event.siteId)?.language === foreign)).toHaveLength(3);
      expect(inventory.skipped.filter((item) => item.operation === "heap-access" && item.reason === "unsupported-provenance")).toEqual([]);
      const checks = heapChecks(trace, recording.native.envelope.rawChannels);
      expect(checks["heap-use-after-free"]!.evaluatedOccurrences).toBe(5);
      expect(checks["double-free"]!.evaluatedOccurrences).toBeGreaterThanOrEqual(1);
      expect(checks["invalid-free"]!.evaluatedOccurrences).toBeGreaterThanOrEqual(1);
      expect(checks["double-free"]!.findings).toEqual([]);
      expect(checks["invalid-free"]!.findings).toEqual([]);
    }, 120_000);
  }

  test("Withholds escaping C call", async () => {
    const changed = cEntry.replace("#[unsafe(no_mangle)]", "static mut SAVED: *mut u8 = core::ptr::null_mut();\n#[unsafe(no_mangle)]")
      .replace("        *value += 4;", "        SAVED = value;\n        let _ = SAVED;\n        *value += 4;");
    await strictSource(changed, "C");
    const { recording, inventory, stdout } = await captureObserved(changed);
    expect(stdout).toBe("ffi=7\n");
    if (!recording.timeline) throw new Error("Expected native evidence");
    const accesses = recording.timeline.orderedEvents.filter((event) => event.kind === "heapaccess");
    expect(accesses.map(({ heap }) => heap)).toMatchObject([{ mode: "write" }]);
    expect(recording.timeline.orderedEvents.find((event) => event.kind === "heapfreeattempt")?.heap).toMatchObject({ allocator: "c-malloc" });
    expect(inventory.skipped).toContainEqual(expect.objectContaining({ operation: "heap-access", reason: "unsupported-provenance" }));
  }, 120_000);

  test("Keeps reentrant calls unpaired", async () => {
    const changed = cEntry.replace("int main(void) {", `static uint8_t other = 1;
static int entered;
void reenter(void) {
  if (!entered) {
    entered = 1;
    (void)foreign_update(&other);
  }
}
int main(void) {`)
      .replace("int valid = observed == 7 && *value == 7;", "int valid = observed == 7 && *value == 7 && entered == 1 && other == 5;")
      .replace("#[unsafe(no_mangle)]", "unsafe extern \"C\" { fn reenter(); }\n#[unsafe(no_mangle)]")
      .replace("        *value += 4;", "        reenter();\n        *value += 4;");
    await strictSource(changed, "C");
    const { recording, stdout } = await captureObserved(changed);
    expect(stdout).toBe("ffi=7\n");
    if (!recording.timeline) throw new Error("Expected native evidence");
    const events = recording.timeline.orderedEvents;
    const allocation = events.find((event) => event.kind === "heapallocate");
    const accesses = events.filter((event) => event.kind === "heapaccess");
    expect(accesses).toHaveLength(5);
    expect(accesses.every((event) => event.heap && "allocationId" in event.heap && event.heap.allocationId === allocation?.id)).toBe(true);
  }, 120_000);

  test("Withholds an unexpected recorder provider", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-ffi-provider-"));
    try {
      const forwardSrc = join(work, "forward-write.c");
      await writeFile(forwardSrc, "#define _GNU_SOURCE\n#include <sys/syscall.h>\n#include <unistd.h>\n\nssize_t write(int fd, const void *data, size_t count) {\n    return syscall(SYS_write, fd, data, count);\n}\n");
      const library = join(work, "forward-write.so");
      const build = spawnSync("clang", ["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-shared", "-fPIC",
        forwardSrc, "-o", library], { encoding: "utf8", timeout: 30_000 });
      expect(build.status, build.stderr).toBe(0);
      const { recording, stdout } = await captureObserved(cEntry, {}, { LD_PRELOAD: library });
      expect(stdout).toBe("ffi=7\n");
      if (!recording.timeline) throw new Error("Expected native evidence");
      const events = recording.timeline.orderedEvents;
      const allocation = events.find((event) => event.kind === "heapallocate");
      const accesses = events.filter((event) => event.kind === "heapaccess");
      expect(accesses).toHaveLength(2);
      expect(accesses[0]?.heap).toMatchObject({ allocationId: allocation?.id });
      expect(accesses[1]?.heap).toMatchObject({ allocationId: null });
      expect(events.find((event) => event.kind === "heapfreeattempt")?.heap).toMatchObject({ allocator: "c-malloc" });
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 120_000);
});

describe("Heap Rust/C", () => {
  const rustBody = `use core::ffi::c_void;
unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
}
#[unsafe(no_mangle)]
pub extern "C" fn release_memory() {
    unsafe {
        let pointer = malloc(16).cast::<u8>();
        if pointer as usize == 0 { return; }
        *pointer = 17;
        let observed = *pointer;
        free(pointer.cast());
        assert_eq!(observed, 17);
    }
}
`;

  for (const host of ["rust", "c"] as const) test(`Rust allocator ${host}`, async () => {
    const rust = host === "rust" ? `${rustBody}fn main() { release_memory(); }\n` : rustBody;
    const c = "#include <stdlib.h>\nextern void release_memory(void);\nint main(void) { release_memory(); return EXIT_SUCCESS; }\n";
    const source = host === "rust" ? rust : `${c}\n/*\n${rust}\n*/\n`;
    const { recording, inventory, rustIR } = await captureObserved(source);
    if (!recording.timeline || !recording.native || !rustIR) throw new Error("Expected a native timeline");
    const { orderedEvents, bundle } = recording.timeline;
    const allocation = orderedEvents.find(({ kind }) => kind === "heapallocate");
    const release = orderedEvents.find(({ kind }) => kind === "heapfreeattempt");
    const completion = orderedEvents.find(({ kind }) => kind === "heapfreecomplete");
    if (!allocation?.heap || !("size" in allocation.heap)) throw new Error("Expected a C allocator observation");
    expect(allocation.heap).toMatchObject({ size: "16", allocator: "c-malloc" });
    const accesses = orderedEvents.filter(({ kind }) => kind === "heapaccess");
    expect(accesses.map(({ heap }) => heap)).toMatchObject([
      { allocationId: allocation.id, address: allocation.heap.address, widthBytes: 1, mode: "write" },
      { allocationId: allocation.id, address: allocation.heap.address, widthBytes: 1, mode: "read" },
    ]);
    expect(release?.heap).toMatchObject({ allocationId: allocation.id, address: allocation.heap.address, allocator: "c-malloc" });
    expect(completion?.heap).toMatchObject({ attemptId: release?.id });
    expect(allocation.siteId).toMatch(/^g-r-heap-alloc-/);
    expect(bundle.coverage.eventKinds).toEqual(expect.arrayContaining(["heapallocate", "heapaccess", "heapfreeattempt", "heapfreecomplete"]));
    expect(inventory.sites.some((site) => site.language === "rust" && site.kind === "heapallocate")).toBe(true);
  }, 120_000);

  test("Tracks pure null checks and withholds nested pointer escape", async () => {
    const pureSource = `${rustBody.replace("pointer as usize == 0", "pointer.is_null()")}fn main() { release_memory(); }\n`;
    const pure = await captureObserved(pureSource);
    const pureAlloc = pure.recording.timeline?.orderedEvents.find(({ kind }) => kind === "heapallocate");
    expect(pure.recording.timeline?.orderedEvents.filter(({ kind }) => kind === "heapaccess").map(({ heap }) => heap)).toMatchObject([
      { allocationId: pureAlloc?.id, widthBytes: 1, mode: "write" },
      { allocationId: pureAlloc?.id, widthBytes: 1, mode: "read" },
    ]);
    expect(pure.inventory.skipped.filter((item) => item.operation === "heap-access" && item.reason === "unsupported-provenance")).toEqual([]);

    const helper = `use core::sync::atomic::{AtomicPtr, Ordering};
static LEAK: AtomicPtr<u8> = AtomicPtr::new(core::ptr::null_mut());
#[inline(never)] fn stash(pointer: *mut u8) { LEAK.store(pointer, Ordering::Relaxed); }
#[inline(never)] fn check_empty(pointer: *mut u8) -> bool { stash(pointer); pointer as usize == 0 }
`;
    const escaped = await captureObserved(`${helper}${rustBody.replace("pointer as usize == 0", "check_empty(pointer)")}fn main() { release_memory(); }\n`);
    expect(escaped.inventory.skipped).toContainEqual(expect.objectContaining({ operation: "heap-access", reason: "unsupported-provenance" }));
    expect(escaped.recording.timeline?.orderedEvents.filter(({ kind }) => kind === "heapaccess")).toEqual([]);
    expect(escaped.recording.timeline?.orderedEvents.find(({ kind }) => kind === "heapfreeattempt")?.heap).toMatchObject({ allocator: "c-malloc" });
  }, 120_000);

  test("Rejects Rust allocator interposition", async () => {
    const work = await mkdtemp(join(tmpdir(), "witness-rust-interposition-"));
    try {
      const input = join(work, "allocator.c");
      const library = join(work, "allocator.so");
      await writeFile(input, `#include <stdlib.h>
extern void *__libc_malloc(size_t);
extern void __libc_free(void *);
void *malloc(size_t size) { return __libc_malloc(size); }
void free(void *pointer) { __libc_free(pointer); }
`);
      const build = spawnSync("clang", ["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-fPIC", "-shared", input, "-o", library],
        { encoding: "utf8", timeout: 30_000 });
      expect(build.status, build.stderr).toBe(0);
      const { recording } = await captureObserved(`${rustBody}fn main() { release_memory(); }\n`, {}, { LD_PRELOAD: library });
      if (!recording.timeline) throw new Error("Expected a native timeline");
      const events = recording.timeline.orderedEvents;
      expect(events.find(({ kind }) => kind === "heapallocate")?.heap).toMatchObject({ allocator: null });
      expect(events.filter(({ kind }) => kind === "heapaccess").map(({ heap }) => heap)).toMatchObject([
        { allocationId: null }, { allocationId: null },
      ]);
      expect(events.find(({ kind }) => kind === "heapfreeattempt")?.heap).toMatchObject({ allocationId: null, allocator: null });
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 120_000);

  test("Records Rust null release", async () => {
    const source = `use core::ffi::c_void;
unsafe extern "C" { fn free(pointer: *mut c_void); }
fn main() { unsafe { free(core::ptr::null_mut()); } }
`;
    const { recording } = await captureObserved(source);
    if (!recording.timeline) throw new Error("Expected a native timeline");
    expect(recording.timeline.orderedEvents.find(({ kind }) => kind === "heapfreeattempt")?.heap)
      .toMatchObject({ address: "0", allocationId: null, allocator: "c-malloc" });
    expect(recording.timeline.orderedEvents.filter(({ kind }) => kind === "heapallocate")).toEqual([]);
  }, 120_000);
});
