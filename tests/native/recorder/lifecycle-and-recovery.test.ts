// What: Tests native recorder errno preservation, fork suppression, cancellation, fault survival, reservations, lock modes, and loss recovery.
// Why: Exercises real compiled C recorder and transport code to catch ABI, signal, fork, or loss-reporting regressions.
// Expected: Normal records preserve errno and thread state; faults, forks, and loss conditions fail closed cleanly.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assessProcessBoundaryCoverage } from "../../../src/core/coverage/process-boundary";
import { readRecording } from "../../../src/core/recording/index";
import { reviewRecording } from "../../../src/core/review/recording";
import { run } from "../../../tools/capture/supervisor";
import { heapRecording } from "../../fixtures/core/heap";
import { captureObserved } from "../../fixtures/tools/observer/capture";

const root = fileURLToPath(new URL("../../..", import.meta.url));

describe("Recorder", () => {
  function buildLegacyProbe(work: string, sourceText: string): string {
    const source = join(work, "probe.c"), executable = join(work, "probe");
    writeFileSync(source, sourceText);
    const build = spawnSync("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-pthread", "-I", join(root, "native/recorder"),
      source, join(root, "native/recorder/witness.c"), join(root, "native/recorder/witness-events.c"),
      "-DWITNESS_TRANSPORT_TEST_LEGACY", join(root, "native/recorder/transport.c"), "-o", executable], { encoding: "utf8", timeout: 30_000 });
    expect(build.status, build.stderr).toBe(0);
    return executable;
  }

  test("event output preserves errno and retains large CAS records", () => {
    const work = mkdtempSync(join(tmpdir(), "witness-errno-"));
    try {
      const longSite = "g-c-casaddr8-" + "a".repeat(50);
      const executable = buildLegacyProbe(work, `#include <errno.h>
#include <stdint.h>
#include <unistd.h>
#include "witness.h"
int main(int argc, char **argv) {
    (void)argv;
    if (argc > 1) close(3);
    errno = EDOM;
    (void)witness_thread_id();
    if (errno != EDOM) return 2;
    witness_event(WITNESS_READ, "site", 7, 0);
    witness_compare_exchange("${longSite}", UINT64_MAX, UINT64_MAX - 1, UINT64_MAX - 2, UINT64_MAX - 3, 0, 3, 3, 0);
    return errno == EDOM ? 0 : 1;
}
`);
      expect(spawnSync(executable, ["closed"], { encoding: "utf8", timeout: 5000 }).status).toBe(0);
      const record = join(work, "events.jsonl"), fd = openSync(record, "w");
      const written = spawnSync(executable, [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", fd] });
      closeSync(fd);
      expect(written.status, written.stderr).toBe(0);
      const events = readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; site: string; value: string });
      expect(events.find((event) => event.kind === "valueread")?.value).toBe("7");
      expect(events.find((event) => event.kind === "atomiccompareexchange")?.site).toBe(longSite);
    } finally { rmSync(work, { recursive: true, force: true }); }
  }, 40_000);

  test("explicit root thread reports drops and fork child records are suppressed", () => {
    const work = mkdtempSync(join(tmpdir(), "witness-drop-fork-"));
    try {
      const dropBin = buildLegacyProbe(work, `#include "witness.h"
int main(void) {
    witness_event(WITNESS_THREAD_START, "main", 0, 0);
    witness_record_dropped();
    witness_event(WITNESS_THREAD_END, "main", 0, 0);
    return 0;
}
`);
      const dropLog = join(work, "drop.jsonl"), dropFd = openSync(dropLog, "w");
      expect(spawnSync(dropBin, [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", dropFd] }).status).toBe(0);
      closeSync(dropFd);
      const dropEvents = readFileSync(dropLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; value: string });
      expect(dropEvents.map((event) => event.kind)).toEqual(["threadstart", "status", "threadend"]);
      expect(dropEvents[1]?.value).toBe("1");

      const forkBin = buildLegacyProbe(work, `#include <sys/wait.h>
#include <unistd.h>
#include "witness.h"
int main(void) {
    witness_event(WITNESS_READ, "parent", 1, 0);
    pid_t child = fork();
    if (child < 0) return 1;
    if (child == 0) { witness_event(WITNESS_READ, "child", 2, 0); _exit(0); }
    int status = 0;
    return (waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0) ? 0 : 2;
}
`);
      const forkLog = join(work, "fork.jsonl"), forkFd = openSync(forkLog, "w");
      const forkRun = spawnSync(forkBin, [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", forkFd] });
      closeSync(forkFd);
      expect(forkRun.status, forkRun.stderr).toBe(0);
      const forkEvents = readFileSync(forkLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; site: string; pid: string });
      expect(forkEvents.find((event) => event.site === "parent")?.pid).toBe(String(forkRun.pid));
      expect(forkEvents.find((event) => event.site === "child")).toBeUndefined();
    } finally { rmSync(work, { recursive: true, force: true }); }
  }, 40_000);
});

describe("Recorder cancel and fault", () => {
  for (const mode of ["event-cancel", "event-disabled-cancel", "mutex-cancel", "mutex-disabled-cancel"]) {
    test(`deferred cancellation ${mode} -O2`, () => {
      const work = mkdtempSync(join(tmpdir(), "witness-cancellation-"));
      try {
        const binary = join(work, "recorded");
        const build = spawnSync("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-pthread", "-O2",
          "-I", "native/generic", "-I", "native/recorder", "tests/fixtures/native/recorder/cancel.c",
          "-DWITNESS_TEST_RECORDER", "native/generic/locks.c", "native/generic/lock-threads.c", "native/generic/lock-barriers.c",
          "native/recorder/witness.c", "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY",
          "native/recorder/transport.c", "-ldl", "-o", binary], { encoding: "utf8", timeout: 30_000 });
        expect(build.status, build.stderr).toBe(0);
        const events = openSync(join(work, "events"), "w"), journal = openSync(join(work, "journal"), "w");
        try {
          const result = spawnSync(binary, [mode], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe", events, journal] });
          expect(result.status, `${mode}: ${result.stderr || result.error}`).toBe(0);
        } finally { closeSync(events); closeSync(journal); }
      } finally { rmSync(work, { recursive: true, force: true }); }
    }, 60_000);
  }

  test("Compiler capture preserves deferred cancellation", async () => {
    const source = `#include <pthread.h>
static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static void *worker(void *argument) {
    if (pthread_setcancelstate(PTHREAD_CANCEL_DISABLE, NULL)) return NULL;
    if (pthread_cancel(pthread_self())) return NULL;
    if (pthread_setcancelstate(PTHREAD_CANCEL_ENABLE, NULL)) return NULL;
    if (pthread_mutex_lock(&mutex)) return NULL;
    if (pthread_mutex_unlock(&mutex)) return NULL;
    return argument;
}
int main(void) {
    pthread_t thread; int result; void *value;
    if (pthread_create(&thread, NULL, worker, &result)) return 1;
    if (pthread_join(thread, &value)) return 2;
    return value != &result;
}
`;
    const { recording } = await captureObserved(source);
    expect(recording.timeline?.bundle.supervisor).toMatchObject({ termination: "exited", code: "0", completeness: "complete" });
  }, 120_000);

  test("attempts survive a fatal signal -O2", () => {
    const work = mkdtempSync(join(tmpdir(), "witness-fault-"));
    try {
      const source = join(work, "pre-fault.c"), executable = join(work, "target");
      writeFileSync(source, `#include <signal.h>
#include <stdint.h>
#include <sys/resource.h>
extern uint64_t __wl_heap_free_attempt(uint32_t, uint64_t, uint64_t, uint32_t);
extern void __wl_heap_access(uint32_t, uint64_t, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t);
int main(void) {
    struct rlimit no_core = { 0, 0 };
    if (setrlimit(RLIMIT_CORE, &no_core) != 0) return 1;
    __wl_heap_access(1, 1, 0, 8, 1, 0, 0);
    if (!__wl_heap_free_attempt(2, 1, 0, 0)) return 2;
    raise(SIGSEGV);
    return 3;
}
`);
      const build = spawnSync("clang", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-pthread", "-O2",
        "-I", resolve("native/recorder"), source, resolve("native/recorder/witness.c"),
        resolve("native/recorder/witness-events.c"), "-DWITNESS_TRANSPORT_TEST_LEGACY", resolve("native/recorder/transport.c"),
        resolve("tools/capture/llvm-observer/native-bridge.c"), "-o", executable], { encoding: "utf8", timeout: 30_000 });
      expect(build.status, build.stderr).toBe(0);
      const output = join(work, "events.jsonl"), fd = openSync(output, "w");
      let target;
      try { target = spawnSync(executable, [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", fd] }); }
      finally { closeSync(fd); }
      expect(target.signal).toBe("SIGSEGV");
      const events = readFileSync(output, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string });
      expect(events.map(({ kind }) => kind)).toEqual(["threadstart", "heapaccess", "heapfreeattempt"]);
    } finally { rmSync(work, { recursive: true, force: true }); }
  }, 60_000);
});

describe("Interrupted reservation", () => {
  test.skipIf(process.platform !== "linux" || process.arch !== "x64")("Keeps interrupted child record diagnostic only", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-reservation-fork-"));
    try {
      const original = await readFile("native/recorder/transport.c", "utf8");
      const location = "    struct shared_slot *slot = (struct shared_slot *)((unsigned char *)header + HEADER_BYTES) + index;";
      expect(original.split(location)).toHaveLength(2);
      const transport = join(work, "transport.c"), executable = join(work, "target");
      await writeFile(transport, original.replace(location, `    extern void reservation_interrupt(const char *, size_t);\n    reservation_interrupt(data, length);\n${location}`));
      const compiled = spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-pthread", "-I", "native/recorder",
        "tests/fixtures/native/recorder/interrupted-reservation.c", "native/recorder/witness.c", "native/recorder/witness-events.c",
        transport, "-o", executable], { encoding: "utf8", timeout: 30_000 });
      expect(compiled.status, compiled.stderr).toBe(0);
      const result = await run([executable], process.cwd(), process.env, 5000, 1024 * 1024, [],
        undefined, undefined, undefined, undefined, { recorded: true });
      expect(result.execution.code, result.stderr).toBe("0");
      const events = result.raw.trimEnd().split("\n").map((line) => JSON.parse(line) as { site: string; kind: string; value: string; pid: string });
      expect(events).toContainEqual(expect.objectContaining({ kind: "valueread", site: "forkrace", value: "2", pid: result.execution.pid }));
      expect(result.processBoundaryMarker).toEqual({ version: 1, observed: true });
      expect(result.rawTruncated).toBe(true);
      expect(result.nativeTruncated).toBe(true);
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 30_000);
});

describe("Lock modes and recovery", () => {
  test("Mutex mode dependencies O2", () => {
    const directory = mkdtempSync(join(tmpdir(), "witness-lock-modes-"));
    try {
      const object = join(directory, "locks.o"), target = join(directory, "target");
      const flags = ["-std=c11", "-O2", "-fno-builtin", "-Wall", "-Wextra", "-Werror", "-pthread", "-I", "native/generic", "-I", "native/recorder"];
      expect(spawnSync("clang", [...flags, "-c", "native/generic/locks.c", "-o", object], { encoding: "utf8" }).status).toBe(0);
      const symbols = spawnSync("nm", ["-u", object], { encoding: "utf8" });
      expect(symbols.stdout).not.toMatch(/\bstrcmp\b/);
      const lockModesSource = join(directory, "lock-modes.c");
      writeFileSync(lockModesSource, `#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include "locks.h"
static int run_mode(const pthread_mutexattr_t *attributes, const char *site) {
    pthread_mutex_t mutex; errno = EDOM;
    if (witness_mutex_init(&mutex, attributes, site) != 0 || errno != EDOM) return 1;
    if (witness_mutex_lock(&mutex, site) != 0 || errno != EDOM) return 2;
    if (witness_mutex_unlock(&mutex, site) != 0 || errno != EDOM) return 3;
    if (witness_mutex_destroy(&mutex, site) != 0 || errno != EDOM) return 4;
    return 0;
}
int main(void) {
    pthread_mutexattr_t attributes;
    if (pthread_mutexattr_init(&attributes) != 0) return 5;
    if (run_mode(NULL, "default") != 0) return 6;
    if (pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_NORMAL) != 0 || run_mode(&attributes, "normal") != 0) return 7;
    if (pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_RECURSIVE) != 0 || run_mode(&attributes, "recursive") != 0) return 8;
    if (pthread_mutexattr_settype(&attributes, PTHREAD_MUTEX_ERRORCHECK) != 0 || run_mode(&attributes, "errorcheck") != 0) return 9;
    if (pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_SHARED) != 0 || run_mode(&attributes, "shared") != 0) return 10;
    return pthread_mutexattr_destroy(&attributes);
}
`);
      expect(spawnSync("clang", [...flags, lockModesSource, object, "native/recorder/witness.c",
        "native/recorder/witness-events.c", "-DWITNESS_TRANSPORT_TEST_LEGACY", "native/recorder/transport.c", "-o", target], { encoding: "utf8" }).status).toBe(0);
      const events = openSync(join(directory, "events"), "w"), journal = openSync(join(directory, "journal"), "w");
      try { expect(spawnSync(target, [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe", events, journal] }).status).toBe(0); }
      finally { closeSync(events); closeSync(journal); }
      const modes = readFileSync(join(directory, "journal"), "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as { kind: string; site: string; mode?: string; handoff?: string })
        .filter((record) => record.kind === "lock-created");
      expect(modes.map(({ site, mode, handoff }) => [site, mode, handoff ?? null])).toEqual([
        ["default", "pthread-default", "normal-private-v1"], ["normal", "pthread-normal", "normal-private-v1"],
        ["recursive", "pthread-recursive", null], ["errorcheck", "pthread-errorcheck", null], ["shared", "pthread-unknown", null],
      ]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 30_000);

  test("Recorder loss preserves operations O2 and interrupted loss marks channels incomplete", async () => {
    const directory = mkdtempSync(join(tmpdir(), "witness-lock-recovery-"));
    try {
      const target = join(directory, "target");
      const build = spawnSync("clang", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-pthread",
        "-I", "native/generic", "-I", "native/recorder", "tests/fixtures/native/recorder/lock-recovery.c",
        "native/recorder/witness.c", "native/recorder/witness-events.c", "native/recorder/transport.c",
        "-Wl,--wrap=malloc,--wrap=calloc", "-Wl,--wrap=pthread_mutex_lock,--wrap=pthread_mutex_unlock", "-o", target],
      { encoding: "utf8", timeout: 30_000 });
      expect(build.status, build.stderr).toBe(0);
      for (const mode of ["normal", "malloc", "capacity", "lock-id", "registry-lock", "site"]) {
        for (const exit of ["normal", "early"]) {
          const result = await run([target, mode, exit], process.cwd(), process.env, 5000, 64 * 1024, [],
            undefined, undefined, undefined, undefined, { recorded: true });
          expect(result.execution, `${mode}/${exit}: ${result.stderr}`).toMatchObject({ termination: "exited", code: "0", signal: null });
          expect(result.rawTruncated, `${mode}/${exit}`).toBe(mode !== "normal" && mode !== "malloc");
          expect(result.nativeTruncated, `${mode}/${exit}`).toBe(mode !== "normal" && mode !== "malloc");
        }
      }

      const original = readFileSync("native/recorder/transport.c", "utf8");
      const eventStore = "atomic_store_explicit(&channels[0]->loss, 1, memory_order_release);";
      const nativeStore = "atomic_store_explicit(&channels[1]->loss, 1, memory_order_release);";
      const stores = `    ${eventStore}\n    ${nativeStore}`;
      const position = original.indexOf(stores, original.indexOf("void witness_transport_mark_loss(void)"));
      const patched = join(directory, "transport.c");
      writeFileSync(patched, original.slice(0, position) + `    ${eventStore}\n    _exit(0);` + original.slice(position + stores.length));
      const patchedBin = join(directory, "patched");
      expect(spawnSync("clang", ["-std=c11", "-O1", "-Wall", "-Wextra", "-Werror", "-pthread",
        "-I", "native/generic", "-I", "native/recorder", "tests/fixtures/native/recorder/lock-recovery.c",
        "native/recorder/witness.c", "native/recorder/witness-events.c", patched,
        "-Wl,--wrap=malloc,--wrap=calloc", "-Wl,--wrap=pthread_mutex_lock,--wrap=pthread_mutex_unlock", "-o", patchedBin],
      { encoding: "utf8", timeout: 30_000 }).status).toBe(0);
      const interrupted = await run([patchedBin, "capacity", "normal"], process.cwd(), process.env, 5000, 64 * 1024, [],
        undefined, undefined, undefined, undefined, { recorded: true });
      expect(interrupted.rawTruncated).toBe(true);
      expect(interrupted.nativeTruncated).toBe(false);
      const input = await heapRecording("uaf");
      input.rawChannels!.events.truncated = true;
      const recording = await readRecording(JSON.stringify(input), "supervised");
      expect(assessProcessBoundaryCoverage(recording.native!.envelope, recording.timeline!).reasons).toContain("incomplete-recording");
      for (const check of reviewRecording(recording).checks) {
        expect(check).toMatchObject({ status: "incomplete", evaluatedOccurrences: 0, findings: [] });
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);
});
