// What: Tests checkpoint bridge, owned process watchdog, process boundary capability/drain, and escape coverage.
// Why: Exercises real compiled C/Rust binaries and runtime hooks to verify process boundary detection and fail-closed custody.
// Expected: Process-scoped runs complete cleanly; escaped daemons, fork/exec, vfork, and custody breaks fail closed.

import { beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compilerSkippedSiteId } from "../../../src/core/capture/compiler-inventory";
import { qualifiedStaticStorage, recordedStaticStorageCandidate } from "../../../src/core/race/recorded/storage";
import { readRecording } from "../../../src/core/recording/index";
import { reviewRecording } from "../../../src/core/review/recording";
import { canonicalSiteMap, sha256 } from "../../../src/core/trace";
import { RawStream } from "../../../tools/capture/io/streams";
import { armOwnedProcessWatchdog } from "../../fixtures/server/capture";
import { sharedTestCache } from "../../fixtures/tools/observer/cache";
import { captureObserved } from "../../fixtures/tools/observer/capture";
import { assessed, checkpointFixture, checkpointFixtureHash as fixtureHash, checkpointMixedFixture as mixedFixture, checkpointMixedFixtureHash as mixedFixtureHash, verifyControl, verifyCycle, verifyMixedCycle, workerPairs } from "../../fixtures/tools/qualification/checkpoint-bridge-verify";

describe("Checkpoint bridge", () => {
  const executable = process.env["WITNESS_TEST_CLI"] || resolve("target/release/wl");

  beforeAll(() => {
    if (process.env["WITNESS_TEST_CLI"]) return;
    const build = spawnSync("cargo", ["build", "--release", "--bin", "wl"], {
      encoding: "utf8", timeout: 300_000, maxBuffer: 1024 * 1024,
    });
    if (build.status !== 0) throw new Error(`Could not build the capture CLI: ${build.error?.message ?? build.stderr}`);
  }, 310_000);

  async function capture(source: string, settings: string[] = []) {
    const work = await mkdtemp(join(tmpdir(), "witness-checkpoint-bridge-"));
    try {
      const child = spawnSync(resolve(executable), [source, "--deadline", "3", "--no-tsan", ...settings], {
        env: { ...process.env, XDG_STATE_HOME: join(work, "state"), XDG_CACHE_HOME: sharedTestCache(), DISPLAY: "", WAYLAND_DISPLAY: "" },
        encoding: "utf8", timeout: 60_000, maxBuffer: 512 * 1024,
      });
      expect(child.status, child.error?.message ?? child.stderr).toBe(0);
      return assessed(await readRecording(await readFile(child.stdout.trim(), "utf8"), "supervised"));
    } finally { await rm(work, { recursive: true, force: true }); }
  }

  test("Qualifies four-worker callback cycle and excludes drain control", async () => {
    const source = await readFile(checkpointFixture, "utf8");
    expect(createHash("sha256").update(source).digest("hex")).toBe(fixtureHash);
    verifyCycle(await capture(checkpointFixture), "cli");
    verifyControl(await capture(checkpointFixture, ["--env", "WL_CHECKPOINT_MODE=drain"]), "drain", "cli");
  }, 150_000);

  test("Rejects escaped mutex pointers", async () => {
    const source = await readFile(checkpointFixture, "utf8");
    const declaration = "struct NativeMutex(Box<UnsafeCell<MaybeUninit<PthreadStorage>>>);";
    const init = "check(unsafe { pthread_mutex_init(slot.raw(), ptr::null()) });";
    const escaped = source.replace(declaration, `${declaration}\n\n#[unsafe(no_mangle)]\n` +
      "pub static EXPOSED_MUTEX: std::sync::atomic::AtomicPtr<c_void> = std::sync::atomic::AtomicPtr::new(ptr::null_mut());")
      .replace(init, `${init}\n        EXPOSED_MUTEX.store(slot.raw().cast(), std::sync::atomic::Ordering::Relaxed);`);
    const work = await mkdtemp(join(tmpdir(), "witness-checkpoint-escape-"));
    try {
      const path = join(work, "checkpoint-escape.rs");
      await writeFile(path, escaped);
      const { recording, review, rows } = await capture(path);
      expect(recording.timeline?.bundle.supervisor.termination).toBe("timeout");
      const envelope = recording.native?.envelope;
      const pthread = envelope?.compilerInventory?.sites.filter((site) => site.kind === "pthread" && site.language === "rust") ?? [];
      expect(pthread.length).toBeGreaterThan(0);
      expect(pthread.every((site) => site.kind === "pthread" && site.rustPthreadCustody === undefined)).toBe(true);
      if (envelope?.waitSamplingFailure === "snapshot-custody-unqualified") {
        const workers = workerPairs(rows);
        const cycleLocks = ["wl-publish", "wl-replay"].map((name) => workers.get(name)!.requested).sort();
        expect(envelope.waitCustodyRejection?.mutexes.map(({ lockId }) => lockId).sort()).toEqual(cycleLocks);
        expect(review.checks.find(({ id }) => id === "mutex-deadlock")?.findings).toEqual([]);
      } else {
        expect(review.checks.find(({ id }) => id === "mutex-deadlock")?.findings).toHaveLength(1);
      }
    } finally { await rm(work, { recursive: true, force: true }); }
  }, 90_000);

  test("Qualifies scoped mixed-mutex cycle", async () => {
    const source = await readFile(mixedFixture, "utf8");
    expect(createHash("sha256").update(source).digest("hex")).toBe(mixedFixtureHash);
    verifyMixedCycle(await capture(mixedFixture), "cli");
  }, 90_000);
});

describe("Owned process watchdog", () => {
  function privateGroup(group: number, marker: string): { group: number; guest: number } {
    const command = readFileSync(`/proc/${group}/cmdline`, "utf8").split("\0");
    const statText = readFileSync(`/proc/${group}/stat`, "utf8");
    const fields = statText.slice(statText.lastIndexOf(")") + 2).split(" ");
    if (!command.includes(marker) || Number(fields[2]) !== group) throw new Error("Owned process group changed");
    return { group, guest: group };
  }

  test.skipIf(process.platform !== "linux")("Rescues stopped owned group", async () => {
    const marker = randomUUID();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], { detached: true, stdio: "ignore" });
    const closed = new Promise<NodeJS.Signals | null>((resolve) => child.once("close", (_code, signal) => resolve(signal)));
    const group = child.pid!;
    let rescued = false;
    const timer = armOwnedProcessWatchdog({ group, guest: group }, () => privateGroup(group, marker), () => { rescued = true; }, 100);
    const backup = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 1000);
    try {
      privateGroup(group, marker);
      process.kill(-group, "SIGSTOP");
      expect(await closed).toBe("SIGKILL");
      expect(rescued).toBe(true);
    } finally {
      clearTimeout(timer);
      clearTimeout(backup);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  }, 10_000);
});

describe("Process boundary capability and drain", () => {
  function archive() {
    const endings: boolean[] = [];
    return {
      endings,
      stream: new RawStream(1024 * 1024, async () => {}, async (_bytes, truncated) => { endings.push(truncated); }),
    };
  }

  async function waitFor(path: string): Promise<boolean> {
    for (let attempt = 0; attempt < 150; attempt++) {
      try { await stat(path); return true; } catch { await Bun.sleep(20); }
    }
    return false;
  }

  async function waitForExit(pid: number): Promise<boolean> {
    for (let attempt = 0; attempt < 600; attempt++) {
      try {
        const status = await readFile(`/proc/${pid}/stat`, "utf8");
        if (status.slice(status.lastIndexOf(") ") + 2).startsWith("Z ")) return true;
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return true;
        throw error;
      }
      await Bun.sleep(20);
    }
    return false;
  }

  test("Keeps dormant C and Rust boundaries incomplete and retains executed boundary marker", async () => {
    const dormantC = `#include <stdlib.h>\n#include <unistd.h>\nint main(void) { if (getenv("WL_RUN_BOUNDARY")) (void)fork(); return 0; }\n`;
    const cRes = await captureObserved(dormantC);
    expect(cRes.inventory.skipped.some(({ operation }) => operation === "process-boundary")).toBe(true);
    expect(cRes.recording.native?.envelope.processBoundaryMarker).toEqual({ version: 1, observed: false });
    expect(reviewRecording(cRes.recording).checks.every(({ reason }) => /process boundary/i.test(reason ?? ""))).toBe(true);

    const dormantRust = `unsafe extern "C" { fn fork() -> i32; }\nfn main() { if std::env::var_os("WL_RUN_BOUNDARY").is_some() { unsafe { let _ = fork(); } } }\n`;
    const rustRes = await captureObserved(dormantRust);
    expect(rustRes.inventory.processBoundaryProfiles).toEqual(["rust"]);
    expect(rustRes.recording.native?.envelope.processBoundaryMarker).toEqual({ version: 1, observed: false });

    const active = `#include <sys/types.h>\n#include <sys/wait.h>\n#include <unistd.h>\nint main(void) {\n  pid_t child = fork();\n  if (child == 0) _exit(0);\n  if (child < 0) return 1;\n  int status;\n  return waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0;\n}\n`;
    const execRes = await captureObserved(active);
    expect(execRes.recording.native?.envelope.processBoundaryMarker).toEqual({ version: 1, observed: true });
    expect(execRes.target.rawTruncated).toBe(true);
    expect(execRes.target.nativeTruncated).toBe(true);
  }, 150_000);

  test("Marks an escaped daemon writer and leaves unexecuted boundary complete", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-process-boundary-"));
    const done = join(work, "done"), release = join(work, "release");
    let child: number | undefined;
    try {
      const source = await readFile("tests/fixtures/native/process/daemon.c", "utf8");
      const output = archive();
      const capture = await captureObserved(source, { WL_RUN_DAEMON: "1", WL_DONE_FILE: done,
        WL_TEMP_FILE: join(work, "temporary"), WL_RELEASE_FILE: release }, {}, { archive: output.stream });
      child = Number(capture.target.stdout.trim());
      expect(capture.inventory.skipped.some((site) => site.operation === "process-boundary")).toBe(true);
      expect(capture.target.rawTruncated).toBe(true);
      expect(capture.target.nativeTruncated).toBe(true);
      expect(output.endings).toEqual([true]);
      await expect(stat(done)).rejects.toThrow();
      await writeFile(release, "release");
      expect(await waitFor(done)).toBe(true);

      const cleanOut = archive();
      const clean = await captureObserved(source, {}, {}, { archive: cleanOut.stream });
      expect(clean.target.rawTruncated).toBe(false);
      expect(cleanOut.endings).toEqual([false]);
    } finally {
      await writeFile(release, "release").catch(() => {});
      if (child !== undefined) await waitForExit(child);
      await rm(work, { recursive: true, force: true });
    }
  }, 120_000);

  for (const [name, source] of [
    ["failed exec", `#include <errno.h>\n#include <unistd.h>\nextern char **environ;\nint main(void) { char *args[] = { "missing", 0 }; return execve("witness-missing-target", args, environ) != -1 || errno != ENOENT; }\n`],
    ["failed module load", `#include <dlfcn.h>\nint main(void) { return dlopen("witness-missing-library.so", RTLD_NOW) != 0; }\n`],
  ] as const) {
    test(`Marks ${name}`, async () => {
      const output = archive();
      const { target } = await captureObserved(source, {}, {}, { archive: output.stream });
      expect(target.rawTruncated).toBe(true);
      expect(target.nativeTruncated).toBe(true);
      expect(output.endings).toEqual([true]);
    }, 120_000);
  }
});

describe("Process escape coverage", () => {
  test("Withholds coverage after system and rejects tampered skipped process site", async () => {
    const source = `#include <stdlib.h>
int main(void) {
  void *allocation = malloc(8);
  if (!allocation) return 1;
  free(allocation);
  return system(":") == -1;
}
`;
    const { recording, inventory } = await captureObserved(source);
    if (!recording.timeline || !recording.native) throw new Error("Expected native timeline");
    const index = inventory.skipped.findIndex((site) => site.operation === "process-boundary");
    const sourceSite = recording.timeline.bundle.siteMap.find(({ id }) => id === compilerSkippedSiteId(inventory.skipped[index]!, index));
    expect(sourceSite?.original?.range.startLine).toBe(6);
    const review = reviewRecording(recording);
    expect(review.checks).toHaveLength(6);
    expect(review.checks.every(({ status, reason }) => status === "incomplete" && /process/i.test(reason ?? ""))).toBe(true);
    const altered = structuredClone(recording.native.envelope);
    altered.timeline.siteMap.find(({ id }) => id === sourceSite?.id)!.label = "incorrect process site";
    altered.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(altered.timeline.siteMap));
    await expect(readRecording(JSON.stringify(altered))).rejects.toThrow(/invalid skipped process site/i);
  }, 120_000);

  test("Inventories Rust process creation and keeps ordinary programs process scoped", async () => {
    const rustProc = `use std::os::unix::process::CommandExt;
fn main() {
    let status = std::process::Command::new("true").status().unwrap();
    assert!(status.success());
    if std::env::var_os("WITNESS_ESCAPE_TEST").is_some() {
        let _ = std::process::Command::new("true").spawn();
        let _ = std::process::Command::new("true").exec();
    }
}
`;
    const procRes = await captureObserved(rustProc);
    expect(procRes.inventory.skipped.some((site) => site.operation === "process-boundary")).toBe(true);
    expect(reviewRecording(procRes.recording).checks.every(({ status }) => status !== "no-counterexample")).toBe(true);

    for (const clean of [
      "#include <stdlib.h>\nint main(void) { void *value = malloc(8); if (!value) return 1; free(value); return 0; }\n",
      "fn main() { let value = 3; assert_eq!(value, 3); }\n",
    ]) {
      const { inventory } = await captureObserved(clean);
      expect(inventory.skipped.some((site) => site.operation === "process-boundary")).toBe(false);
    }
  }, 120_000);

  test("Rejects vfork before launch and process boundary in closed race custody", async () => {
    const vforkSource = `#define _GNU_SOURCE
#include <fcntl.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>
int main(void) {
  int marker = open(getenv("WL_STARTED_FILE"), O_CREAT | O_WRONLY, 0600);
  if (marker >= 0) close(marker);
  pid_t child = vfork();
  if (child == 0) _exit(0);
  int status;
  return child < 0 || waitpid(child, &status, 0) != child;
}
`;
    const work = await mkdtemp(join(tmpdir(), "wl-vfork-launch-"));
    try {
      const marker = join(work, "started");
      let failure: unknown;
      try { await captureObserved(vforkSource, {}, { WL_STARTED_FILE: marker }); } catch (error) { failure = error; }
      expect(failure).toBeDefined();
      const details = failure as { message?: string; diagnostics?: string };
      expect(`${details?.message ?? ""} ${details?.diagnostics ?? ""}`).toMatch(/vfork|shared-address-space process creation/i);
      await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(work, { recursive: true, force: true }); }

    const source = await Bun.file("tests/fixtures/native/race/joined.c").text();
    const { recording } = await captureObserved(source);
    if (!recording.timeline || !recording.native) throw new Error("Expected native evidence");
    expect(qualifiedStaticStorage(recording.timeline, recording.native.envelope).size).toBe(0);
    expect(recordedStaticStorageCandidate(recording.timeline, recording.native.envelope).size).toBeGreaterThan(0);
    const changed = structuredClone(recording.native.envelope);
    changed.processBoundaryMarker = { version: 1, observed: true };
    expect(reviewRecording({ kind: "native", timeline: recording.timeline, native: { ...recording.native, envelope: changed } } as never)
      .checks.every(({ status, reason }) => status === "incomplete" && reason?.includes("process boundary"))).toBe(true);
  }, 120_000);
});
