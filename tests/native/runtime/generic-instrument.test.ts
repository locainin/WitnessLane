// What: Tests source instrumentation across C and Rust for pointers, atomics, checks, threads, guards, macros, and barriers.
// Why: Compiles and runs instrumented native C/Rust programs to catch source-probe, recorder, or normalization regressions.
// Expected: Observed reads/writes, thread identities, checks, and barrier phases match source locations without altering behavior.

import { expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { accessLockContexts } from "../../../src/core/evidence/native-access-context";
import { nativeHistory } from "../../../src/core/journal/history";
import { canonicalRecording, validateRecording } from "../../../src/core/recording/index";
import { recordingOutcome } from "../../../src/server/capture-outcome";
import { instrumentGeneric } from "../../../tools/capture/generic/instrument";
import { collectRecords } from "../../../tools/capture/records/index";
import { normalizeCapture } from "../../../tools/standalone/normalize";
import { planSource } from "../../../tools/standalone/plan";
import { extractEmbeddedUnits } from "../../fixtures/core/trace";

const root = fileURLToPath(new URL("../../..", import.meta.url));

function compile(command: string, args: string[]): void {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: 60_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}

async function compileInstrumented(work: string, host: "c" | "rust", source: { c: string; rust: string }): Promise<string> {
  const c = join(work, "source.c"), rust = join(work, "source.rs");
  const recorder = join(work, "recorder.o"), eventObject = join(work, "witness-events.o"), transport = join(work, "transport.o");
  const locks = join(work, "locks.o"), threadObject = join(work, "lock-threads.o"), barrierObject = join(work, "lock-barriers.o");
  const runtime = join(work, "libwitness_runtime.rlib"), executable = join(work, "program");
  await writeFile(c, source.c);
  await writeFile(rust, source.rust);
  await copyFile(join(root, "native/generic/locks.rs"), join(work, "locks.rs"));
  await copyFile(join(root, "native/generic/check.rs"), join(work, "check.rs"));
  compile("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-Wpedantic", "-c", join(root, "native/recorder/witness.c"), "-o", recorder]);
  compile("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-Wpedantic", "-c", join(root, "native/recorder/witness-events.c"), "-o", eventObject]);
  compile("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-Wpedantic", "-c", "-DWITNESS_TRANSPORT_TEST_LEGACY", join(root, "native/recorder/transport.c"), "-o", transport]);
  compile("rustc", ["--edition=2024", "--crate-name", "witness_runtime", "--crate-type", "rlib", join(root, "native/rust-runtime/witness.rs"), "-o", runtime]);
  const cFlags = ["-std=c11", "-Wall", "-Wextra", "-Werror", "-Wpedantic", "-pthread", "-I", join(root, "native/generic"), "-I", join(root, "native/recorder")];
  compile("cc", [...cFlags, "-c", join(root, "native/generic/locks.c"), "-o", locks]);
  compile("cc", [...cFlags, "-c", join(root, "native/generic/lock-threads.c"), "-o", threadObject]);
  compile("cc", [...cFlags, "-c", join(root, "native/generic/lock-barriers.c"), "-o", barrierObject]);
  const rFlags = ["--edition=2024", "-D", "warnings", "--extern", `witness_runtime=${runtime}`];
  if (host === "c") {
    const library = join(work, "foreign.a");
    compile("rustc", [...rFlags, "--crate-type", "staticlib", rust, "-o", library]);
    compile("cc", [...cFlags, c, library, recorder, eventObject, transport, locks, threadObject, barrierObject, "-ldl", "-lm", "-o", executable]);
  } else {
    const foreign = join(work, "foreign.o");
    const cLink = source.c ? (compile("cc", [...cFlags, "-c", c, "-o", foreign]), ["-C", `link-arg=${foreign}`]) : [];
    compile("rustc", [...rFlags, rust, ...cLink, ...[recorder, eventObject, transport, locks, threadObject, barrierObject].flatMap((object) => ["-C", `link-arg=${object}`]), "-C", "link-arg=-pthread", "-o", executable]);
  }
  return executable;
}

async function runDirect(host: "c" | "rust", canonicalText: string, units: { c: string; rust: string }, withLocks = false) {
  const work = await mkdtemp(join(tmpdir(), "witness-generic-"));
  try {
    const instrumented = await instrumentGeneric({ host, canonicalText, units });
    const executable = await compileInstrumented(work, host, instrumented.source);
    const rawPath = join(work, "raw.jsonl");
    const fd = openSync(rawPath, "w");
    const lockFd = withLocks ? openSync(join(work, "locks.jsonl"), "w") : null;
    let target: SpawnSyncReturns<string>;
    try {
      target = spawnSync(executable, [], {
        encoding: "utf8", timeout: 5000,
        stdio: lockFd !== null ? ["ignore", "pipe", "pipe", fd, lockFd] : ["ignore", "pipe", "pipe", fd],
      });
    } finally {
      closeSync(fd);
      if (lockFd !== null) closeSync(lockFd);
    }
    return { instrumented, target, raw: await readFile(rawPath, "utf8") };
  } finally { await rm(work, { recursive: true, force: true }); }
}

async function runPlanned(original: string, withNative = false) {
  const work = await mkdtemp(join(tmpdir(), "witness-planned-"));
  try {
    const planned = await planSource({ source: original, runId: randomUUID(), inspectionId: randomUUID() });
    if (!planned.ok) throw new Error(planned.message);
    const instrumented = await instrumentGeneric(planned.plan);
    const executable = await compileInstrumented(work, planned.plan.host, instrumented.source);
    const rawPath = join(work, "events.jsonl"), nativePath = join(work, "native.jsonl");
    const fd = openSync(rawPath, "wx"), nativeFd = withNative ? openSync(nativePath, "wx") : null;
    let target: SpawnSyncReturns<string>;
    try {
      target = spawnSync(executable, [], {
        encoding: "utf8", timeout: 5000,
        stdio: nativeFd !== null ? ["ignore", "pipe", "pipe", fd, nativeFd] : ["ignore", "pipe", "pipe", fd],
      });
    } finally {
      closeSync(fd);
      if (nativeFd !== null) closeSync(nativeFd);
    }
    const raw = await readFile(rawPath, "utf8");
    const native = withNative ? await readFile(nativePath, "utf8") : undefined;
    const sources = instrumented.source.rust
      ? [{ id: "c" as const, text: instrumented.source.c, file: join(work, "source.c") },
          { id: "rust" as const, text: instrumented.source.rust, file: join(work, "source.rs") }]
      : [{ id: "c" as const, text: instrumented.source.c, file: join(work, "source.c") }];
    const recording = await normalizeCapture({
      plan: planned.plan, mode: "instrumented", toolchain: "native test", sources,
      runResult: {
        command: [executable], execution: { pid: String(target.pid), termination: "exited", code: "0", signal: null, elapsedNs: "1" },
        stdout: target.stdout, stderr: target.stderr, raw, ...(native !== undefined ? { native, nativeTruncated: false } : {}),
        stdoutTruncated: false, stderrTruncated: false, rawTruncated: false, controlledStop: false, tsan: { text: "", truncated: false },
      },
    });
    return { planned: planned.plan, instrumented, target, raw, native, recording };
  } finally { await rm(work, { recursive: true, force: true }); }
}

async function checkMixedObservation(path: string, expected: string[][]): Promise<void> {
  const original = await readFile(join(root, path), "utf8");
  const { instrumented, target, recording } = await runPlanned(original);
  expect(target.status, target.stderr).toBe(0);
  expect(target.stdout).toBe("before=4 first=5 second=8 final=11\n");
  expect((await validateRecording(JSON.stringify(recording))).kind).toBe("native");
  const pointer = recording.timeline.events.find((event) => event.kind === "pointervalue");
  expect(pointer?.value).toMatch(/^[1-9][0-9]*$/);
  const accesses = recording.timeline.events.filter((event) => event.memory?.address === pointer!.value);
  expect(accesses.map((event) => [instrumented.metadata.siteMap.find((site) => site.id === event.siteId)?.language, event.kind, event.value])).toEqual(expected);
  expect(accesses.every((event) => event.memory?.widthBytes === 4 && event.memory.phase === "after")).toBe(true);
}

test("shared pointer scalar addresses across C and Rust", async () => {
  await checkMixedObservation("tests/fixtures/native/mixed/object.c", [
    ["c", "valueread", "4"], ["c", "valuewrite", "5"],
    ["rust", "valueread", "5"], ["rust", "valuewrite", "8"],
    ["rust", "valueread", "8"], ["rust", "valuewrite", "11"],
    ["c", "valueread", "11"],
  ]);
  await checkMixedObservation("tests/fixtures/native/mixed/object.rs", [
    ["rust", "valueread", "4"], ["rust", "valuewrite", "5"],
    ["c", "valueread", "5"], ["c", "valuewrite", "8"],
    ["c", "valueread", "8"], ["c", "valuewrite", "11"],
    ["rust", "valueread", "11"],
  ]);
}, 120_000);

test("eight-byte c field addresses", async () => {
  const original = await readFile(join(root, "tests/fixtures/native/race/wide-shared.c"), "utf8");
  const { target, native, recording } = await runPlanned(original, true);
  expect(target.status, target.stderr).toBe(0);
  expect(target.stdout).toBe("inbound=100000000000023 outbound=900000000000025\n");
  const validated = await validateRecording(JSON.stringify(recording));
  if (validated.kind !== "native") throw new Error("Expected validated native recording");
  expect(recording.timeline.coverage.memory?.status).toBe("enabled");
  const observed = recording.timeline.events.filter((event) => event.memory?.widthBytes === 8);
  expect(observed).toHaveLength(8);
  expect(accessLockContexts(validated.trace, validated.trace.envelope.rawChannels)).toBeNull();
  expect(native).toContain('"kind":"lock-coverage-lost"');
  expect(nativeHistory(native!, new Set(recording.timeline.siteMap.map((site) => site.id)))).toBeNull();
  const writes = observed.filter((event) => event.kind === "valuewrite").map((event) => event.value);
  expect(writes).toContain("100000000000023");
  expect(writes).toContain("900000000000025");
}, 60_000);

test("atomic address ordering", async () => {
  const original = `#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
static _Atomic uint32_t parcels = 10;
extern void foreign_counter(void);
int main(void) {
    uint32_t initial = atomic_load(&parcels);
    atomic_store(&parcels, initial + 3);
    uint32_t observed = atomic_load_explicit(&parcels, memory_order_relaxed);
    foreign_counter();
    puts("atomic control complete");
    return observed == 13 ? 0 : 1;
}
/*
use std::sync::atomic::{AtomicU32, Ordering};
static PACKETS: AtomicU32 = AtomicU32::new(21);
#[unsafe(no_mangle)]
pub extern "C" fn foreign_counter() {
    let current = PACKETS.load(Ordering::Relaxed);
    PACKETS.store(current + 4, Ordering::Release);
}
*/
`;
  const { target, recording } = await runPlanned(original);
  expect(target.status, target.stderr).toBe(0);
  expect(target.stdout).toBe("atomic control complete\n");
  const sites = new Map(recording.timeline.siteMap.map((site) => [site.id, site]));
  const accesses = recording.timeline.events.filter((event) => event.memory?.atomicity === "atomic");
  expect(accesses.map((event) => [sites.get(event.siteId!)?.language, event.kind, event.value, event.memory!.order ?? null])).toEqual([
    ["c", "valueread", "10", "seq-cst"], ["c", "valuewrite", "13", "seq-cst"],
    ["c", "valueread", "13", null], ["rust", "valueread", "21", null], ["rust", "valuewrite", "25", null],
  ]);
  expect((await validateRecording(JSON.stringify(recording))).kind).toBe("native");
}, 60_000);

test("protected storage thread identity", async () => {
  const original = await readFile(join(root, "tests/fixtures/native/threads/mixed.c"), "utf8");
  const { target, recording } = await runPlanned(original, true);
  expect(target.status, target.stderr).toBe(0);
  expect(target.stdout).toBe("final=11\n");
  const pointer = recording.timeline.events.find((event) => event.kind === "pointervalue");
  const names = new Map(recording.timeline.callables.map((callable) => [callable.id, callable.name]));
  const callNames = new Map(recording.timeline.calls.map((call) => [call.id, names.get(call.callableId)]));
  const group = (name: string) => recording.timeline.events.filter((event) =>
    event.memory?.address === pointer!.value && event.callId && callNames.get(event.callId) === name);
  const c = group("increment"), rust = group("rust_add");
  expect(c.map((event) => event.kind)).toEqual(["valueread", "valuewrite"]);
  expect(rust.map((event) => event.kind)).toEqual(["valueread", "valuewrite"]);
  expect(c[0]!.threadId).not.toBe(rust[0]!.threadId);
  expect(Number(c[1]!.value)).toBe(Number(c[0]!.value) + 1);
  expect(Number(rust[1]!.value)).toBe(Number(rust[0]!.value) + 10);
}, 60_000);

test("named checks c entry", async () => {
  const original = `#include <stdio.h>
static int witnesslane_check(const char *name, int value) { (void)name; return value; }
extern int rust_result(void);
int main(void) {
    int calls = 0;
    int first = witnesslane_check("first", ++calls == 1);
    int second = witnesslane_check("second", ++calls == 3);
    int third = witnesslane_check("nonzero", calls++);
    int foreign = rust_result();
    printf("calls=%d first=%d second=%d third=%d rust=%d\\n", calls, first, second, third, foreign);
    return 0;
}
/*
mod witnesslane { pub fn check(_name: &str, value: bool) -> bool { value } }
#[unsafe(no_mangle)]
pub extern "C" fn rust_result() -> i32 {
    let mut calls = 0;
    let outcome = witnesslane::check("foreign", { calls += 1; calls == 2 });
    if calls == 1 && !outcome { 1 } else { 0 }
}
*/
`;
  const { target, recording } = await runPlanned(original);
  expect(target.status, target.stderr).toBe(0);
  expect(target.stdout).toBe("calls=3 first=1 second=0 third=2 rust=1\n");
  const validated = await validateRecording(JSON.stringify(recording));
  const sites = new Map(recording.timeline.siteMap.map((site) => [site.id, site]));
  const checks = recording.timeline.events.filter((event) => event.kind === "check");
  expect(checks.map((event) => [sites.get(event.siteId ?? "")?.label, event.passed])).toEqual([
    ["first", true], ["second", false], ["nonzero", true], ["foreign", false],
  ]);
  expect(recordingOutcome(canonicalRecording(validated), { kind: "passed" })).toEqual({ kind: "incomplete" });
}, 60_000);

test("field preserves guard lifetime and C macro tokens preserved", async () => {
  const rust = `use std::sync::Mutex;
struct Funds { cash: u32 }
static VAULT: Mutex<Funds> = Mutex::new(Funds { cash: 1 });
fn main() { let pair = (VAULT.lock().unwrap().cash, VAULT.try_lock().is_ok()); println!("{}", pair.1); }
`;
  const rustRun = await runDirect("rust", rust, { c: "", rust }, true);
  expect(rustRun.target.status, rustRun.target.stderr).toBe(0);
  expect(rustRun.target.stdout.trim()).toBe("false");

  const c = `#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#define STR(x) #x
static uint32_t x;
int main(void) { puts(STR(x)); puts(STR(1 ? EXIT_SUCCESS : EXIT_FAILURE)); (void)x; return 0; }
`;
  const cRun = await runDirect("c", c, { c, rust: "" });
  expect(cRun.target.status, cRun.target.stderr).toBe(0);
  expect(cRun.target.stdout).toBe("x\n1 ? EXIT_SUCCESS : EXIT_FAILURE\n");
}, 60_000);

test("generic native timeline on CinRust lost_update", async () => {
  const original = await readFile(join(root, "tests/fixtures/samples/CinRust/lost_update/lost_update.c"), "utf8");
  const { instrumented, target, raw } = await runDirect("c", original, extractEmbeddedUnits(original, "c").units, true);
  expect(target.error).toBeUndefined();
  const rows = raw.trim().split("\n").map((line) => JSON.parse(line) as { kind: string; tid: string; value: string; extra: string });
  expect(new Set(rows.filter((row) => row.kind === "threadstart").map((row) => row.tid)).size).toBe(2);
  expect(rows.some((row) => row.kind === "check" && row.value !== row.extra)).toBe(true);
  expect(rows.filter((row) => row.kind === "barrierarrive").length).toBeGreaterThanOrEqual(2);
  const collected = collectRecords("run", new Map(instrumented.metadata.siteMap.map((site) => [site.id, site])), {
    command: [], execution: { pid: String(target.pid), termination: "exited", code: String(target.status), signal: null, elapsedNs: "1" },
    raw, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, rawTruncated: false, controlledStop: false,
  }, { expectedParticipants: null, inferBarrierRelations: false });
  expect(collected.reason).toBeNull();
  expect(collected.events.some((event) => event.kind === "check" && event.passed === false)).toBe(true);
}, 60_000);

test("Records C barrier phases", async () => {
  const original = `#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdio.h>
int main(void) {
    pthread_barrier_t rendezvous;
    int init = pthread_barrier_init(&rendezvous, NULL, 1);
    int wait = pthread_barrier_wait(&rendezvous);
    int close = pthread_barrier_destroy(&rendezvous);
    printf("%d %d %d\\n", init, wait == PTHREAD_BARRIER_SERIAL_THREAD, close);
    return init || wait != PTHREAD_BARRIER_SERIAL_THREAD || close;
}
`;
  const { target, recording: bundle } = await runPlanned(original);
  expect(target.status, target.stderr).toBe(0);
  expect(target.stdout).toBe("0 1 0\n");
  const recording = await validateRecording(JSON.stringify(bundle));
  if (recording.kind !== "native") throw new Error("Expected native barrier evidence");
  const events = recording.trace.orderedEvents.filter((event) => event.barrier);
  expect(events.map((event) => [event.kind, event.barrier?.participants, event.barrier?.status])).toEqual([
    ["barrierinit", "1", "0"], ["barrierarrive", null, null], ["barrierleave", null, "-1"], ["barrierdestroy", null, "0"],
  ]);
  expect(new Set(events.map((event) => event.barrier?.address)).size).toBe(1);
}, 60_000);
