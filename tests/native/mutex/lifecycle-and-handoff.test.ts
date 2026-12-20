// What: Tests mutex handoff, heap order, custody, misuse, registry, and recorder failures.
// Why: Exercises real compiled C binaries and native lock hooks to catch ABI, registry, or custody regressions.
// Expected: Qualified mutexes produce exact handoff/ordering edges; misuse, escapes, or recorder faults fail closed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compilerSiteId } from "../../../src/core/capture/compiler-inventory";
import { nativeAccessEvidence } from "../../../src/core/evidence/native-access-context";
import { heapChecks } from "../../../src/core/heap/recorded/checks";
import { parseNativeObservations } from "../../../src/core/journal/records";
import { nativeMutexHandoffs } from "../../../src/core/mutex/native/handoffs";
import { nativeMutexLinks } from "../../../src/core/mutex/native/order";
import { providerReceipt } from "../../fixtures/qualification/mutex/evidence";
import { candidateOrderingGraph } from "../../../src/core/ordering/candidates";
import { orderingPath } from "../../../src/core/ordering/graph";
import { run as supervise } from "../../../tools/capture/supervisor";
import { analyzeRawMutexJournal } from "../../fixtures/core/mutex";
import type { RawNativeRow } from "../../fixtures/core/native";
import { captureObserved, strictSource } from "../../fixtures/tools/observer/capture";

describe("Lock recorder failure", () => {
  for (const mode of ["fd", "malloc", "capacity", "application"] as const) {
    test(`Reports ${mode} failure -O2`, () => {
      const work = mkdtempSync(join(tmpdir(), "witness-lock-failure-"));
      try {
        const executable = join(work, "target");
        const build = spawnSync("clang", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-pthread", "-DWITNESS_MUTEX_LIMIT=1", "-O2",
          "-I", resolve("native/recorder"), "-I", resolve("native/generic"),
          resolve("tests/fixtures/native/recorder/lock-failure.c"), resolve("native/recorder/witness.c"),
          resolve("native/recorder/witness-events.c"), "-DWITNESS_TRANSPORT_TEST_LEGACY", resolve("native/recorder/transport.c"),
          resolve("native/generic/locks.c"), resolve("native/generic/lock-threads.c"), resolve("native/generic/lock-barriers.c"),
          "-Wl,--wrap=malloc,--wrap=calloc", "-ldl", "-o", executable], { encoding: "utf8", timeout: 30_000 });
        expect(build.status, build.stderr).toBe(0);
        const eventFd = openSync(join(work, "events"), "w");
        const nativeFd = openSync(mode === "fd" ? "/dev/full" : join(work, "native"), "w");
        let target;
        try { target = spawnSync(executable, [mode], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe", eventFd, nativeFd] }); }
        finally { closeSync(eventFd); closeSync(nativeFd); }
        expect(target.error).toBeUndefined();
        expect(target.signal).toBe(mode === "application" ? "SIGABRT" : null);
        if (mode !== "application") expect(target.status, target.stderr).toBe(0);
      } finally { rmSync(work, { recursive: true, force: true }); }
    }, 60_000);
  }
});

describe("Mutex handoff", () => {
  function compileTarget(dir: string, fixture = "handoff.c"): string {
    const executable = join(dir, "target");
    const compile = spawnSync("cc", ["-std=c11", "-O0", "-Wall", "-Wextra", "-Werror", "-pthread",
      "-I", "native/generic", "-I", "native/recorder", `tests/fixtures/native/mutex/${fixture}`,
      "native/generic/locks.c", "native/generic/lock-threads.c", "native/generic/lock-barriers.c",
      "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
      "native/recorder/transport.c", "-Wl,--wrap=pthread_mutex_unlock", "-o", executable], { encoding: "utf8", timeout: 30_000 });
    expect(compile.status, compile.stderr).toBe(0);
    return executable;
  }

  function runTarget(dir: string, executable: string, mode?: string): { raw: string; stdout: string } {
    const rawPath = join(dir, `native-${mode ?? "default"}.jsonl`);
    const fd = openSync(rawPath, "wx");
    const eventsFd = openSync(join(dir, `events-${mode ?? "default"}.jsonl`), "wx");
    let stdout = "";
    try {
      const run = spawnSync(executable, mode ? [mode] : [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", eventsFd, fd] });
      expect(run.status, run.stderr).toBe(0);
      stdout = run.stdout;
    } finally { closeSync(fd); closeSync(eventsFd); }
    return { raw: readFileSync(rawPath, "utf8"), stdout };
  }

  test("Captures mutex handoff", () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-mutex-handoff-"));
    try {
      const { raw, stdout } = runTarget(dir, compileTarget(dir));
      expect(stdout).toBe("2\n");
      const records: RawNativeRow[] = raw.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
      const created = records.find((record) => record.kind === "lock-created");
      const release = records.find((record) => record.kind === "lock-release-start" && record.site === "unlock-first");
      const completion = records.find((record) => record.kind === "lock-released" && record.site === "unlock-first");
      const first = records.find((record) => record.kind === "lock-acquired" && record.site === "lock-first");
      const second = records.find((record) => record.kind === "lock-acquired" && record.site === "lock-second");
      expect(created?.handoff).toBe("normal-private-v1");
      expect(first?.predecessorToken).toBe("0");
      expect(release?.releaseToken).toBe("1");
      expect(completion?.releaseToken).toBe("1");
      expect(second?.predecessorToken).toBe("1");
      expect(records.indexOf(second!)).toBeLessThan(records.indexOf(completion!));
      const sites = new Set(records.map((record) => record.site!));
      expect(parseNativeObservations(raw, sites)).not.toBeNull();
      const qualified = nativeMutexHandoffs(raw, sites, false);
      expect(qualified.status).toBe("qualified");
      expect(qualified.edges).toHaveLength(1);
      expect(qualified.edges[0]).toMatchObject({
        lockId: created?.lockId, token: "1",
        release: { site: "unlock-first" }, completion: { site: "unlock-first" }, acquire: { site: "lock-second" },
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  test("Rejects foreign handoff", () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-foreign-release-"));
    try {
      const { raw, stdout } = runTarget(dir, compileTarget(dir, "foreign-release.c"));
      expect(stdout).toBe("rejected=1\n");
      const records: RawNativeRow[] = raw.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
      expect(records.find((record) => record.kind === "lock-release-start" && record.site === "foreign-release")?.releaseToken).toBeUndefined();
      expect(nativeMutexHandoffs(raw, new Set(records.map((record) => record.site!)), false).status).toBe("incomplete");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  test("Restores mutex ownership on timeout and cancellation", async () => {
    const source = await readFile("tests/fixtures/native/mutex/condition-waits.c", "utf8");
    const { recording } = await captureObserved(source);
    const journal = recording.native!.envelope.rawChannels!.native;
    const sites = new Set(recording.timeline!.bundle.siteMap.map(({ id }) => id));
    const handoffs = nativeMutexHandoffs(journal, sites, journal.truncated);
    expect(handoffs.status, handoffs.reason ?? "").toBe("qualified");
    // Each timeout releases and reacquires the same lock on the parent
    const edges = handoffs.edges;
    expect(edges.slice(0, 2).map(({ token, owner, acquire }) => [token, owner.tid === acquire.tid]))
      .toEqual([["1", true], ["2", true]]);
    // The worker must regain ownership before its user cleanup unlocks
    const transfers = edges.filter(({ owner, acquire }) => owner.tid !== acquire.tid);
    expect(transfers).toHaveLength(3);
    expect(transfers[2]!.acquire.tid).toBe(transfers[0]!.acquire.tid);
  }, 120_000);

  test("Rejected waits preserve the original owner", async () => {
    const { recording } = await captureObserved(`#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <time.h>
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
int main(void) {
    const struct timespec invalid = {0, 1000000000L};
    if (pthread_mutex_lock(&gate)) return 1;
    errno = EDOM;
    if (pthread_cond_timedwait(&changed, &gate, &invalid) != EINVAL || errno != EDOM) return 2;
    const struct timespec expired = {0, 0};
    if (pthread_cond_clockwait(&changed, &gate, CLOCK_THREAD_CPUTIME_ID, &expired) != EINVAL || errno != EDOM) return 3;
    return pthread_mutex_unlock(&gate);
}
`);
    const journal = recording.native!.envelope.rawChannels!.native;
    const sites = new Set(recording.timeline!.bundle.siteMap.map(({ id }) => id));
    expect(recording.timeline!.bundle.supervisor.code).toBe("0");
    expect(journal.text).not.toContain('"kind":"lock-coverage-lost"');
    expect(journal.text).not.toContain('"predecessorToken":"1"');
    expect(journal.text.match(/"kind":"lock-release-start"/g)).toHaveLength(1);
    expect(nativeMutexHandoffs(journal, sites, journal.truncated))
      .toMatchObject({ status: "qualified", edges: [] });
  }, 120_000);

  test("Private special mutex waits preserve ownership without handoff tokens", async () => {
    const { recording } = await captureObserved(`#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <time.h>
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int check(int type) {
    pthread_mutex_t gate;
    pthread_mutexattr_t attr;
    const struct timespec expired = {0, 0};
    if (pthread_mutexattr_init(&attr) || pthread_mutexattr_settype(&attr, type) ||
        pthread_mutex_init(&gate, &attr) || pthread_mutexattr_destroy(&attr)) return 1;
    if (pthread_mutex_lock(&gate)) return 2;
    errno = EDOM;
    if (pthread_cond_timedwait(&changed, &gate, &expired) != ETIMEDOUT || errno != EDOM) return 3;
    if (pthread_mutex_unlock(&gate)) return 4;
    return pthread_mutex_destroy(&gate);
}
int main(void) {
    return check(PTHREAD_MUTEX_RECURSIVE) || check(PTHREAD_MUTEX_ERRORCHECK);
}
`);
    expect(recording.timeline!.bundle.supervisor.code).toBe("0");
    const journal = recording.native!.envelope.rawChannels!.native;
    const sites = new Set(recording.timeline!.bundle.siteMap.map(({ id }) => id));
    expect(parseNativeObservations(journal, sites)?.locks.size).toBe(2);
    expect(journal.text.match(/"kind":"lock-acquired"/g)).toHaveLength(4);
    expect(journal.text).not.toMatch(/releaseToken|predecessorToken/);
  }, 120_000);

  test("Scopes mutex modes", () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-mutex-modes-"));
    try {
      const executable = compileTarget(dir);
      for (const mode of ["normal", "recursive", "shared", "robust"]) {
        const { raw } = runTarget(dir, executable, mode);
        const records: RawNativeRow[] = raw.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
        const created = records.find((record) => record.kind === "lock-created");
        const lock = records.find((record) => record.kind === "lock-acquired");
        const release = records.find((record) => record.kind === "lock-release-start");
        expect(created?.handoff).toBe(mode === "normal" ? "normal-private-v1" : undefined);
        expect(lock?.predecessorToken).toBe(mode === "normal" ? "0" : undefined);
        expect(release?.releaseToken).toBe(mode === "normal" ? "1" : undefined);
        expect(parseNativeObservations(raw, new Set(records.map((record) => record.site!)))).not.toBeNull();
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});

describe("Mutex heap order", () => {
  test("Orders safe heap operations", async () => {
    const source = `#include <pthread.h>
#include <stdlib.h>
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static void *worker(void *unused) {
    (void)unused;
    if (pthread_mutex_lock(&gate) != 0) abort();
    unsigned char *value = malloc(8);
    if (!value) abort();
    *value = 7;
    free(value);
    if (pthread_mutex_unlock(&gate) != 0) abort();
    return NULL;
}
int main(void) {
    pthread_t first, second;
    if (pthread_create(&first, NULL, worker, NULL) != 0) return 1;
    if (pthread_create(&second, NULL, worker, NULL) != 0) return 1;
    if (pthread_join(first, NULL) != 0) return 1;
    if (pthread_join(second, NULL) != 0) return 1;
    return 0;
}
`;
    await strictSource(source, "C");
    const { recording } = await captureObserved(source);
    if (!recording.timeline || !recording.native?.envelope.rawChannels) throw new Error("Expected native recording channels");
    const trace = recording.timeline;
    const channels = recording.native.envelope.rawChannels;
    expect(trace.orderedEvents.filter(({ kind }) => kind === "heapallocate")).toHaveLength(2);
    const link = nativeMutexLinks(trace, channels).find(({ handoff }) => handoff.owner.tid !== handoff.acquire.tid);
    if (!link) throw new Error("Expected a cross-thread mutex handoff");
    const threads = new Map(trace.bundle.threads.map(({ id, nativeId }) => [id, nativeId]));
    const released = trace.orderedEvents.find(({ kind, threadId }) => kind === "heapfreecomplete" && threads.get(threadId) === link.handoff.owner.tid);
    const allocated = trace.orderedEvents.find(({ kind, threadId }) => kind === "heapallocate" && threads.get(threadId) === link.handoff.acquire.tid);
    const path = orderingPath(candidateOrderingGraph(trace, channels), released!.id, allocated!.id, { remaining: 10_000 });
    expect(path?.some(({ kind }) => kind === "mutex-handoff")).toBe(true);
    const damaged = structuredClone(channels);
    const rows = damaged.native.text.trimEnd().split("\n").map((line) => JSON.parse(line));
    rows.find((row) => row.kind === "lock-acquired" && row.tid === link.handoff.acquire.tid && row.seq === link.handoff.acquire.seq).predecessorToken = "999999";
    damaged.native.text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    expect(nativeMutexLinks(trace, damaged, { ...recording.native.envelope, rawChannels: damaged })).toEqual([]);
    expect(heapChecks(trace, channels)["heap-use-after-free"]).toMatchObject({ status: "incomplete", findings: [], evaluatedOccurrences: 2 });
  }, 120_000);
});

describe("Mutex lifecycle custody", () => {
  async function singleThreadSource(): Promise<string> {
    const original = await readFile("tests/fixtures/native/mutex/direct-provider.c", "utf8");
    return original
      .replace("static void *worker(void *argument) {\n    return argument;\n}\n\n", "")
      .replace("    pthread_t thread;\n    if (pthread_create(&thread, NULL, worker, NULL)) return 10;\n" +
        "    if (pthread_join(thread, NULL)) return 11;\n", "");
  }

  test("Proves closed ERRORCHECK lifetime and withholds escapes or shared attributes", async () => {
    const base = await singleThreadSource();
    const closed = await captureObserved(base);
    expect(closed.inventory.cThreadCustody).toBeDefined();
    expect(providerReceipt(closed.recording.timeline!, closed.recording.native!.envelope.rawChannels!.events.text))
      .toMatchObject({ cThreadCustody: true });

    const invalidCases = [
      base.replace("static pthread_mutex_t guard;", "static pthread_mutex_t guard;\nstatic pthread_mutex_t *exposed;")
        .replace("pthread_mutexattr_t attributes;", "pthread_mutexattr_t attributes;\n    exposed = &guard;"),
      base.replace("if (pthread_mutexattr_settype", "if (pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_SHARED)) return 12;\n    if (pthread_mutexattr_settype"),
      base.replace("pthread_mutexattr_t attributes;", "pthread_mutexattr_t attributes;\n    if (!pthread_equal(pthread_self(), pthread_self())) return 12;"),
    ];
    for (const source of invalidCases) {
      const captured = await captureObserved(source);
      expect(captured.inventory.cThreadCustody).toBeUndefined();
      expect(providerReceipt(captured.recording.timeline!, captured.recording.native!.envelope.rawChannels!.events.text)).toBeNull();
    }
  }, 120_000);
});

describe("Mutex misuse", () => {
  test("Captures rejected mutex and qualifies mutex lifetimes", () => {
    const directory = mkdtempSync(join(tmpdir(), "witness-mutex-misuse-"));
    try {
      const misuseExe = join(directory, "misuse");
      expect(spawnSync("cc", ["-std=c11", "-O0", "-Wall", "-Wextra", "-Werror", "-pthread",
        "-I", "native/generic", "-I", "native/recorder", "tests/fixtures/native/mutex/misuse.c",
        "native/generic/locks.c", "native/generic/lock-threads.c", "native/generic/lock-barriers.c",
        "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
        "native/recorder/transport.c", "-o", misuseExe], { encoding: "utf8", timeout: 30_000 }).status).toBe(0);
      for (const mode of ["broken", "safe"] as const) {
        const raw = join(directory, `native-${mode}.jsonl`);
        const nativeFd = openSync(raw, "wx");
        const eventsFd = openSync(join(directory, `events-${mode}.jsonl`), "wx");
        let result;
        try { result = spawnSync(misuseExe, [mode], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", eventsFd, nativeFd] }); }
        finally { closeSync(eventsFd); closeSync(nativeFd); }
        expect(result.status, result.stderr).toBe(0);
        const journal = readFileSync(raw, "utf8");
        const rows = journal.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
        const analysis = analyzeRawMutexJournal(journal, new Set(rows.map((row) => row["site"]!)), { pid: rows[0]!["pid"]!, truncated: false });
        expect(analysis.findings.map((item) => item.subtype)).toEqual(mode === "broken" ? ["rejected-relock", "rejected-unlock"] : []);
      }

      const lifeExe = join(directory, "lifecycle");
      expect(spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wpedantic", "-pthread",
        "-I", "native/generic", "-I", "native/recorder", "tests/fixtures/native/mutex/lifecycle.c",
        "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
        "native/recorder/transport.c", "-Wl,--wrap=pthread_mutex_lock", "-Wl,--wrap=pthread_mutex_destroy",
        "-o", lifeExe], { encoding: "utf8", timeout: 30_000 }).status).toBe(0);
      for (const [mode, expectedSubtype, expectedSite] of [
        ["lock-after", "operation-after-destroy", "lock-after"],
        ["double-destroy", "operation-after-destroy", "destroy-second"],
        ["destroy-busy", "destroy-busy", "destroy-busy"],
        ["reinit-observed", null, null],
        ["reinit-unobserved", null, null],
      ] as const) {
        const raw = join(directory, `life-${mode}.jsonl`);
        const nativeFd = openSync(raw, "wx");
        const eventsFd = openSync(join(directory, `life-events-${mode}.jsonl`), "wx");
        try { expect(spawnSync(lifeExe, [mode], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", eventsFd, nativeFd] }).status).toBe(0); }
        finally { closeSync(eventsFd); closeSync(nativeFd); }
        const journal = readFileSync(raw, "utf8");
        const rows = journal.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
        const analysis = analyzeRawMutexJournal(journal, new Set(rows.map((row) => row["site"]!)), {
          pid: rows[0]!["pid"]!, truncated: false, closedLifetimes: new Set(["destroy-first", "destroy-second", "lock-after"]),
        });
        expect(analysis.findings.map((item) => [item.subtype, item.operationSite])).toEqual(expectedSite ? [[expectedSubtype, expectedSite]] : []);
        if (mode === "reinit-unobserved") expect(journal).toContain('"kind":"lock-coverage-lost"');
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);
});

describe("Mutex registry", () => {
  function compile(directory: string, limit?: number): string {
    const target = join(directory, `target-${limit ?? "default"}`);
    const result = spawnSync("clang", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-pthread",
      ...(limit === undefined ? [] : [`-DWITNESS_MUTEX_LIMIT=${limit}`]),
      "-I", "native/generic", "-I", "native/recorder", "tests/fixtures/native/mutex/registry.c",
      "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
      "native/recorder/transport.c", "-ldl", "-o", target], { encoding: "utf8", timeout: 30_000 });
    expect(result.status, result.stderr).toBe(0);
    return target;
  }

  function runMode(directory: string, target: string, mode: string): string {
    const eventsPath = join(directory, `${mode}-events`), journalPath = join(directory, `${mode}-journal`);
    const eventsFd = openSync(eventsPath, "w"), journalFd = openSync(journalPath, "w");
    let result;
    try { result = spawnSync(target, [mode], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe", eventsFd, journalFd] }); }
    finally { closeSync(eventsFd); closeSync(journalFd); }
    expect(result.status, `${mode}: ${result.stderr}`).toBe(0);
    return readFileSync(journalPath, "utf8");
  }

  test("Reports capacity loss and preserves pinned and concurrent C/Rust identities", async () => {
    const directory = mkdtempSync(join(tmpdir(), "mutex-registry-"));
    try {
      const cap = await supervise([compile(directory, 320), "capacity"], process.cwd(), process.env, 30_000, 64 * 1024, [],
        undefined, undefined, undefined, undefined, { recorded: true });
      expect(cap.execution, cap.stderr).toMatchObject({ termination: "exited", code: "0", signal: null });
      expect(cap.nativeTruncated).toBe(true);
      const capRows = cap.native!.trimEnd().split("\n").map((line) => JSON.parse(line) as { kind: string; site: string });
      expect(capRows.filter(({ kind, site }) => kind === "lock-created" && site === "recovered")).toHaveLength(1);

      const defaultBin = compile(directory);
      const pinnedRows = runMode(directory, defaultBin, "pinned").trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
      expect(pinnedRows.map(({ kind }) => kind)).toEqual(["lock-created", "lock-destroyed", "lock-created", "lock-destroyed"]);
      expect(pinnedRows[0]!["address"]).toBe(pinnedRows[2]!["address"]);
      expect(pinnedRows[0]!["lockId"]).not.toBe(pinnedRows[2]!["lockId"]);

      const concRows = runMode(directory, defaultBin, "concurrent").trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
      const creations = concRows.filter(({ kind }) => kind === "lock-created");
      expect(creations).toHaveLength(8 * 16 * 4 * 2);
      expect(new Set(creations.map(({ lockId }) => lockId)).size).toBe(creations.length);
      expect(concRows.some(({ kind }) => kind === "lock-coverage-lost")).toBe(false);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);
});

describe("Static mutex custody", () => {
  const escaped = `
  int (*release)(pthread_mutex_t *) = (int (*)(pthread_mutex_t *))dlsym(RTLD_DEFAULT, "pthread_mutex_unlock");
  int (*acquire)(pthread_mutex_t *) = (int (*)(pthread_mutex_t *))dlsym(RTLD_DEFAULT, "pthread_mutex_lock");
  if (!release || !acquire || release(&guard)) return 2;
  value = 7;
  if (acquire(&guard)) return 3;
`;
  const lookup = `if (!dlsym(RTLD_DEFAULT, "pthread_mutex_unlock")) return 8;`;

  for (const [name, operations, qualified] of [
    ["closed", lookup, true],
    ["escaped", escaped, false],
  ] as const) {
    test(`Records ${name} static mutex custody`, async () => {
      const source = `#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
static pthread_mutex_t guard = PTHREAD_MUTEX_INITIALIZER;
static unsigned value;
int main(void) {
  if (pthread_mutex_lock(&guard)) return 1;
  if (pthread_mutex_trylock(&guard) != EBUSY) return 5;
  ${operations}
  value = 9;
  if (pthread_mutex_unlock(&guard)) return 4;
  return value != 9;
}
`;
      const { recording, inventory } = await captureObserved(source);
      if (!recording.timeline || !recording.native) throw new Error("Expected native evidence");
      const accesses = recording.timeline.orderedEvents.filter((event) => event.kind === "valuewrite" && event.value === (qualified ? "9" : "7"));
      expect(accesses).toHaveLength(1);
      const contexts = nativeAccessEvidence(recording.timeline, recording.native.envelope.rawChannels)?.contexts ?? null;
      const journal = recording.native.envelope.rawChannels?.native.text ?? "";
      if (qualified) {
        expect(contexts?.get(accesses[0]!.id)).toHaveLength(1);
        const site = inventory.sites.find((item) => item.kind === "pthread" && item.closedLockSite);
        expect(site).toMatchObject({ operation: "pthread_mutex_lock", closedLockSite: expect.stringMatching(/^c-lock-request-/) });
        expect(journal).toContain(`"site":"${compilerSiteId(site!)}"`);
        expect(journal).not.toContain('"kind":"lock-coverage-lost"');
      } else {
        expect(inventory.sites.some((item) => item.kind === "pthread" && item.closedLockSite)).toBe(false);
        expect(contexts?.has(accesses[0]!.id) ?? false).toBe(true);
      }
    }, 120_000);
  }
});
