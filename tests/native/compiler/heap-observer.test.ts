// What: Tests heap observation, pipeline, and escape order (Heap observer, Heap pipeline, Heap escape order).
// Why: Exercises real compiled C binaries and LLVM observer hooks for heap allocation, escape analysis, and review validation.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or interposed cases fail closed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { appendFile, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { nativeAccessEvidence } from "../../../src/core/evidence/native-access-context";
import { heapChecks } from "../../../src/core/heap/recorded/checks";
import { readRecording } from "../../../src/core/recording/index";
import { reviewRecording } from "../../../src/core/review/recording";
import { cachedPlugin, compilerTools } from "../../fixtures/tools/observer/cache";
import { captureObserved } from "../../fixtures/tools/observer/capture";

function command(program: string, args: string[], options: { env?: NodeJS.ProcessEnv; output?: string } = {}): string {
  const fd = options.output ? openSync(options.output, "w", 0o600) : undefined;
  try {
    const result = spawnSync(program, args, {
      encoding: "utf8", timeout: 30_000, env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe", fd ?? "ignore"],
    });
    if (result.status !== 0) throw new Error(`${program}: ${result.stderr}`);
    return result.stdout;
  } finally { if (fd !== undefined) closeSync(fd); }
}

describe("Heap observer", () => {
  test("Records allocation lifecycle", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-heap-observer-"));
    try {
      const source = join(work, "source.c");
      const input = join(work, "source.ll");
      const output = join(work, "observed.ll");
      const inventory = join(work, "inventory");
      const executable = join(work, "target");
      const events = join(work, "events");
      await writeFile(source, `#include <stdint.h>\n#include <signal.h>\n#include <stdio.h>\n#include <stdlib.h>\n#include "witness.h"\n__attribute__((noinline)) static void *identity(void *p) { return p; }\nint main(void) {\n  witness_event(WITNESS_THREAD_START, "main", 0, 0);\n  volatile uint64_t *p = malloc(sizeof(*p));\n  if (!p) return 1;\n  p = identity((void *)p);\n  *p = 17;\n  const char *stop = getenv("WL_HEAP_STOP");\n  if (stop && stop[0] == '1') raise(SIGTERM);\n  uint64_t value = *p;\n  free((void *)p);\n  printf("%llu\\n", (unsigned long long)value);\n  witness_event(WITNESS_THREAD_END, "main", 0, 0);\n  return 0;\n}\n`);
      await appendFile(source, `\n__attribute__((noinline)) void receive_pointer(void *p) { (void)p; }\nvoid unavailable(void) { void *p = malloc(8); if (p) { receive_pointer(p); free(p); } }\n`);
      const plugin = await cachedPlugin(compilerTools());
      command("clang", ["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-g", "-O0", "-Xclang", "-disable-llvm-passes", "-I", resolve("native/recorder"),
        "-S", "-emit-llvm", source, "-o", input]);
      command("opt", ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-S", input, "-o", output],
        { env: { ...process.env, WL_OBSERVER_SOURCE: source, WL_OBSERVER_LANGUAGE: "c", WL_OBSERVER_MODE: "memory",
          WL_OBSERVER_FOCUS: "all", WL_OBSERVER_INVENTORY: inventory } });
      const skipped = (await readFile(inventory, "utf8")).split("\n")
        .filter((line) => line.startsWith("WL_SKIP ")).map((line) => JSON.parse(line.slice(8)));
      expect(skipped).toContainEqual(expect.objectContaining({ functionName: "unavailable",
        operation: "heap-access", reason: "unsupported-provenance" }));
      const heapSites = (await readFile(inventory, "utf8")).split("\n")
        .filter((line) => line.startsWith("WL_SITE ")).map((line) => JSON.parse(line.slice(8)))
        .filter((entry) => entry.functionName === "main" && entry.kind === "heapaccess");
      expect(heapSites).toHaveLength(2);
      expect(heapSites.every((entry) => entry.volatile === true)).toBe(true);
      command("clang", [output, "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
        "native/recorder/transport.c", "tools/capture/llvm-observer/native-bridge.c", "-I", "native/recorder", "-o", executable]);
      expect(command(executable, [], { output: events, env: { ...process.env, WL_HEAP_STOP: "" } })).toBe("17\n");
      const rows = (await readFile(events, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      const allocation = rows.find((row) => row.kind === "heapallocate");
      const accesses = rows.filter((row) => row.kind === "heapaccess");
      const release = rows.find((row) => row.kind === "heapfreeattempt");
      const completed = rows.find((row) => row.kind === "heapfreecomplete");
      expect(allocation?.heap).toMatchObject({ size: "8", allocator: "c-malloc" });
      expect(accesses.map((row) => row.heap.mode)).toEqual(["write", "read"]);
      expect(accesses.every((row) => row.heap.allocationSequence === allocation.seq && row.heap.address === allocation.heap.address)).toBe(true);
      expect(release.heap).toMatchObject({ allocationSequence: allocation.seq, address: allocation.heap.address, allocator: "c-malloc" });
      expect(completed.heap.attemptSequence).toBe(release.seq);
      expect(BigInt(release.seq)).toBeLessThan(BigInt(completed.seq));

      const stoppedEvents = join(work, "stopped-events");
      const stoppedFd = openSync(stoppedEvents, "w", 0o600);
      let stopped;
      try {
        stopped = spawnSync(executable, [], { encoding: "utf8", timeout: 30_000,
          env: { ...process.env, WL_HEAP_STOP: "1" }, stdio: ["ignore", "pipe", "pipe", stoppedFd] });
      } finally { closeSync(stoppedFd); }
      expect(stopped.signal).toBe("SIGTERM");
      const retained = (await readFile(stoppedEvents, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      expect(retained.some((row) => row.kind === "heapaccess" && row.heap.phase === "before")).toBe(true);
      expect(retained.some((row) => row.kind === "heapfreecomplete")).toBe(false);

      const shimSource = join(work, "allocator.c");
      const shimLibrary = join(work, "allocator.so");
      const shimEvents = join(work, "interposed-events");
      await writeFile(shimSource, `#include <stdlib.h>\nextern void *__libc_malloc(size_t);\nextern void __libc_free(void *);\nvoid *malloc(size_t size) { return __libc_malloc(size); }\nvoid free(void *value) { __libc_free(value); }\n`);
      command("clang", ["-shared", "-fPIC", shimSource, "-o", shimLibrary]);
      expect(command(executable, [], { output: shimEvents, env: { ...process.env, WL_HEAP_STOP: "", LD_PRELOAD: shimLibrary } })).toBe("17\n");
      const interposed = (await readFile(shimEvents, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      expect(interposed.find((row) => row.kind === "heapallocate").heap.allocator).toBeNull();
      expect(interposed.filter((row) => row.kind === "heapaccess").every((row) => row.heap.allocationSequence === "0")).toBe(true);
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 120_000);

  test("Treats atomic pointer self-store as escaped", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-heap-atomic-escape-"));
    try {
      const source = join(work, "source.c");
      const input = join(work, "source.ll");
      const output = join(work, "observed.ll");
      const inventory = join(work, "inventory");
      const executable = join(work, "target");
      const events = join(work, "events");
      await writeFile(source, `#include <stdatomic.h>
#include <stdlib.h>
#include "witness.h"
void rmw_escape(void) {
  _Atomic(void *) *p = malloc(sizeof(*p));
  if (!p) return;
  (void)atomic_exchange(p, (void *)p);
  free((void *)p);
}
void cas_escape(void) {
  _Atomic(void *) *p = malloc(sizeof(*p));
  if (!p) return;
  void *expected = NULL;
  (void)atomic_compare_exchange_strong(p, &expected, (void *)p);
  free((void *)p);
}
int main(void) {
  witness_event(WITNESS_THREAD_START, "main", 0, 0);
  _Atomic(unsigned long long) *p = malloc(sizeof(*p));
  if (!p) return 1;
  atomic_init(p, 3);
  (void)atomic_fetch_add(p, 1);
  unsigned long long expected = 4;
  if (!atomic_compare_exchange_strong(p, &expected, 5)) return 1;
  unsigned long long value = atomic_load(p);
  free(p);
  witness_event(WITNESS_THREAD_END, "main", 0, 0);
  return value == 5 ? 0 : 1;
}
`);
      const plugin = await cachedPlugin(compilerTools());
      command("clang", ["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-g", "-O0", "-Xclang", "-disable-llvm-passes",
        "-I", resolve("native/recorder"), "-S", "-emit-llvm", source, "-o", input]);
      command("opt", ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-S", input, "-o", output],
        { env: { ...process.env, WL_OBSERVER_SOURCE: source, WL_OBSERVER_LANGUAGE: "c", WL_OBSERVER_MODE: "memory",
          WL_OBSERVER_FOCUS: "all", WL_OBSERVER_INVENTORY: inventory } });
      const skipped = (await readFile(inventory, "utf8")).split("\n")
        .filter((line) => line.startsWith("WL_SKIP ")).map((line) => JSON.parse(line.slice(8)));
      expect(skipped).toContainEqual(expect.objectContaining({ functionName: "rmw_escape", operation: "heap-access", reason: "unsupported-provenance" }));
      expect(skipped).toContainEqual(expect.objectContaining({ functionName: "cas_escape", operation: "heap-access", reason: "unsupported-provenance" }));
      command("clang", [output, "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
        "native/recorder/transport.c", "tools/capture/llvm-observer/native-bridge.c", "-I", "native/recorder", "-o", executable]);
      command(executable, [], { output: events });
      const rows = (await readFile(events, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      const allocation = rows.find((row) => row.kind === "heapallocate");
      const operations = rows.filter((row) => row.kind === "heapaccess" && row.heap.mode === "read-write");
      expect(operations).toHaveLength(2);
      expect(operations.every((row) => row.heap.allocationSequence === allocation.seq && row.heap.atomicity === "atomic")).toBe(true);
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 120_000);
});

describe("Heap pipeline", () => {
  test("Captures heap generation and rejects tampered evidence", async () => {
    const source = `#include <stdint.h>\n#include <stdio.h>\n#include <stdlib.h>\nint main(void) {\n  uint64_t *p = malloc(sizeof(*p));\n  if (!p) return 1;\n  *p = 17;\n  uint64_t value = *p;\n  free(p);\n  printf("%llu\\n", (unsigned long long)value);\n  return 0;\n}\n`;
    const { recording, stdout } = await captureObserved(source);
    expect(stdout).toBe("17\n");
    if (!recording.timeline) throw new Error("Expected timeline");
    const events = recording.timeline.orderedEvents;
    const allocation = events.find((event) => event.kind === "heapallocate");
    const attempts = events.filter((event) => event.kind === "heapaccess");
    const release = events.find((event) => event.kind === "heapfreeattempt");
    const completed = events.find((event) => event.kind === "heapfreecomplete");
    expect(allocation?.heap).toMatchObject({ allocationId: allocation?.id, size: "8", allocator: "c-malloc" });
    expect(attempts.map((event) => event.heap)).toMatchObject([
      { allocationId: allocation?.id, mode: "write", phase: "before" },
      { allocationId: allocation?.id, mode: "read", phase: "before" },
    ]);
    expect(release?.heap).toMatchObject({ allocationId: allocation?.id, allocator: "c-malloc" });
    expect(completed?.heap).toMatchObject({ attemptId: release?.id });
    for (const result of Object.values(heapChecks(recording.timeline))) {
      expect(result?.status).toBe("incomplete");
      expect(result?.findings).toHaveLength(0);
    }
    const evidence = recording.native?.envelope;
    if (!evidence) throw new Error("Expected native evidence");
    const channels = structuredClone(evidence.rawChannels!);
    const rows = channels.events.text.trimEnd().split("\n").map((line) => JSON.parse(line));
    const rawAccess = rows.find((row) => row.kind === "heapaccess");
    rawAccess.heap.allocationThread = rawAccess.tid;
    channels.events.text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    expect(nativeAccessEvidence(recording.timeline, channels, { ...evidence, rawChannels: channels })).toBeNull();

    const withoutObserver = structuredClone(evidence);
    delete withoutObserver.compilerObserver;
    delete withoutObserver.compilerInventory;
    delete withoutObserver.processBoundaryMarker;
    const compilerSources = new Set(["compiler-pass-cpp", "compiler-probe-c"]);
    withoutObserver.timeline.sources = withoutObserver.timeline.sources.filter(({ id }) => !compilerSources.has(id));
    withoutObserver.sourceFiles = withoutObserver.sourceFiles.filter(({ sourceId }) => !compilerSources.has(sourceId));
    await expect(readRecording(JSON.stringify(withoutObserver))).rejects.toThrow(/heap.*compiler/i);

    const changedHeap = structuredClone(evidence);
    const changedRelease = changedHeap.timeline.events.find(({ kind }) => kind === "heapfreeattempt");
    if (!changedRelease?.heap || !("allocator" in changedRelease.heap)) throw new Error("Expected a release attempt");
    changedRelease.heap.address = (BigInt(changedRelease.heap.address) + 1n).toString();
    const imported = await readRecording(JSON.stringify(changedHeap));
    expect(reviewRecording(imported).checks.find(({ id }) => id === "invalid-free")).toMatchObject({ status: "incomplete", findings: [] });
  }, 120_000);
});

describe("Heap escape order", () => {
  test("Retains accesses before escapes across CFG and select forms", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-heap-escape-order-"));
    try {
      const source = join(work, "source.c");
      const profilePath = join(work, "process-profile.json");
      await copyFile("tests/fixtures/native/heap/escape-order.c", source);
      const profile = await readFile("tools/capture/llvm-observer/process-provider-effects.json", "utf8");
      await writeFile(profilePath, profile);
      const input = join(work, "source.ll");
      const selectInput = join(work, "select.ll");
      const output = join(work, "observed.ll");
      const inventory = join(work, "inventory");
      const executable = join(work, "target");
      const events = join(work, "events");
      const plugin = await cachedPlugin(compilerTools());
      command("clang", ["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-g", "-O0", "-Xclang", "-disable-llvm-passes",
        "-Xclang", "-disable-O0-optnone", "-I", resolve("native/recorder"), "-S", "-emit-llvm", source, "-o", input]);
      const observerEnv = {
        ...process.env, WL_OBSERVER_SOURCE: source, WL_OBSERVER_LANGUAGE: "c", WL_OBSERVER_MODE: "memory",
        WL_OBSERVER_FOCUS: "all", WL_OBSERVER_INVENTORY: inventory, WL_PROCESS_SUMMARY: profilePath,
        WL_PROCESS_SUMMARY_SHA256: createHash("sha256").update(profile).digest("hex"),
      };
      const original = await readFile(input, "utf8");
      expect(original).toMatch(/phi ptr/);
      command("opt", ["-passes=function(mem2reg,simplifycfg)", "-S", input, "-o", selectInput]);
      expect(await readFile(selectInput, "utf8")).toMatch(/select i1 .*ptr/);

      for (const variant of [input, selectInput]) {
        command("opt", ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-S", variant, "-o", output], { env: observerEnv });
        const metadata = (await readFile(inventory, "utf8")).split("\n");
        const skips = metadata.filter((line) => line.startsWith("WL_SKIP ")).map((line) => JSON.parse(line.slice(8)));
        command("clang", [output, "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
          "native/recorder/transport.c", "tools/capture/llvm-observer/native-bridge.c", "-I", "native/recorder", "-o", executable]);
        for (const [arg, name, modes, knownRelease, incomplete] of [
          ["c", "control", ["write", "read"], true, false],
          ["o", "later_observe", ["write", "read"], false, true],
          ["b", "branch", ["write", "read"], false, true],
          ["l", "loop", ["write", "read"], false, true],
          ["g", "reordered", ["write", "read"], false, true],
          ["m", "mixed_merge", ["write", "read", "read"], true, true],
          ["u", "unreachable_predecessor", ["write", "read"], true, false],
          ["i", "unreachable_loop", ["write", "read"], true, false],
        ] as const) {
          command(executable, [arg], { output: events });
          const rows = (await readFile(events, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
          const allocations = rows.filter((row) => row.kind === "heapallocate");
          const accesses = rows.filter((row) => row.kind === "heapaccess");
          const releases = rows.filter((row) => row.kind === "heapfreeattempt");
          expect(allocations).toHaveLength(1);
          expect(accesses.map((row) => row.heap.mode)).toEqual([...modes]);
          expect(accesses.every((row) => row.heap.allocationSequence === allocations[0].seq)).toBe(true);
          expect(releases[0].heap.allocationSequence).toBe(allocations[0].seq);
          expect(typeof knownRelease).toBe("boolean");
          expect(skips.some((skip) => skip.functionName === name && skip.operation === "heap-access" &&
            skip.reason === "unsupported-provenance")).toBe(incomplete);
        }
      }

      const twiceInput = join(work, "returns-twice.ll");
      const changed = original.replace(/(attributes #0 = \{)/, "$1 returns_twice");
      expect(changed).not.toBe(original);
      await writeFile(twiceInput, changed);
      command("opt", ["-load-pass-plugin", plugin, "-passes=wl-observe", "-verify-each", "-S", twiceInput, "-o", output], { env: observerEnv });
      const twiceSites = (await readFile(inventory, "utf8")).split("\n")
        .filter((row) => row.startsWith("WL_SITE ")).map((row) => JSON.parse(row.slice(8)));
      expect(twiceSites.filter((site) => site.functionName === "later_observe" && site.kind === "heapaccess")).toEqual([]);
      expect(twiceSites.filter((site) => site.functionName === "control" && site.kind === "heapaccess")).toHaveLength(2);
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 120_000);
});
