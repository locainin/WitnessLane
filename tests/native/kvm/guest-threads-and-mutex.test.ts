// What: Tests native KVM guest direct pthreads, scoped pthread CLI, and Rust mutex routes.
// Why: Exercises real compiled C/Rust binaries through guest and CLI paths to catch mutex/thread ABI or deadlock regressions.
// Expected: Deadlock cycles, rejected unlocks, try-locks, poisoned guards, and unsupported condvars are classified accurately.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type NativeObservation, nativeObservationSchema } from "../../../src/core/journal/records";
import { type Recording, readRecording } from "../../../src/core/recording/index";
import { assessRetainedNativeWaitSample } from "../../../src/core/recording/native";
import { reviewRecording } from "../../../src/core/review/recording";
import { captureThroughApi } from "../../fixtures/server/capture";
import { directPthreadOriginal, directPthreadOriginalHash, lockRows, verifyRejectedWait } from "../../fixtures/tools/capture/pthread-verify";
import { sharedTestCache } from "../../fixtures/tools/observer/cache";
import { resolveQualificationCli } from "../../fixtures/tools/qualification/capture";

describe("Direct pthread guest", () => {
  test.skipIf(process.env["WITNESS_TEST_GUEST"] !== "1")("Guest c rejected unlock", async () => {
    const source = await readFile("tests/fixtures/native/mutex/pthread-rejected-cycle.c", "utf8");
    const normal = await captureThroughApi(source);
    await verifyRejectedWait(normal.recordingText, false, "workers joined\n", "job->result = pthread_mutex_unlock", false);
    const blocked = await captureThroughApi(source, "recording", "observe", [["WL_CYCLE", "1"]]);
    await verifyRejectedWait(blocked.recordingText, true, "workers joined\n", "job->result = pthread_mutex_unlock", false);
  }, 180_000);

  test.skipIf(process.env["WITNESS_TEST_GUEST"] !== "1")("Guest finds Rust unlock", async () => {
    const source = await readFile(directPthreadOriginal, "utf8");
    expect(createHash("sha256").update(source).digest("hex")).toBe(directPthreadOriginalHash);
    const { trace, recordingText } = await captureThroughApi(source);
    expect(trace.envelope.observationProfile).toBe("observe");
    const review = reviewRecording(await readRecording(recordingText));
    const diagnostics = review.findings.filter((item): item is Extract<typeof item, { kind: "native" }> =>
      item.kind === "native" && item.checkId === "invalid-mutex-operation");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ qualification: "process-unproved" });
    const detail = diagnostics[0]?.detail;
    if (!detail || detail.kind !== "mutex") throw new Error("Expected guest mutex detail");
    expect(detail).toMatchObject({ mode: "pthread-errorcheck", statusCode: "1" });
    const site = trace.bundle.siteMap.find((item) => item.id === detail.operationSite);
    expect(site?.language).toBe("rust");
    expect(site?.original?.range.startLine).toBe(98);
    const rows = trace.envelope.rawChannels?.native.text.trim().split("\n").filter(Boolean)
      .map((line) => nativeObservationSchema.parse(JSON.parse(line) as unknown)) ?? [];
    const operations = lockRows(rows, detail.instance);
    const owner = operations.find((row) => row.kind === "lock-acquired" && row.status === "0");
    const failed = operations.find((row) => row.kind === "lock-release-failed" && row.status === "1");
    expect(owner?.tid).toBeDefined();
    expect(owner?.tid).not.toBe(failed?.tid);
    expect(operations.some((row) => row.kind === "lock-destroyed" && row.status === "0")).toBe(true);
  }, 150_000);
});

describe("Scoped pthread CLI", () => {
  const executable = resolveQualificationCli();
  const fixture = "tests/fixtures/native/threads/scoped-pthread-recorded.rs";
  const fixtureHash = "6c971db5070cefca60e0b004442221e17c0779c908250aea23c685051b3dd9ac";
  const digest = (source: string) => createHash("sha256").update(source).digest("hex");

  async function capture(control: boolean) {
    if (!executable) throw new Error("Set WITNESS_TEST_CLI to the capture binary");
    const work = await mkdtemp(join(tmpdir(), "wl-scoped-pthread-cli-"));
    try {
      const original = await readFile(fixture, "utf8");
      expect(digest(original)).toBe(fixtureHash);
      let source = original;
      let path = fixture;
      if (control) {
        const cycleStep = "            n.lock();\n            *catalog += 4;";
        source = source.replace(cycleStep, "            drop(catalog);\n            n.lock();");
        path = join(work, "control.rs");
        await writeFile(path, source);
      }
      const child = spawnSync("script", ["--quiet", "--return", "--echo", "never", "/dev/null", "--",
        resolve(executable), path, "--no-tsan", "--deadline", "3"], {
        input: "1\n", encoding: "utf8", timeout: 120_000, maxBuffer: 512 * 1024,
        env: { ...process.env, XDG_STATE_HOME: join(work, "state"), XDG_CACHE_HOME: sharedTestCache(),
          DISPLAY: "", WAYLAND_DISPLAY: "" },
      });
      const output = (child.stdout ?? "").replaceAll("\r", "");
      expect(child.status, child.error?.message ?? output + child.stderr).toBe(0);
      const prefix = join(work, "state", "witnesslane", "runs") + "/";
      const recordingPath = output.split("\n").find((line) => line.startsWith(prefix) && line.endsWith("/trace.json"));
      if (!recordingPath) throw new Error(`Expected retained recording path in ${output}`);
      const manifest = JSON.parse(await readFile(join(dirname(recordingPath), "manifest.json"), "utf8")) as { sourceHash: string };
      expect(manifest.sourceHash).toBe(digest(source));
      const recording = await readRecording(await readFile(recordingPath, "utf8"), "supervised");
      const trace = recording.timeline!;
      const native = recording.native!;
      const rows = native.envelope.rawChannels!.native.text.trim().split("\n")
        .map((line) => nativeObservationSchema.parse(JSON.parse(line) as unknown));
      const site = (id: string) => trace.bundle.siteMap.find((item) => item.id === id)?.original;
      return { trace, native, rows, site, review: reviewRecording(recording) };
    } finally { await rm(work, { recursive: true, force: true }); }
  }

  test("Qualifies the recorded mixed cycle", async () => {
    const { trace, native, site, review } = await capture(false);
    expect(trace.bundle.supervisor.termination).toBe("timeout");
    const sample = assessRetainedNativeWaitSample(native.envelope);
    if (!native.envelope.waitSnapshot || sample?.kind !== "cycle") throw new Error("Expected stopped-state cycle snapshot");
    expect(sample.cycles).toHaveLength(1);
    expect(review.checks.find(({ id }) => id === "mutex-deadlock"))
      .toMatchObject({ status: "finding", findings: [{ detail: { kind: "wait-cycle", cycle: sample.cycles[0] } }] });
    const edges = sample.cycles[0]?.edges ?? [];
    expect(edges).toHaveLength(3);
    expect(edges.map((edge) => [site(edge.requestSite)?.range.startLine, site(edge.acquisitionSite)?.range.startLine, edge.mode])
      .sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [35, 35, "pthread-default"],
      [90, 95, "rust-std-mutex"],
      [98, 79, "rust-std-mutex"],
    ]);
  }, 150_000);

  test("Records the overlapping acyclic control", async () => {
    const { trace, native, rows, site, review } = await capture(true);
    expect(trace.bundle.supervisor).toMatchObject({ termination: "exited", code: "0", completeness: "complete" });
    expect(review.checks.find(({ id }) => id === "mutex-deadlock")?.findings).toEqual([]);
    expect(assessRetainedNativeWaitSample(native.envelope)?.kind).not.toBe("cycle");
    const acquired = rows.filter((row) => row.kind === "lock-acquired" && row.status === "0");
    expect(acquired.filter((row) => site(row.site)?.range.startLine === 35)).toHaveLength(3);
  }, 150_000);
});

describe("Rust mutex routes", () => {
  const executable = resolveQualificationCli();
  const fixture = "tests/fixtures/native/mutex/rust-alias-replay.rs";
  const fixtureHash = "7859794aed7cedb7f93726d7f7936d4330e20fe321a73bb816e76b68bbe47e44";

  function journal(recording: Recording): NativeObservation[] {
    const native = recording.native?.envelope.rawChannels?.native;
    expect(native?.truncated).toBe(false);
    return native?.text.trim().split("\n").filter(Boolean)
      .map((line) => nativeObservationSchema.parse(JSON.parse(line) as unknown)) ?? [];
  }

  async function capture(path: string, arguments_: string[] = []) {
    if (!executable) throw new Error("Set WITNESS_TEST_CLI to the capture binary");
    const work = await mkdtemp(join(tmpdir(), "witness-rust-mutex-routes-"));
    try {
      const child = spawnSync(resolve(executable), [path, "--no-tsan", "--deadline", "3", ...arguments_], {
        env: { ...process.env, XDG_STATE_HOME: join(work, "state"), XDG_CACHE_HOME: sharedTestCache(),
          DISPLAY: "", WAYLAND_DISPLAY: "" },
        encoding: "utf8", timeout: 60_000, maxBuffer: 512 * 1024,
      });
      expect(child.status, child.stderr).toBe(0);
      const recording = await readRecording(await readFile(child.stdout.trim(), "utf8"));
      expect(recording.native?.envelope.observationProfile).toBe("observe");
      return { recording, review: reviewRecording(recording), rows: journal(recording) };
    } finally { await rm(work, { recursive: true, force: true }); }
  }

  async function captureInline(name: string, text: string) {
    const dir = await mkdtemp(join(tmpdir(), "witness-rust-mutex-src-"));
    try {
      const path = join(dir, `${name}.rs`);
      await writeFile(path, text);
      return { source: text.split("\n"), ...(await capture(path)) };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  test("Finds aliased Rust deadlock and evaluates serial control", async () => {
    const source = await readFile(fixture, "utf8");
    expect(createHash("sha256").update(source).digest("hex")).toBe(fixtureHash);
    const dead = await capture(fixture);
    const sample = dead.recording.native && assessRetainedNativeWaitSample(dead.recording.native.envelope);
    if (sample?.kind !== "cycle") throw new Error("Expected source-linked stopped-state witness");
    expect(sample.cycles).toHaveLength(1);
    expect(sample.cycles[0]?.edges).toHaveLength(3);
    expect(sample.cycles[0]?.edges.every((edge) => edge.mode === "rust-std-mutex")).toBe(true);

    const serial = await capture(fixture, ["--env", "WL_ALIAS_REPLAY_CONTROL=1"]);
    expect(serial.recording.timeline?.bundle.supervisor).toMatchObject({ termination: "exited", code: "0" });
    expect(serial.review.checks.find((item) => item.id === "mutex-deadlock")?.findings).toHaveLength(0);
    const acquired = serial.rows.filter((item) => "lockId" in item && item.kind === "lock-acquired");
    const released = serial.rows.filter((item) => "lockId" in item && item.kind === "lock-released");
    expect(acquired.length).toBeGreaterThanOrEqual(7);
    expect(released.length).toBe(acquired.length);
  }, 150_000);

  test("Records Rust try lock and poisoned guard", async () => {
    const tryLock = await captureInline("try-lock", `use std::sync::{Arc, Mutex, TryLockError};
use std::thread;
fn main() {
    let mutex = Arc::new(Mutex::new(7u32));
    let guard = mutex.lock().expect("main owner"); // CASE_OWNER
    let other = Arc::clone(&mutex);
    let worker = thread::spawn(move || matches!(other.try_lock(), Err(TryLockError::WouldBlock))); // CASE_FAILED_TRY
    assert!(worker.join().expect("try worker"));
    drop(guard);
    let acquired = mutex.try_lock().expect("second owner"); // CASE_SUCCESS_TRY
    assert_eq!(*acquired, 7);
    drop(acquired);
}
`);
    const sites = tryLock.recording.timeline?.bundle.siteMap ?? [];
    const siteAt = (id: string) => tryLock.source[(sites.find((site) => site.id === id)?.original?.range.startLine ?? 0) - 1];
    expect(tryLock.rows.some((item) => item.kind === "lock-failed" && siteAt(item.site)?.includes("CASE_FAILED_TRY"))).toBe(true);
    expect(tryLock.rows.some((item) => item.kind === "lock-acquired" && siteAt(item.site)?.includes("CASE_SUCCESS_TRY"))).toBe(true);

    const poison = await captureInline("poison", `use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    let mutex = Arc::new(Mutex::new(0u32));
    let worker_mutex = Arc::clone(&mutex);
    assert!(thread::spawn(move || { let mut g = worker_mutex.lock().unwrap(); *g = 7; panic!("poison"); }).join().is_err());
    let mut guard = mutex.lock().unwrap_or_else(PoisonError::into_inner); // CASE_POISONED_OWNER
    assert_eq!(*guard, 7);
    drop(guard);
}
`);
    expect(poison.review.checks.find((item) => item.id === "invalid-mutex-operation")?.findings).toEqual([]);
    const poisonSites = poison.recording.timeline?.bundle.siteMap ?? [];
    const poisoned = poison.rows.find((item) => item.kind === "lock-acquired" &&
      poison.source[(poisonSites.find((site) => site.id === item.site)?.original?.range.startLine ?? 0) - 1]?.includes("CASE_POISONED_OWNER"));
    expect(poisoned).toBeDefined();
  }, 150_000);

  test("Reports unsupported condition wait", async () => {
    const { source, recording, review } = await captureInline("condvar", `use std::sync::{Condvar, Mutex};
use std::time::Duration;
fn main() {
    let condition = Condvar::new();
    let mutex = Mutex::new(17u32);
    let guard = mutex.lock().expect("initial owner");
    let (guard, result) = condition.wait_timeout_while(guard, Duration::from_millis(1), |_| true).expect("wait result"); // CASE_CONDVAR
    assert!(result.timed_out());
    drop(guard);
    println!("condition wait completed");
}
`);
    expect(recording.native?.output.stdout).toBe("condition wait completed\n");
    const check = review.checks.find((item) => item.id === "mutex-deadlock");
    expect(check?.findings).toEqual([]);
    expect(["unsupported", "incomplete"]).toContain(check?.status ?? "");
    expect(check?.reason).toMatch(/condvar|condition.variable/i);
    const sites = recording.timeline?.bundle.siteMap ?? [];
    expect(check?.sourceSiteIds?.some((id) =>
      source[(sites.find((item) => item.id === id)?.original?.range.startLine ?? 0) - 1]?.includes("CASE_CONDVAR"))).toBe(true);
  }, 75_000);
});
