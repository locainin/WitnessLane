// What: Tests native wait monitors for join deadlocks, long wait histories, and open wait chains.
// Why: Exercises real compiled C/Rust binaries with the live wait monitor to catch futex, join, or custody regressions.
// Expected: Blocked cycles and open chains are captured accurately; acyclic controls exit cleanly without false positives.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compilerSiteId } from "../../../src/core/capture/compiler-inventory";
import { decodeNativeJournal, parseNativeObservations } from "../../../src/core/journal/records";
import { pthreadMutexCustodyFailures } from "../../../src/core/mutex/native/custody";
import { sha256 } from "../../../src/core/trace";
import { assessNativeWaitSample, parseNativeWaitReport } from "../../../src/core/wait/native/analysis";
import type { BuildContext } from "../../../tools/capture/build/command";
import { prepareGeneric } from "../../../tools/capture/generic/prepare";
import { waitMonitor } from "../../../tools/capture/generic/wait/monitor";
import { buildCompilerObserver } from "../../../tools/capture/llvm-observer/build";
import { compilerWaitSites } from "../../../tools/capture/llvm-observer/inventory";
import { bridgeHeaders, compilerHeaders, readCompilerPassSource } from "../../../tools/capture/llvm-observer/source";
import { run } from "../../../tools/capture/supervisor";
import { normalizeCapture } from "../../../tools/standalone/normalize";
import { planSource } from "../../../tools/standalone/plan";
import { cachedPlugin, cachedRustMutexDriver, compilerTools } from "../../fixtures/tools/observer/cache";
import { directLongMutex } from "../../fixtures/tools/qualification/capture";

const waitAssets = [
  ["native/recorder/witness.c", "witness.c"], ["native/recorder/witness-events.c", "witness-events.c"],
  ["native/recorder/witness-events-internal.h", "witness-events-internal.h"], ["native/recorder/witness.h", "witness.h"],
  ["native/recorder/libc-build-id.h", "libc-build-id.h"], ["native/recorder/transport.c", "transport.c"],
  ["native/recorder/transport.h", "transport.h"], ["native/generic/witness-generic.h", "witness-generic.h"],
  ["native/generic/locks.c", "locks.c"], ["native/generic/lock-threads.c", "lock-threads.c"],
  ["native/generic/lock-barriers.c", "lock-barriers.c"], ["native/generic/locks-internal.h", "locks-internal.h"],
  ["native/generic/locks.h", "locks.h"], ["native/rust-runtime/witness.rs", "witness.rs"],
  ["native/generic/check.rs", "check.rs"], ["native/generic/locks.rs", "locks.rs"],
  ["tools/capture/llvm-observer/pass.cpp", "observer-pass.cpp"],
  ...compilerHeaders.map((name) => [`tools/capture/llvm-observer/${name}`, name] as const),
  ...bridgeHeaders.map((name) => [`tools/capture/llvm-observer/${name}`, name] as const),
  ["tools/capture/llvm-observer/native-bridge.c", "observer-bridge.c"],
] as const;

async function buildWaitFixture(scratch: string, source: string) {
  const planned = await planSource({ source, runId: randomUUID(), inspectionId: randomUUID(), captureOptions: { profile: "observe" } });
  if (!planned.ok) throw new Error(planned.message);
  const prepared = await prepareGeneric(planned.plan, "compiler");
  expect(prepared.probeDiagnostic).toBeNull();
  for (const [from, to] of waitAssets) {
    await mkdir(dirname(join(scratch, to)), { recursive: true });
    await copyFile(from, join(scratch, to));
  }
  const units = { c: !!prepared.adapted.source.c.trim(), rust: !!prepared.adapted.source.rust.trim() };
  if (units.c) await writeFile(join(scratch, "source.c"), prepared.adapted.source.c);
  if (units.rust) await writeFile(join(scratch, "source.rs"), prepared.adapted.source.rust);
  const context: BuildContext = {
    root: process.cwd(), scratch, host: planned.plan.host, builds: [],
    env: { PATH: process.env["PATH"] ?? "", HOME: scratch, TMPDIR: scratch, LANG: "C" }, interrupted: () => null,
  };
  const tools = compilerTools();
  const provider = await readFile("tools/capture/llvm-observer/process-provider-effects.json", "utf8");
  const providerPath = join(scratch, "process-provider-effects.json");
  await writeFile(providerPath, provider);
  const rustRoot = units.rust ? spawnSync("rustup", ["run", "nightly-2026-08-01", "rustc", "--print", "sysroot"], { encoding: "utf8", timeout: 30_000 }) : null;
  if (rustRoot && rustRoot.status !== 0) throw new Error(rustRoot.stderr);
  const sysroot = rustRoot?.stdout.trim() || scratch;
  const rustMutexDriver = units.rust ? await cachedRustMutexDriver(sysroot) : undefined;
  const built = await buildCompilerObserver(context, units, {
    ...tools, plugin: await cachedPlugin(tools), rustc: units.rust ? join(sysroot, "bin", "rustc") : "rustc",
    sysroot, compilerSysroot: sysroot, profile: "observe",
    processSummary: { path: providerPath, sha256: await sha256(provider) },
    ...(rustMutexDriver ? { rustMutexDriver } : {}),
  });
  const sites = compilerWaitSites(prepared.adapted, built.inventory);
  const pass = await readCompilerPassSource(join(scratch, "observer-pass.cpp"));
  const bridge = await readFile(join(scratch, "observer-bridge.c"), "utf8");
  const custody = {
    compilerInventory: built.inventory,
    compilerObserver: { llvm: "23.1.5" as const, passSha256: await sha256(pass), bridgeSha256: await sha256(bridge) },
  };
  return { planned: planned.plan, prepared, context, built, sites, pass, bridge, custody };
}

describe("Live wait cycles", () => {
  async function captureWait(source: string) {
    const scratch = await mkdtemp(join(tmpdir(), "witness-join-deadlock-"));
    try {
      const { planned, context, built, sites, custody } = await buildWaitFixture(scratch, source);
      const monitor = waitMonitor(planned.runId, sites, custody);
      const result = await run([built.executable], scratch, context.env, 3000, 512 * 1024,
        [], monitor.stopWhen, undefined, undefined, monitor.atDeadline, { recorded: true });
      if (!monitor.snapshot || !result.native || !result.execution.pid) {
        return { termination: result.execution.termination, assessment: null };
      }
      const journal = decodeNativeJournal(result.native, sites, false);
      const assessment = assessNativeWaitSample(JSON.parse(monitor.snapshot.raw), {
        sites, journal: result.native, journalTruncated: false, targetPid: Number(result.execution.pid),
        unqualifiedLocks: new Set(pthreadMutexCustodyFailures(journal.records, custody).keys()),
      });
      return { termination: result.execution.termination, assessment,
        cycle: parseNativeWaitReport(monitor.snapshot.raw, sites, result.native) };
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }

  test("Detects a cycle on a mutex released by a sleeping condition waiter", async () => {
    const source = await readFile("tests/fixtures/native/mutex/sleeping-waiter.c", "utf8");
    // The live monitor only needs to preserve the stopped state here. The
    // recorded review has the full site map for checking wrapped mutex custody
    const { cycle } = await captureWait(source);
    expect(cycle?.edges.map((edge) => edge.mode)).toEqual(["pthread-default", "pthread-default"]);
  }, 60_000);

  test("Detects C mutex + Rust thread::scope join deadlock on CinRust/shutdown_cycle", async () => {
    const source = await readFile("tests/fixtures/samples/CinRust/shutdown_cycle/shutdown_cycle.c", "utf8");
    const { assessment } = await captureWait(source);
    if (assessment?.kind !== "cycle") throw new Error("Expected wait cycle");
    expect(assessment.cycles).toHaveLength(1);
    expect(assessment.cycles[0]!.edges.map((edge) => edge.mode).sort()).toEqual(["pthread-default", "thread-join"]);
  }, 60_000);

  test("Detects Rust Mutex + C pthread_join deadlock on RustInC/shutdown_cycle", async () => {
    const source = await readFile("tests/fixtures/samples/RustInC/shutdown_cycle/shutdown_cycle.rs", "utf8");
    const { assessment } = await captureWait(source);
    if (assessment?.kind !== "cycle") throw new Error("Expected wait cycle");
    expect(assessment.cycles).toHaveLength(1);
    expect(assessment.cycles[0]!.edges.map((edge) => edge.mode).sort()).toEqual(["rust-std-mutex", "thread-join"]);
  }, 60_000);

  test("Reports no deadlock when mutex is released before joining worker", async () => {
    const source = `#include <pthread.h>
static pthread_mutex_t state = PTHREAD_MUTEX_INITIALIZER;
static void *worker(void *arg) { (void)arg; pthread_mutex_lock(&state); pthread_mutex_unlock(&state); return NULL; }
int main(void) {
    pthread_t thread;
    pthread_mutex_lock(&state);
    if (pthread_create(&thread, NULL, worker, NULL) != 0) return 1;
    pthread_mutex_unlock(&state);
    pthread_join(thread, NULL);
    return 0;
}
`;
    const { termination, assessment } = await captureWait(source);
    expect(termination).toBe("exited");
    expect(assessment).toBeNull();
  }, 60_000);
});

describe("Long monitor", () => {
  const nativeTest = test.skipIf(process.platform !== "linux" || process.arch !== "x64");
  for (const [name, qualified] of [["direct", true], ["pointer pair", false]] as const) nativeTest(`Monitors ${name} long wait history`, async () => {
    const scratch = await mkdtemp(join(tmpdir(), "witness-long-wait-"));
    try {
      const fixture = await readFile("tests/fixtures/native/waits/mutex-long.c", "utf8");
      const authored = qualified ? directLongMutex(fixture) : fixture;
      const recursive = 'mode[0] == \'r\' && mode[1] == \'e\' && mode[2] == \'c\' && mode[3] == \'u\' && ' +
        'mode[4] == \'r\' && mode[5] == \'s\' && mode[6] == \'i\' && mode[7] == \'v\' && mode[8] == \'e\' && mode[9] == 0';
      const original = authored.replaceAll("abort()", "_Exit(1)").replace('strcmp(mode, "recursive") == 0', recursive)
        .replace('    puts("workers joined");\n', "");
      const { planned, prepared, built, sites, pass, bridge, custody } = await buildWaitFixture(scratch, original);
      const inventory = new Map(built.inventory.sites.map((site) => [compilerSiteId(site), site]));
      for (const mode of [null, "errorcheck"] as const) {
        const profile = mode === null ? {} : { WL_MUTEX_MODE: mode };
        const monitor = waitMonitor(planned.runId, sites, custody);
        const observed = await run([built.executable], process.cwd(), { ...profile, WL_CYCLE: "1" }, 4_000, 512 * 1024, [],
          monitor.stopWhen, undefined, undefined, undefined, { recorded: true });
        expect(observed.controlledStop, mode ?? "default").toBe(qualified);
        expect(observed.nativeTruncated).toBe(false);
        expect(observed.native!.length).toBeGreaterThan(262_144);
        const state = parseNativeObservations(observed.native!, sites);
        expect([...(state?.threads.values() ?? [])].some(({ functionReturned }) => functionReturned)).toBe(true);
        if (qualified) {
          const report = monitor.snapshot!;
          const evidence = JSON.parse(report.raw) as { schemaVersion: number; journalSha256: string };
          expect(evidence.schemaVersion).toBe(2);
          expect(evidence.journalSha256).toBe(await sha256(observed.native!));
          const cycle = parseNativeWaitReport(report.raw, sites, observed.native);
          expect(cycle?.edges.map(({ mode: m }) => m)).toEqual(Array(2).fill(`pthread-${mode ?? "default"}`));
          expect(cycle?.edges.every(({ modeSite }) => {
            const site = inventory.get(modeSite);
            return site?.kind === "pthread" && site.closedInitSite;
          })).toBe(true);
          if (mode === null) {
            const altered = JSON.stringify({ ...evidence, journalSha256: "0".repeat(64) });
            const { runtimeEffects: _ignored, ...inventoryWithoutRuntime } = built.inventory;
            const normalized = await normalizeCapture({
              plan: planned, mode: "compiler", profile: "observe",
              compilerInventory: inventoryWithoutRuntime, compilerSources: { pass, bridge },
              sources: [{ id: "c", text: prepared.adapted.source.c, file: join(scratch, "source.c") }],
              toolchain: "compiler test", waitEvidence: altered,
              runResult: { ...observed, execution: { ...observed.execution, termination: "timeout", code: null } },
            });
            expect(normalized.reports).toEqual([]);
            expect(normalized.waitSamplingFailure).toBe("snapshot-rejected");
          }
        } else {
          expect(observed.execution.termination).toBe("timeout");
          expect(monitor.failure).toBe("candidate-custody-unqualified");
          expect(monitor.snapshot).toBeNull();
        }
        const control = waitMonitor(planned.runId, sites, custody);
        const completed = await run([built.executable], process.cwd(), profile, 4_000, 512 * 1024, [],
          control.stopWhen, undefined, undefined, undefined, { recorded: true });
        expect(completed.controlledStop).toBe(false);
        expect(completed.execution.code).toBe("0");
      }
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }, 60_000);
});

describe("Monitor open chain", () => {
  test("Samples a blocked open chain", async () => {
    const source = `#define _GNU_SOURCE
#include <pthread.h>
#include <stdlib.h>
#include <unistd.h>
static pthread_mutex_t first, second;
static pthread_barrier_t ready;
static void checked(int result) { if (result != 0) _Exit(1); }
static void barrier(void) { int r = pthread_barrier_wait(&ready); if (r != 0 && r != PTHREAD_BARRIER_SERIAL_THREAD) _Exit(1); }
static void *waiter(void *unused) {
  (void)unused; checked(pthread_mutex_lock(&first)); barrier(); checked(pthread_mutex_lock(&second));
  checked(pthread_mutex_unlock(&second)); checked(pthread_mutex_unlock(&first)); return 0;
}
static void *owner(void *unused) {
  (void)unused; checked(pthread_mutex_lock(&second)); barrier();
  if (getenv("WL_OPEN")) { volatile int hold = 1; while (hold) {} }
  checked(pthread_mutex_unlock(&second)); return 0;
}
int main(void) {
  pthread_mutexattr_t attr; checked(pthread_mutexattr_init(&attr));
  checked(pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_NORMAL));
  checked(pthread_mutexattr_setpshared(&attr, PTHREAD_PROCESS_PRIVATE));
  checked(pthread_mutex_init(&first, &attr)); checked(pthread_mutex_init(&second, &attr));
  checked(pthread_mutexattr_destroy(&attr)); checked(pthread_barrier_init(&ready, 0, 2));
  pthread_t a, b; checked(pthread_create(&a, 0, waiter, 0)); checked(pthread_create(&b, 0, owner, 0));
  checked(pthread_join(a, 0)); checked(pthread_join(b, 0)); return 0;
}
`;
    const scratch = await mkdtemp(join(tmpdir(), "witness-open-wait-"));
    try {
      const { planned, context, built, sites, custody } = await buildWaitFixture(scratch, source);
      const monitor = waitMonitor(planned.runId, sites, custody);
      const result = await run([built.executable], scratch, { ...context.env, WL_OPEN: "1" }, 1500, 512 * 1024,
        [], monitor.stopWhen, undefined, undefined, monitor.atDeadline, { recorded: true });
      expect(result.execution.termination).toBe("timeout");
      expect(result.nativeTruncated).toBe(false);
      if (!monitor.snapshot || !result.native || !result.execution.pid) throw new Error("Missing cutoff sample");
      const journal = decodeNativeJournal(result.native, sites, false);
      expect(assessNativeWaitSample(JSON.parse(monitor.snapshot.raw), {
        sites, journal: result.native, journalTruncated: false, targetPid: Number(result.execution.pid),
        unqualifiedLocks: new Set(pthreadMutexCustodyFailures(journal.records, custody).keys()),
      })).toMatchObject({ kind: "sampled", assessedWaits: 1 });
      const control = waitMonitor(planned.runId, sites, custody);
      const complete = await run([built.executable], scratch, context.env, 1500, 512 * 1024,
        [], control.stopWhen, undefined, undefined, control.atDeadline, { recorded: true });
      expect(complete.execution.termination).toBe("exited");
      expect(control.snapshot).toBeNull();
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }, 60_000);
});
