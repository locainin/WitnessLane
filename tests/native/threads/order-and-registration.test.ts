// What: Tests thread ordering, provider profiles, registration hooks, and registry lock order.
// Why: Exercises real compiled C/Rust binaries and runtime hooks to verify thread handoffs, custody, and registration invariants.
// Expected: Qualified thread wrappers and registration hooks preserve exact ordering and errno; interposers or losses fail closed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { nativeAccessEvidence } from "../../../src/core/evidence/native-access-context";
import { nativeObservationSchema } from "../../../src/core/journal/records";
import { candidateOrderingGraph } from "../../../src/core/ordering/candidates";
import { orderingPath } from "../../../src/core/ordering/graph";
import { analyzeRecordedDataRaces } from "../../../src/core/race/recorded/analyze";
import { recordedStaticStorageCandidate } from "../../../src/core/race/recorded/storage";
import { nativeThreadHandoffs } from "../../../src/core/thread/native/handoffs";
import { nativeThreadOrdering } from "../../../src/core/thread/native/order";
import type { TraceBundle } from "../../../src/core/trace";
import { collectRecords } from "../../../tools/capture/records/index";
import { captureObserved } from "../../fixtures/tools/observer/capture";

describe("Thread order", () => {
  test("Records Rust builder workers, shadowed scope, and panicking worker", async () => {
    const shadowed = `struct Inline;
impl Inline { fn spawn<F: FnOnce()>(&self, f: F) { f(); } }
fn main() { std::thread::scope(|scope| { let _ = scope; let (scope,) = (Inline,); scope.spawn(|| println!("inline")); }); }`;
    const sRes = await captureObserved(shadowed);
    expect(sRes.stdout).toBe("inline\n");
    expect(sRes.recording.timeline!.orderedEvents.filter((event) => event.kind === "threadstart")).toHaveLength(1);
    expect(sRes.recording.native!.envelope.rawChannels?.native.text).not.toContain("thread-create");

    const builder = `use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;
fn main() {
    let total = AtomicU32::new(4);
    let old = thread::scope(|scope| {
        thread::Builder::new().name("scoped-worker".to_owned()).stack_size(2 * 1024 * 1024)
            .spawn_scoped(scope, || total.fetch_add(3, Ordering::Relaxed)).unwrap().join().unwrap()
    });
    let first = thread::spawn(|| 11);
    let second = std::thread::Builder::new().spawn(|| 19).unwrap();
    println!("{} {} {} {}", old, total.load(Ordering::Relaxed), first.join().unwrap(), second.join().unwrap());
}`;
    const bRes = await captureObserved(builder);
    expect(bRes.stdout).toBe("4 7 11 19\n");
    expect(bRes.recording.timeline!.orderedEvents.filter((event) => event.kind === "threadstart")).toHaveLength(4);
    expect(bRes.recording.timeline!.orderedEvents.filter((event) => event.kind === "threadend")).toHaveLength(4);

    const panicking = `use std::thread;
fn main() {
    let caught = thread::scope(|scope| {
        let worker = thread::Builder::new().spawn_scoped(scope, || panic!("expected")).unwrap();
        worker.join().is_err()
    });
    println!("caught={caught}");
}`;
    const pRes = await captureObserved(panicking);
    expect(pRes.stdout).toBe("caught=true\n");
    const starts = pRes.recording.timeline!.orderedEvents.filter((event) => event.kind === "threadstart");
    expect(starts).toHaveLength(2);
    expect(pRes.recording.timeline!.orderedEvents.some((event) => event.kind === "scopeabort" && event.threadId === starts[1]?.threadId)).toBe(true);
  }, 150_000);

  test("Qualifies native thread handoffs and rejects forged tokens or damaged custody", async () => {
    const source = `#include <pthread.h>\nstatic pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;\nstatic int shared;\nstatic void *worker(void *arg) {\n  (void)arg;\n  pthread_mutex_lock(&mutex);\n  shared++;\n  pthread_mutex_unlock(&mutex);\n  return 0;\n}\nint main(void) {\n  pthread_t first, second;\n  if (pthread_create(&first, 0, worker, 0)) return 1;\n  if (pthread_create(&second, 0, worker, 0)) return 2;\n  if (pthread_join(first, 0)) return 3;\n  if (pthread_join(second, 0)) return 4;\n  return shared != 2;\n}\n`;
    const { recording } = await captureObserved(source);
    const trace = recording.timeline!, envelope = recording.native!.envelope;
    const channels = envelope.rawChannels!;
    expect(envelope.compilerInventory?.cThreadCustody).toEqual({ cSourceSha256: trace.bundle.sources.find(({ id }) => id === "c")!.sha256 });
    expect(recordedStaticStorageCandidate(trace, envelope).size).toBeGreaterThan(0);
    const handoffs = nativeThreadHandoffs(channels.native.text, new Set(trace.bundle.siteMap.map(({ id }) => id)),
      trace.bundle.process.nativeId, channels.native.truncated);
    expect(handoffs.status).toBe("qualified");
    expect(handoffs.edges.map(({ kind }) => kind).sort()).toEqual(["create", "create", "join", "join"]);
    expect(nativeThreadOrdering(trace, channels).handoffs).toHaveLength(4);

    const orders = nativeAccessEvidence(trace, channels)!.observationOrders;
    const graph = candidateOrderingGraph(trace, channels);
    for (const handoff of handoffs.edges) {
      const before = trace.orderedEvents.filter((event) =>
        trace.bundle.threads.find((thread) => thread.id === event.threadId)?.nativeId === handoff.before.tid &&
        orders.get(event.id)! < BigInt(handoff.before.observationOrder)).at(-1);
      const after = trace.orderedEvents.find((event) =>
        trace.bundle.threads.find((thread) => thread.id === event.threadId)?.nativeId === handoff.after.tid &&
        orders.get(event.id)! > BigInt(handoff.after.observationOrder));
      expect(orderingPath(graph, before!.id, after!.id, { remaining: 10_000 })?.some((step) => step.kind === `thread-${handoff.kind}`)).toBe(true);
    }

    // The original recording must exercise the protected accesses before we damage its evidence
    const intact = analyzeRecordedDataRaces(trace, envelope);
    expect(intact.status).toBe("incomplete");
    expect(intact.findings).toEqual([]);
    expect(intact.evaluatedOccurrences).toBeGreaterThan(0);
    const forged = structuredClone(channels);
    const records = forged.native.text.trimEnd().split("\n").map((line) => nativeObservationSchema.parse(JSON.parse(line)));
    const creation = records.find((record) => record.kind === "thread-create-start");
    if (!creation || !("threadToken" in creation)) throw new Error("Expected creation record");
    creation.threadToken = "999999";
    forged.native.text = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    expect(nativeThreadOrdering(trace, forged).handoffs).toEqual([]);
    expect(analyzeRecordedDataRaces(trace, { ...envelope, rawChannels: forged }))
      .toMatchObject({ status: "incomplete", findings: [], evaluatedOccurrences: 0 });

    const wrongSource = structuredClone(envelope);
    wrongSource.compilerInventory!.cThreadCustody!.rustSourceSha256 = "0".repeat(64);
    expect(recordedStaticStorageCandidate(trace, wrongSource).size).toBe(0);
    expect(nativeThreadOrdering(trace, wrongSource.rawChannels, wrongSource).handoffs.some(({ handoff }) => handoff.kind === "join")).toBe(true);
  }, 120_000);
});

describe("Thread provider profile", () => {
  const cEntry = `#include <pthread.h>
#include <stddef.h>
#include <stdio.h>
extern void rust_step(void);
static void *worker(void *unused) { (void)unused; rust_step(); return NULL; }
int main(void) {
    pthread_t thread;
    if (puts("ready") < 0) return 1;
    if (pthread_create(&thread, NULL, worker, NULL)) return 2;
    if (pthread_join(thread, NULL)) return 3;
    return 0;
}
/*
static mut VALUE: u32 = 0;
#[unsafe(no_mangle)]
pub extern "C" fn rust_step() { unsafe { VALUE = 7; } }
*/`;

  const rustEntry = `unsafe extern "C" { safe fn launch() -> i32; }
static mut VALUE: u32 = 0;
#[unsafe(no_mangle)]
pub extern "C" fn rust_step() { unsafe { VALUE = 7; } }
fn main() { assert_eq!(launch(), 0); }
/*
#include <pthread.h>
#include <stddef.h>
extern void rust_step(void);
static void *worker(void *unused) { (void)unused; rust_step(); return NULL; }
int launch(void) { pthread_t t; if (pthread_create(&t, NULL, worker, NULL)) return 1; return pthread_join(t, NULL); }
*/`;

  async function capture(source: string, runtimeEnv: Readonly<Record<string, string>> = {}) {
    const { recording, inventory } = await captureObserved(source, {}, runtimeEnv);
    const trace = recording.timeline!, channels = recording.native!.envelope.rawChannels!;
    const result = nativeThreadHandoffs(channels.native.text, new Set(trace.bundle.siteMap.map(({ id }) => id)),
      trace.bundle.process.nativeId, channels.native.truncated);
    if (result.status !== "qualified") throw new Error(result.reason);
    return { recording, inventory, edges: result.edges };
  }

  for (const [name, source] of [["C", cEntry], ["Rust", rustEntry]] as const) {
    test(`Qualifies ${name} entry wrappers`, async () => {
      const { recording, inventory, edges } = await capture(source);
      expect(inventory.cThreadHandoffSites?.map(({ operation }) => operation).sort()).toEqual(["create", "join"]);
      expect(edges.map(({ kind, libcThreadProvider }) => [kind, libcThreadProvider]).sort()).toEqual([
        ["create", "glibc"], ["join", "glibc"],
      ]);
      const ordered = nativeThreadOrdering(recording.timeline!, recording.native!.envelope.rawChannels, recording.native!.envelope);
      expect(edges).toEqual(ordered.handoffs.map(({ handoff }) => handoff));
    }, 120_000);
  }

  test("Withholds forwarding join interposer and loader replacement", async () => {
    const work = await mkdtemp(join(tmpdir(), "witness-thread-provider-"));
    try {
      const source = join(work, "interposer.c"), library = join(work, "interposer.so");
      await writeFile(source, `#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <string.h>
int pthread_join(pthread_t thread, void **value) {
    void *address = dlsym(RTLD_NEXT, "pthread_join");
    int (*next)(pthread_t, void **) = 0;
    memcpy(&next, &address, sizeof(next));
    return next ? next(thread, value) : EINVAL;
}
`);
      expect(spawnSync("clang", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared", source, "-ldl", "-o", library],
        { encoding: "utf8", timeout: 30_000 }).status).toBe(0);
      const interposed = await capture(cEntry, { LD_PRELOAD: library });
      expect(interposed.edges.find(({ kind }) => kind === "join")?.libcThreadProvider).toBeUndefined();
    } finally { await rm(work, { recursive: true, force: true }); }

    const replaced = cEntry.replace("#include <stdio.h>", "#include <stdio.h>\n#include <dlfcn.h>\nvoid *dlopen(const char *n, int f) { (void)n; (void)f; return NULL; }");
    const loader = await capture(replaced);
    expect(loader.inventory.cThreadHandoffSites).toBeUndefined();
    expect(loader.edges.every(({ libcThreadProvider }) => libcThreadProvider === undefined)).toBe(true);
  }, 150_000);
});

describe("Thread registration and registry order", () => {
  interface Record { kind: string; tid: string; seq: string; site: string; value: string }

  const inlineFixtures: { [name: string]: string } = {
    "replaced-lock.c": `#define _XOPEN_SOURCE 700
#include "witness.h"
#include <pthread.h>
int __wrap_pthread_rwlock_rdlock(pthread_rwlock_t *lock) { (void)lock; return 0; }
int main(void) {
    pthread_rwlock_t lock = PTHREAD_RWLOCK_INITIALIZER;
    witness_event(WITNESS_THREAD_START, "main", 0, 0);
    __wl_pthread_sync("replaced", &lock);
    witness_event(WITNESS_THREAD_END, "main", 0, 0);
    return 0;
}
`,
    "guards.c": `#include "witness-generic.h"
#include <stdint.h>
extern void __wl_record_memory(uint32_t, uint32_t, uint32_t, uint64_t, uint64_t);
static uint64_t value;
static void callback(void) { WITNESS_GENERIC_THREAD("callback", 0, thread); WITNESS_GENERIC_SCOPE("callback", scope); value = 1; __wl_record_memory(5, 1000001, 8, value, (uint64_t)(uintptr_t)&value); }
int main(void) { WITNESS_GENERIC_THREAD("main", 1, thread); WITNESS_GENERIC_SCOPE("main", scope); callback(); value = 2; __wl_record_memory(5, 1000002, 8, value, (uint64_t)(uintptr_t)&value); return 0; }
`,
    "worker-loss.c": `#include "witness.h"
#include <pthread.h>
static pthread_t main_thread;
static void *worker(void *unused) { (void)unused; witness_event(WITNESS_THREAD_START, "worker", 0, 0); if (pthread_join(main_thread, NULL)) return (void *)1; witness_record_dropped(); witness_event(WITNESS_THREAD_END, "worker", 0, 0); return NULL; }
int main(void) { main_thread = pthread_self(); witness_event(WITNESS_THREAD_START, "main", 0, 0); pthread_t t; if (pthread_create(&t, NULL, worker, NULL)) return 1; witness_event(WITNESS_STATUS, "main", 0, 0); witness_event(WITNESS_THREAD_END, "main", 0, 0); pthread_exit(NULL); }
`,
    "record-limit.c": `#include "witness.h"
#include <limits.h>
#include <stdint.h>
int main(void) {
    static const char site[] = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    witness_compare_exchange(site, UINT64_MAX, UINT64_MAX, UINT64_MAX, UINT64_MAX, 1, 3, 3, 1);
    witness_atomic_rmw(site, UINT64_MAX, UINT64_MAX, UINT64_MAX, UINT64_MAX, 1, 4);
    witness_barrier_marked(WITNESS_BARRIER_INIT, site, (void *)(uintptr_t)UINTPTR_MAX, UINT_MAX, INT_MIN, UINT64_MAX, UINT64_MAX);
    witness_comparison(site, UINT64_MAX, UINT64_MAX, 8, 9, 1);
    witness_heap_allocate(site, UINT64_MAX, UINT64_MAX, 1);
    witness_heap_free_attempt(site, UINT64_MAX, UINT64_MAX, 1, 3, WITNESS_REALLOC_ATTEMPT);
    witness_heap_free_complete(site, UINT64_MAX, WITNESS_REALLOC_RELEASED);
    witness_heap_access(site, UINT64_MAX, UINT64_MAX, 8, 2, 1);
    return 0;
}
`,
    "late.c": `#include "witness.h"
#include <stdint.h>
#include <stdlib.h>
extern void __wl_record_memory(uint32_t, uint32_t, uint32_t, uint64_t, uint64_t);
static void late_callback(void) { __wl_record_memory(4, 1000001, 8, 7, 8); }
int main(void) { if (atexit(late_callback)) return 1; witness_event(WITNESS_THREAD_START, "main", 0, 0); witness_event(WITNESS_STATUS, "main", 0, 0); witness_event(WITNESS_THREAD_END, "main", 0, 0); return 0; }
`,
  };

  function runFixture(fixture: string, extra: string[] = []): Record[] {
    const work = mkdtempSync(join(tmpdir(), "wl-thread-registration-"));
    try {
      const source = inlineFixtures[fixture]
        ? (() => { const path = join(work, fixture); writeFileSync(path, inlineFixtures[fixture]); return path; })()
        : resolve(`tests/fixtures/native/threads/${fixture}`);
      const executable = join(work, "target");
      const build = spawnSync("clang", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-pthread", "-O2", ...extra,
        "-I", resolve("native/generic"), "-I", resolve("native/recorder"), "-I", resolve("tests/fixtures/native/threads"), source,
        resolve("native/recorder/witness.c"), resolve("native/recorder/witness-events.c"), "-DWITNESS_TRANSPORT_TEST_LEGACY",
        resolve("native/recorder/transport.c"), resolve("tools/capture/llvm-observer/native-bridge.c"), "-o", executable],
      { encoding: "utf8", timeout: 30_000 });
      expect(build.status, build.stderr).toBe(0);
      const output = join(work, "events.jsonl"), fd = openSync(output, "w");
      try { expect(spawnSync(executable, [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", fd] }).status).toBe(0); }
      finally { closeSync(fd); }
      return readFileSync(output, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record);
    } finally { rmSync(work, { recursive: true, force: true }); }
  }

  test("An interposed read lock cannot supply a handoff", () => {
    const events = runFixture("replaced-lock.c", ["-Wl,--wrap=pthread_rwlock_rdlock"]);
    expect(events.some(({ kind }) => kind === "threadstart")).toBe(true);
    expect(events.some(({ site }) => site === "replaced")).toBe(false);
  }, 30_000);

  test("Nested guards, first probes, errno, record limits, and loss reporting -O2", () => {
    const guards = runFixture("guards.c");
    expect(guards.filter(({ kind }) => kind === "threadstart")).toHaveLength(1);
    expect(guards.filter(({ kind }) => kind === "valuewrite").map(({ value }) => value)).toEqual(["1", "2"]);

    const firstProbe = runFixture("first-probe.c");
    expect(new Set(firstProbe.filter(({ kind, site }) => kind === "scopeenter" && site === "worker-scope").map(({ tid }) => tid)).size).toBe(3);
    expect(firstProbe.find(({ kind }) => kind === "status")?.value).toBe("0");

    const workerLoss = runFixture("worker-loss.c");
    const sites = new Map(["main", "worker"].map((id) => [id, {
      id, sourceId: "c", original: null, range: { start: 0, end: 1, startLine: 1, endLine: 1 },
      language: "c", label: id, callableId: null, resourceId: null,
    } satisfies TraceBundle["siteMap"][number]] as const));
    expect(collectRecords("run", sites, {
      command: [], execution: { pid: null, termination: "exited", code: "0", signal: null, elapsedNs: "1" },
      raw: workerLoss.map((event) => JSON.stringify(event)).join("\n") + "\n", stdout: "", stderr: "",
      stdoutTruncated: false, stderrTruncated: false, rawTruncated: false, controlledStop: false,
    }, { expectedParticipants: null }).reason).toContain("recorder reported dropped records");

    const hooks = runFixture("hook-errno.c", ["-Dsyscall=mock_syscall", "-Dpthread_key_delete=mock_pthread_key_delete",
      "native/generic/locks.c", "native/generic/lock-threads.c", "native/generic/lock-barriers.c"]);
    expect(hooks.filter(({ site }) => site === "sync-address")).toMatchObject([{ kind: "pointervalue" }]);
    expect(hooks.filter(({ site }) => site === "rust-wait")).toMatchObject([
      { kind: "barrierarrive", barrier: { participants: "1", status: null } },
      { kind: "barrierleave", barrier: { participants: null, status: "-1" } },
    ]);

    const limitEvents = runFixture("record-limit.c");
    expect(Math.max(...limitEvents.map((event) => Buffer.byteLength(JSON.stringify(event)) + 1))).toBeLessThanOrEqual(1024);

    const reused = runFixture("first-probe.c", ["-DWL_REUSE_TID", "-Dsyscall=mock_syscall", "-Wl,--wrap=witness_transport_thread_id"]);
    expect(Math.max(...reused.filter(({ kind }) => kind === "status").map(({ value }) => Number(value)))).toBeGreaterThanOrEqual(3);

    const late = runFixture("late.c");
    expect(late.map(({ kind }) => kind)).toEqual(["threadstart", "status", "threadend", "status"]);
    expect(late.at(-1)?.value).toBe("1");
  }, 120_000);

  test("Worker startup avoids the shared registry mutex -O2", () => {
    const directory = mkdtempSync(join(tmpdir(), "witness-thread-registry-order-"));
    try {
      const target = join(directory, "target");
      expect(spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wpedantic", "-pthread",
        "-I", "native/generic", "-I", "native/recorder", "tests/fixtures/native/threads/registry-order.c",
        "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
        "native/recorder/transport.c", "-ldl", "-o", target], { encoding: "utf8", timeout: 30_000 }).status).toBe(0);
      for (const mode of ["baseline", "safe-recorded", "early-recorded", "late-recorded"]) {
        const journalPath = join(directory, `${mode}-journal`);
        const events = openSync(join(directory, `${mode}-events`), "wx"), journal = openSync(journalPath, "wx");
        let run;
        try { run = spawnSync(target, [mode], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe", events, journal] }); }
        finally { closeSync(events); closeSync(journal); }
        expect(run.status, `${mode}: ${run.stderr}`).toBe(0);
        expect(run.stdout).toBe(`callbacks=2 shared-lifecycle-mutex=0 observed=${mode === "safe-recorded" ? 1 : 0}\n`);
        const journalText = readFileSync(journalPath, "utf8");
        const rows = journalText.trimEnd().split("\n").map((line) => JSON.parse(line) as { kind: string; site: string; pid: string });
        const handoffs = nativeThreadHandoffs(journalText, new Set(["first", "second", "join-first", "join-second"]), rows[0]!.pid, false);
        expect(handoffs.status).toBe("qualified");
        expect(handoffs.edges.map(({ kind }) => kind).sort()).toEqual(["create", "create", "join", "join"]);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);
});
