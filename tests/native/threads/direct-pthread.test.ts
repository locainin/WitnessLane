// What: Tests direct pthread misuse, destructors, detaches, function items, and journal-only threads.
// Why: Protects pthread lifecycle, custody, and misuse tracking across C and Rust binaries.
// Expected: Thread lifecycles, rejected unlocks, try-locks, and destructors are captured accurately and fail closed on gaps.

import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { nativeAccessEvidence } from "../../../src/core/evidence/native-access-context";
import { type NativeObservation, decodeNativeJournal, nativeObservationSchema, parseNativeObservations } from "../../../src/core/journal/records";
import { analyzeMutexJournal } from "../../../src/core/mutex/native/misuse";
import { orderingGraph } from "../../../src/core/ordering/graph";
import { readRecording } from "../../../src/core/recording/index";
import { recordedSystemChecks } from "../../../src/core/review/checks";
import { reviewRecording } from "../../../src/core/review/recording";
import { nativeThreadHandoffs } from "../../../src/core/thread/native/handoffs";
import { nativeThreadOrdering } from "../../../src/core/thread/native/order";
import { type TraceBundle, canonicalSiteMap, sha256, validateTraceValue } from "../../../src/core/trace";
import { collectRecords } from "../../../tools/capture/records/index";
import { type PthreadSample, cPointerSample, cPthreadSamples, rustPthreadSamples } from "../../fixtures/tools/capture/pthread-samples";
import { directPthreadOriginal as original, directPthreadOriginalHash as originalHash, lockRows, verifyRejectedWait } from "../../fixtures/tools/capture/pthread-verify";
import { sharedTestCache } from "../../fixtures/tools/observer/cache";
import { captureObserved } from "../../fixtures/tools/observer/capture";
import { resolveQualificationCli } from "../../fixtures/tools/qualification/capture";

describe("Direct pthread", () => {
  const executable = resolveQualificationCli();
  let compilerCache: string | undefined;

  beforeAll(() => { compilerCache = sharedTestCache(); });

  async function capture(path: string, control = false, arguments_: string[] = []) {
    if (!executable) throw new Error("Set WITNESS_TEST_CLI to the capture binary");
    const work = await mkdtemp(join(tmpdir(), "witness-direct-pthread-"));
    try {
      const child = spawnSync(resolve(executable), [path, "--no-tsan", ...(control ? ["--env", "WL_CONTROL=1"] : []), ...arguments_], {
        env: { ...process.env, XDG_STATE_HOME: join(work, "state"), XDG_CACHE_HOME: compilerCache!, DISPLAY: "", WAYLAND_DISPLAY: "" },
        encoding: "utf8", timeout: 60_000, maxBuffer: 512 * 1024,
      });
      expect(child.status, child.stderr).toBe(0);
      const recordingPath = child.stdout.trim();
      const text = await readFile(recordingPath, "utf8");
      const recording = await readRecording(text, "supervised");
      const manifest = JSON.parse(await readFile(join(dirname(recordingPath), "manifest.json"), "utf8")) as { buildCommands: string[][] };
      expect(recording.native?.envelope.observationProfile).toBe("observe");
      expect(manifest.buildCommands.flat().some((argument) => argument.includes("sanitize=thread"))).toBe(false);
      const journal = recording.native?.envelope.rawChannels?.native;
      expect(journal?.truncated).toBe(false);
      const rows = journal?.text.trim().split("\n").filter(Boolean)
        .map((line) => nativeObservationSchema.parse(JSON.parse(line) as unknown)) ?? [];
      return { recording, review: reviewRecording(recording), rows, text };
    } finally { await rm(work, { recursive: true, force: true }); }
  }

  async function verifySample(sample: PthreadSample): Promise<void> {
    const work = await mkdtemp(join(tmpdir(), "witness-pthread-sample-"));
    try {
      const path = join(work, `${sample.name}.${sample.extension}`);
      await writeFile(path, sample.source);
      const prefix = `${sample.extension}-${sample.name}`;
      const failed = await capture(path, false);
      expect(failed.recording.native?.output.stdout).toBe(`attempts=${sample.expected} status=1\n`);
      const check = failed.review.checks.find((item) => item.id === "invalid-mutex-operation");
      expect(check?.status, prefix).toBe("finding");
      expect(check?.findings, prefix).toHaveLength(sample.expected);
      const instances = new Set<string>();
      for (const finding of check?.findings ?? []) {
        const detail = finding.detail;
        if (!detail || detail.kind !== "mutex") throw new Error(`Missing mutex detail for ${prefix}`);
        expect(detail).toMatchObject({ mode: "pthread-errorcheck", statusCode: "1" });
        const site = failed.recording.timeline?.bundle.siteMap.find((item) => item.id === detail.operationSite);
        expect(site?.language).toBe(sample.extension === "c" ? "c" : "rust");
        expect(sample.source.split("\n")[(site?.original?.range.startLine ?? 0) - 1], prefix).toContain("CASE_ATTEMPT");
        const rows = lockRows(failed.rows, detail.instance);
        const acquired = rows.find((row) => row.kind === "lock-acquired" && row.status === "0");
        const rejected = rows.find((row) => row.kind === "lock-release-failed" && row.site === detail.operationSite && row.status === "1");
        expect(acquired?.tid).not.toBe(rejected?.tid);
        expect(rows.some((row) => row.kind === "lock-destroyed" && row.status === "0")).toBe(true);
        instances.add(detail.instance);
      }
      expect(instances.size).toBe(sample.lifetimes);

      const control = await capture(path, true);
      expect(control.recording.native?.output.stdout).toBe(`attempts=${sample.expected} status=0\n`);
      expect(control.review.checks.find((item) => item.id === "invalid-mutex-operation")).toMatchObject({ status: "incomplete", findings: [] });
      const controlSites = new Set(control.recording.timeline?.bundle.siteMap.filter((site) =>
        sample.source.split("\n")[(site.original?.range.startLine ?? 0) - 1]?.includes("CASE_ATTEMPT")).map((site) => site.id));
      const completed = control.rows.filter((row): row is Extract<NativeObservation, { lockId: string }> =>
        row.kind === "lock-released" && row.status === "0" && controlSites.has(row.site));
      expect(completed, prefix).toHaveLength(sample.expected);
    } finally { await rm(work, { recursive: true, force: true }); }
  }

  test("Verifies representative C, Rust, and pointer pthread samples", async () => {
    for (const sample of [...cPthreadSamples.slice(0, 2), ...rustPthreadSamples.slice(0, 2), cPointerSample]) {
      await verifySample(sample);
    }
  }, 300_000);

  test("Preserves c rejected unlock cycle", async () => {
    const path = "tests/fixtures/native/mutex/pthread-rejected-cycle.c";
    const control = await capture(path, false);
    const cycle = await capture(path, false, ["--deadline", "3", "--env", "WL_CYCLE=1"]);
    await verifyRejectedWait(control.text, false, "workers joined\n", "job->result = pthread_mutex_unlock");
    await verifyRejectedWait(cycle.text, true, "workers joined\n", "job->result = pthread_mutex_unlock");
  }, 120_000);

  test("Tracks native recursive owner and rejects ambiguous Rust targets", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-recursive-owner-"));
    try {
      const path = join(work, "pthread-recursive-owner.c");
      await writeFile(path, `#define _XOPEN_SOURCE 700
#include <pthread.h>
#include <stdlib.h>
static volatile unsigned value;
int main(void) {
    pthread_mutex_t mutex; pthread_mutexattr_t attributes;
    if (pthread_mutexattr_init(&attributes) || pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_RECURSIVE) ||
        pthread_mutex_init(&mutex, &attributes) || pthread_mutexattr_destroy(&attributes)) return EXIT_FAILURE;
    if (pthread_mutex_lock(&mutex) || pthread_mutex_lock(&mutex) || pthread_mutex_unlock(&mutex)) return EXIT_FAILURE;
    value = 7;
    if (pthread_mutex_unlock(&mutex)) return EXIT_FAILURE;
    value = 9;
    return pthread_mutex_destroy(&mutex) == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
`);
      const { recording, review } = await capture(path, false);
      expect(review.checks.find(({ id }) => id === "invalid-mutex-operation")).toMatchObject({ status: "incomplete", findings: [] });
      const trace = recording.timeline!;
      const contexts = nativeAccessEvidence(trace, recording.native?.envelope.rawChannels, recording.native?.envelope)?.contexts;
      const write = (v: string) => trace.orderedEvents.find((event) => event.kind === "valuewrite" && event.value === v);
      expect(contexts?.get(write("7")?.id ?? "")).toEqual([expect.objectContaining({ mode: "pthread-recursive" })]);
      expect(contexts?.get(write("9")?.id ?? "")).toEqual([]);
    } finally { await rm(work, { recursive: true, force: true }); }

    const ambPath = "tests/fixtures/native/mutex/pthread-ambiguous.rs";
    const amb = await capture(ambPath, false);
    expect(amb.review.checks.find(({ id }) => id === "invalid-mutex-operation")).toMatchObject({ status: "incomplete", findings: [] });
    expect(amb.recording.native?.envelope.compilerInventory?.skipped.some((site) => site.operation === "rust-indirect-call")).toBe(true);
  }, 150_000);

  test("Finds direct Rust unlock, Rust callback unlock, and C try-locks", async () => {
    const source = await readFile(original, "utf8");
    expect(createHash("sha256").update(source).digest("hex")).toBe(originalHash);
    const direct = await capture(original, false);
    const check = direct.review.checks.find((item) => item.id === "invalid-mutex-operation");
    expect(check?.status).toBe("finding");
    expect(check?.findings).toHaveLength(1);
    const detail = check?.findings[0]?.detail;
    if (!detail || detail.kind !== "mutex") throw new Error("Expected recorded mutex finding");
    expect(detail).toMatchObject({ mode: "pthread-errorcheck", statusCode: "1" });
    expect(direct.recording.timeline?.bundle.siteMap.find((site) => site.id === detail.operationSite)?.original?.range.startLine).toBe(98);

    const callbackPath = "tests/fixtures/native/mutex/pthread-mixed-callback.c";
    const cbFail = await capture(callbackPath, false);
    expect(cbFail.recording.native?.output.stdout).toBe("callback status=1\n");
    expect(cbFail.review.checks.find((item) => item.id === "invalid-mutex-operation")?.status).toBe("finding");
    const cbCtrl = await capture(callbackPath, true);
    expect(cbCtrl.review.checks.find((item) => item.id === "invalid-mutex-operation")).toMatchObject({ status: "incomplete", findings: [] });

    const tryRes = await capture("tests/fixtures/native/mutex/pthread-trylock.c", false);
    expect(tryRes.recording.native?.output.stdout).toBe("try=16,0\n");
    const attempts = tryRes.rows.filter((row) => row.kind === "lock-try-request");
    expect(attempts).toHaveLength(2);
    expect(tryRes.rows.find(({ seq }) => BigInt(seq) === BigInt(attempts[0]!.seq) + 1n)).toMatchObject({ kind: "lock-failed", status: "16" });
    expect(tryRes.rows.find(({ seq }) => BigInt(seq) === BigInt(attempts[1]!.seq) + 1n)).toMatchObject({ kind: "lock-acquired", status: "0" });
  }, 180_000);
});

describe("Thread destructor, detach, function item, and journal-only", () => {
  test("Retains mutex observations during thread cleanup and withholds join after late cleanup", async () => {
    const cleanupSource = `#include <pthread.h>
#include <stdint.h>
static pthread_key_t key;
static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static void destructor(void *arg) { (void)arg; pthread_mutex_lock(&mutex); pthread_mutex_unlock(&mutex); }
__attribute__((constructor)) static void init_key(void) { (void)pthread_key_create(&key, destructor); }
static void *worker(void *unused) { (void)unused; pthread_setspecific(key, (void *)(uintptr_t)1); return NULL; }
int main(void) { pthread_t t; if (pthread_create(&t, NULL, worker, NULL)) return 1; return pthread_join(t, NULL); }
`;
    const clean = await captureObserved(cleanupSource);
    const trace = clean.recording.timeline!;
    const journal = clean.recording.native!.envelope.rawChannels!.native;
    const sites = new Set(trace.bundle.siteMap.map(({ id }) => id));
    const decoded = decodeNativeJournal(journal.text, sites, journal.truncated);
    const returned = decoded.records.find((record) => record.kind === "thread-function-return");
    const release = decoded.records.find((record) => record.kind === "lock-released" && record.tid === returned?.tid);
    expect(release && BigInt(release.seq) > BigInt(returned!.seq)).toBe(true);
    expect(parseNativeObservations(journal.text, sites)).not.toBeNull();
    expect(analyzeMutexJournal(decoded, { pid: trace.bundle.process.nativeId }).evaluatedOperations).toBe(2);
    expect(nativeThreadHandoffs(journal.text, sites, trace.bundle.process.nativeId, journal.truncated).edges
      .find((edge) => edge.kind === "join")?.before.seq).toBe(release?.seq);

    const lateSource = `#define _GNU_SOURCE
#include <pthread.h>
#include <stdint.h>
#include <errno.h>
#include <stdlib.h>
static pthread_key_t key;
static pthread_mutex_t mutex;
static void destructor(void *unused) { (void)unused; if (pthread_mutex_lock(&mutex)) abort(); if (pthread_mutex_lock(&mutex) != EDEADLK) abort(); if (pthread_mutex_unlock(&mutex)) abort(); }
static void *worker(void *unused) { (void)unused; if (pthread_setspecific(key, (void *)(uintptr_t)1)) abort(); return NULL; }
int main(void) {
    pthread_mutexattr_t attr; pthread_t t;
    if (pthread_mutexattr_init(&attr) || pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK) || pthread_mutex_init(&mutex, &attr)) return 1;
    if (pthread_mutex_lock(&mutex) || pthread_mutex_destroy(&mutex) != EBUSY || pthread_mutex_unlock(&mutex)) return 2;
    if (pthread_key_create(&key, destructor) || pthread_create(&t, NULL, worker, NULL) || pthread_join(t, NULL)) return 3;
    return pthread_mutex_destroy(&mutex);
}
`;
    const late = await captureObserved(lateSource);
    const lateTrace = late.recording.timeline!, lateEnv = late.recording.native!.envelope;
    expect(lateTrace.hasRepresentedEvidenceLoss).toBe(true);
    const evaluated = recordedSystemChecks(lateTrace, lateEnv, true);
    expect(evaluated.diagnostics.map(({ detail }) => detail?.kind === "mutex" ? detail.subtype : null)).toEqual(["destroy-busy", "rejected-relock"]);
    expect([...orderingGraph(lateTrace, lateEnv.rawChannels, lateEnv).edges.values()].flat().some(({ kind }) => kind === "thread-join")).toBe(false);
  }, 150_000);

  test("Retires detached workers and captures source detach", async () => {
    const directory = mkdtempSync(join(tmpdir(), "witness-detach-"));
    try {
      const target = join(directory, "target");
      expect(spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wpedantic", "-pthread",
        "-I", "native/generic", "-I", "native/recorder", "tests/fixtures/native/threads/detach.c",
        "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
        "native/recorder/transport.c", "-Wl,--wrap=pthread_detach", "-o", target], { encoding: "utf8", timeout: 30_000 }).status).toBe(0);
      const path = join(directory, "journal"), journalFd = openSync(path, "wx"), eventsFd = openSync(join(directory, "events"), "wx");
      try { expect(spawnSync(target, [], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe", eventsFd, journalFd] }).status).toBe(0); }
      finally { closeSync(eventsFd); closeSync(journalFd); }
      const rows = readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
      expect(rows.filter((row) => row["kind"] === "thread-function-return").map((row) => row["site"])).toEqual(["running", "finished", "joinable"]);
      expect(rows.find((row) => row["kind"] === "join-end")?.["status"]).toBe("0");
    } finally { rmSync(directory, { recursive: true, force: true }); }

    const source = `#include <pthread.h>\n#include <semaphore.h>\n#include <stdio.h>\nstatic sem_t start, done;\nstatic void *work(void *unused) { (void)unused; if (sem_wait(&start) || sem_post(&done)) return (void *)1; return NULL; }\nint main(void) { pthread_t t; if (sem_init(&start, 0, 0) || sem_init(&done, 0, 0) || pthread_create(&t, NULL, work, NULL) || pthread_detach(t) || sem_post(&start) || sem_wait(&done)) return 1; puts("detached"); return 0; }\n`;
    const { recording } = await captureObserved(source);
    expect(recording.native?.output.stdout).toBe("detached\n");
    expect(recording.timeline?.bundle.siteMap.some((site) => site.label === "thread-detach")).toBe(true);
  }, 120_000);

  test("Function item records worker memory and journal-only workers register -O2", async () => {
    const fnSource = `use std::sync::atomic::{AtomicU32, Ordering};
static VALUE: AtomicU32 = AtomicU32::new(0);
#[inline(never)] fn worker() { VALUE.store(42, Ordering::SeqCst); }
fn main() { std::thread::spawn(worker).join().unwrap(); assert_eq!(VALUE.load(Ordering::SeqCst), 42); }
`;
    const { recording } = await captureObserved(fnSource);
    const write = recording.timeline!.orderedEvents.find((event) => event.kind === "valuewrite" && event.value === "42");
    expect(write).toBeDefined();
    expect(recording.timeline!.bundle.siteMap.find(({ id }) => id === write!.siteId)?.language).toBe("rust");

    interface Row { kind: string; pid: string; tid: string; site: string; seq: string; observationOrder: string }
    const work = mkdtempSync(join(tmpdir(), "wl-journal-thread-"));
    try {
      const executable = join(work, "target");
      expect(spawnSync("clang", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-pthread", "-O2",
        "-I", resolve("native/generic"), "-I", resolve("native/recorder"), resolve("tests/fixtures/native/threads/journal-only.c"),
        resolve("native/generic/locks.c"), resolve("native/generic/lock-threads.c"), resolve("native/generic/lock-barriers.c"),
        resolve("native/recorder/witness.c"), resolve("native/recorder/witness-events.c"), "-DWITNESS_TRANSPORT_TEST_LEGACY",
        resolve("native/recorder/transport.c"), "-o", executable], { encoding: "utf8", timeout: 30_000 }).status).toBe(0);
      const eventPath = join(work, "events.jsonl"), journalPath = join(work, "journal.jsonl");
      const eventsFd = openSync(eventPath, "w"), journalFd = openSync(journalPath, "w");
      let target;
      try { target = spawnSync(executable, [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", eventsFd, journalFd] }); }
      finally { closeSync(eventsFd); closeSync(journalFd); }
      expect(target.status, target.stderr).toBe(0);
      const eventText = readFileSync(eventPath, "utf8"), journalText = readFileSync(journalPath, "utf8");
      const events = eventText.trim().split("\n").map((line) => JSON.parse(line) as Row);
      const journal = journalText.trim().split("\n").map((line) => JSON.parse(line) as Row);
      const sites = new Set([...events, ...journal].map(({ site }) => site));
      const handoffs = nativeThreadHandoffs(journalText, sites, String(target.pid), false);
      expect(handoffs.status).toBe("qualified");
      expect(handoffs.edges.map(({ kind }) => kind).sort()).toEqual(["create", "join"]);
      const siteMap: TraceBundle["siteMap"] = [...sites].map((id) => ({
        id, sourceId: "c", original: null, range: { start: 0, end: 1, startLine: 1, endLine: 1 },
        language: "c", label: id, callableId: null, resourceId: null,
      }));
      const collected = collectRecords("run", new Map(siteMap.map((site) => [site.id, site])), {
        command: [], execution: { pid: String(target.pid), termination: "exited", code: "0", signal: null, elapsedNs: "1" },
        raw: eventText, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, rawTruncated: false, controlledStop: false,
      }, { expectedParticipants: null });
      const bundle: TraceBundle = {
        schemaVersion: 1, origin: "native-recording", runId: "run",
        process: { id: "process", nativeId: String(target.pid) }, recorder: { name: "recorder", version: "1" }, toolchain: "test",
        instrumentation: { name: "test", version: "1", siteMapHash: await sha256(canonicalSiteMap(siteMap)) },
        coverage: { ...collected.coverage, sequenceOrigin: 1, memory: { status: "enabled", instrumentedSites: 0 } },
        sources: [{ id: "c", text: "x\n", sha256: await sha256("x\n") }], siteMap, callables: [], resources: [],
        resourceInstances: [], threads: collected.threads, calls: collected.calls, events: collected.events, relations: collected.relations,
        supervisor: { termination: "exited", code: "0", completeness: "complete", reason: null },
      };
      const trace = await validateTraceValue(bundle);
      const channels = { events: { text: eventText, truncated: false }, native: { text: journalText, truncated: false } };
      expect(nativeAccessEvidence(trace, channels)).not.toBeNull();
      expect(nativeThreadOrdering(trace, channels).handoffs).toHaveLength(0);
    } finally { rmSync(work, { recursive: true, force: true }); }
  }, 120_000);
});
