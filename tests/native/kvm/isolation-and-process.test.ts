// What: Tests native KVM guest process supervision, ptrace isolation, and sandbox security boundaries.
// Why: Exercises real QEMU/KVM guests to verify protocol framing, orphan reaping, capacity locks, ptrace reads, and host isolation.
// Expected: Valid guest lifecycles complete cleanly; protocol errors, cancellations, parent crashes, and host access attempts fail closed.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { accessSync, appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { guestPrefix } from "../../../src/core/capture/guest-policy";
import { RawArchive } from "../../../src/server/raw-archive";
import { runKvm } from "../../../src/server/worker/capture/process";
import { armOwnedProcessWatchdog, waitForGuestPhase } from "../../fixtures/server/capture";
import { archiveEntry as entry } from "../../fixtures/server/worker";
import { copyWorkerTestImage, resolveWorkerTestFiles, runGuestProbe, workerTestAvailable, workerTestRoot as root } from "../../fixtures/tools/worker/kvm";

describe("Guest process", () => {
  const runId = "68c0746d-4d48-48f5-b495-16658a07ae98";
  const nativeEnvelope = JSON.stringify({ schemaVersion: 3, timeline: { runId } });
  const runningKernel = `/usr/lib/modules/${release()}/vmlinuz`;
  const kernel = existsSync(runningKernel) ? runningKernel : "/boot/vmlinuz-linux";
  const paths = [kernel, "/dev/kvm", "/usr/lib/initcpio/busybox", "/usr/lib/libc.so.6", "/usr/lib/libcrypt.so.2",
    "/usr/lib64/ld-linux-x86-64.so.2", "/usr/bin/qemu-system-x86_64", "/usr/bin/prlimit"];
  const available = paths.every((path) => { try { accessSync(path); return true; } catch { return false; } });

  function image(dir: string, hold: boolean, sleepSeconds = 30): string {
    const output = join(dir, "guest.cpio");
    const reply = JSON.stringify({ type: "result", runId, result: { recording: null, outcome: { kind: "incomplete" }, error: null } });
    const phase = JSON.stringify({ type: "phase", runId, phase: "compiling" });
    const init = `#!/bin/sh\n/bin/busybox echo 'WITNESS/1 ${phase}'\n${hold ? `/bin/busybox sleep ${sleepSeconds}` : `/bin/busybox printf '%s' 'WITNESS/1 ${reply}'`}\n/bin/busybox poweroff -f\n`;
    const files = [
      ...["bin", "usr", "usr/lib", "lib64", "dev"].map((path) => entry(path, 0o40755)),
      entry("bin/busybox", 0o100755, readFileSync("/usr/lib/initcpio/busybox")),
      ...["libc.so.6", "libcrypt.so.2"].map((name) => entry(`usr/lib/${name}`, 0o100755, readFileSync(`/usr/lib/${name}`))),
      entry("lib64/ld-linux-x86-64.so.2", 0o100755, readFileSync("/usr/lib64/ld-linux-x86-64.so.2")),
      entry("bin/sh", 0o120777, Buffer.from("busybox")), entry("dev/console", 0o20600, Buffer.alloc(0), 5, 1),
      entry("init", 0o100755, Buffer.from(init)), entry("TRAILER!!!", 0),
    ];
    writeFileSync(output, Buffer.concat(files));
    return output;
  }

  function assertNoGuest(path: string): void {
    try {
      execFileSync("pgrep", ["-f", path], { stdio: "ignore" });
      throw new Error("QEMU was still running after the worker returned");
    } catch (error) {
      if (!(error && typeof error === "object" && "status" in error && error.status === 1)) throw error;
    }
  }

  function ownedGuestGroup(initrd: string): { group: number; guest: number } {
    const candidates = execFileSync("pgrep", ["-f", initrd], { encoding: "utf8" }).trim().split("\n").map(Number);
    for (const guest of candidates) {
      try {
        const command = readFileSync(`/proc/${guest}/cmdline`, "utf8").split("\0");
        if (command[0] !== "/usr/bin/qemu-system-x86_64" || !command.includes(initrd)) continue;
        const statText = readFileSync(`/proc/${guest}/stat`, "utf8");
        const fields = statText.slice(statText.lastIndexOf(")") + 2).split(" ");
        const parent = Number(fields[1]);
        const group = Number(fields[2]);
        const leader = readFileSync(`/proc/${group}/cmdline`, "utf8").split("\0");
        if (group > 1 && parent === group && leader[0] === "/usr/bin/timeout" && leader.includes(initrd)) return { group, guest };
      } catch {
        // Ignore vanished processes
      }
    }
    throw new Error("The owned QEMU process group was not found");
  }

  async function waitForNoGuest(path: string): Promise<void> {
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      try { assertNoGuest(path); return; } catch { await Bun.sleep(10); }
    }
    assertNoGuest(path);
  }

  test.skipIf(!available)("KVM complete EOF result and bounded archive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-kvm-test-"));
    const archive = new RawArchive(dir, 16);
    try {
      const initrd = image(dir, false);
      const phases: string[] = [];
      const result = await runKvm({ kernel, initrd, lock: join(dir, "capacity.lock"), runId, signal: AbortSignal.timeout(20_000), onPhase: (phase) => phases.push(phase) });
      expect(result.kind).toBe("finished");
      expect(phases).toEqual(["compiling"]);
      assertNoGuest(initrd);

      const records = [
        { type: "phase", runId, phase: "recording" },
        { type: "raw", runId, offset: 0, data: Buffer.from("abc\n").toString("base64") },
        { type: "raw-end", runId, bytes: 4, truncated: false },
        { type: "result", runId, result: { recording: nativeEnvelope, outcome: { kind: "incomplete" }, error: null } },
      ];
      const init = `#!/bin/sh\n${records.map((record) => `/bin/busybox echo 'WITNESS/1 ${JSON.stringify(record)}'`).join("\n")}\n/bin/busybox poweroff -f\n`;
      appendFileSync(initrd, Buffer.concat([entry("init", 0o100755, Buffer.from(init)), entry("TRAILER!!!", 0)]));
      const archived = await runKvm({ kernel, initrd, lock: join(dir, "capacity.lock"), runId, signal: AbortSignal.timeout(20_000), onPhase: () => {}, archive });
      expect(archived).toMatchObject({ kind: "finished" });
      expect(archive.info().size).toBe(4);
      expect(Buffer.from((await archive.page(0, 16)).data, "base64").toString()).toBe("abc\n");
      assertNoGuest(initrd);
    } finally { archive.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 40_000);

  test.skipIf(!available)("QEMU startup failure and invalid guest protocol", async () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-kvm-fail-"));
    try {
      const initrd = image(dir, false);
      const missing = await runKvm({ kernel: join(dir, "missing-kernel"), initrd, lock: join(dir, "capacity.lock"), runId,
        signal: AbortSignal.timeout(20_000), onPhase: () => {} });
      expect(missing).toEqual({ kind: "failed", reason: "exit" });

      const init = "#!/bin/sh\n/bin/busybox echo 'WITNESS/1 {broken}'\n/bin/busybox sleep 30\n";
      appendFileSync(initrd, Buffer.concat([entry("init", 0o100755, Buffer.from(init)), entry("TRAILER!!!", 0)]));
      const broken = await runKvm({ kernel, initrd, lock: join(dir, "capacity.lock"), runId, signal: AbortSignal.timeout(20_000), onPhase: () => {} });
      expect(broken).toEqual({ kind: "failed", reason: "protocol" });
      assertNoGuest(initrd);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 40_000);

  test.skipIf(!available)("cancellation reaps guest and capacity lock rejects concurrent guest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-kvm-lock-"));
    try {
      const initrd = image(dir, true);
      const lock = join(dir, "capacity.lock");
      const controller = new AbortController();
      let started!: () => void;
      const ready = new Promise<void>((resolve) => { started = resolve; });
      const first = runKvm({ kernel, initrd, lock, runId, signal: controller.signal, onPhase: started });
      let began = false;
      try {
        await waitForGuestPhase(ready, first, 10_000);
        began = true;
        const second = await runKvm({ kernel, initrd, lock, runId, signal: AbortSignal.timeout(10_000), onPhase: () => {} });
        expect(second.kind).toBe("busy");
      } finally {
        controller.abort();
        let rescue: ReturnType<typeof setTimeout> | undefined;
        try {
          const owned = ownedGuestGroup(initrd);
          rescue = armOwnedProcessWatchdog(owned, () => ownedGuestGroup(initrd), () => {}, 6000);
        } catch {
          // Guest already exited
        }
        const settled = await first;
        if (began) expect(settled.kind).toBe("canceled");
        await waitForNoGuest(initrd);
        if (rescue !== undefined) clearTimeout(rescue);
      }
      assertNoGuest(initrd);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(!available)("parent crash reaps guest and releases capacity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-kvm-restart-"));
    try {
      const lock = join(dir, "capacity.lock");
      const initrd = image(dir, true, 3);
      const quickDir = mkdtempSync(join(dir, "quick-"));
      const quick = image(quickDir, false);
      const child = spawn(process.execPath, [fileURLToPath(new URL("../../fixtures/server/children/kvm-parent.ts", import.meta.url)), kernel, initrd, lock], { stdio: ["ignore", "pipe", "pipe"] });
      const closed = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
      let rescue: ReturnType<typeof setTimeout> | undefined;
      try {
        const ready = new Promise<void>((resolve) => { child.stdout.once("data", () => resolve()); });
        await waitForGuestPhase(ready, closed, 10_000);
        const owned = ownedGuestGroup(initrd);
        rescue = armOwnedProcessWatchdog(owned, () => ownedGuestGroup(initrd), () => {}, 20_000);
        expect(child.kill("SIGKILL")).toBe(true);
        await closed;
        let next = await runKvm({ kernel, initrd: quick, lock, runId, signal: AbortSignal.timeout(12_000), onPhase: () => {} });
        const retryUntil = Date.now() + 2_000;
        while (next.kind === "busy" && Date.now() < retryUntil) {
          await Bun.sleep(50);
          next = await runKvm({ kernel, initrd: quick, lock, runId, signal: AbortSignal.timeout(12_000), onPhase: () => {} });
        }
        expect(next.kind).toBe("finished");
        assertNoGuest(initrd);
        assertNoGuest(quick);
      } finally {
        if (rescue !== undefined) clearTimeout(rescue);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed.catch(() => undefined);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});

describe("Ptrace isolation", () => {
  const runId = "f9bd8ab5-29c9-4ca7-ad0c-5bd81640b51a";

  test.skipIf(!workerTestAvailable)("reads stopped target", async () => {
    const result = await runGuestProbe(runId, "/probe.js", [
      entry("probe.js", 0o100644, await readFile(join(root, "tests/fixtures/tools/worker/ptrace-probe.js"))),
      entry("work/ptrace-target.c", 0o100644, await readFile(join(root, "tests/fixtures/native/process/ptrace-target.c"))),
      entry("probe-config.json", 0o100644, Buffer.from(JSON.stringify({ runId, prefix: guestPrefix }))),
    ], true);
    expect(result.kind).toBe("finished");
    if (result.kind !== "finished" || !result.result.recording) throw new Error("Guest returned no ptrace evidence");
    const evidence = JSON.parse(result.result.recording) as {
      ptrace: boolean; scratchBytes: number; build: { status: number | null; stderr: string };
      cases: { dumpable: number; uid: number; noNewPrivs: string; capabilities: string; state: string; syscall: string; memory: string }[];
    };
    expect(evidence.build).toEqual({ status: 0, stderr: "" });
    expect(evidence.scratchBytes).toBe(512 * 1024 * 1024);
    expect(evidence.ptrace).toBe(true);
    expect(evidence.cases).toHaveLength(2);
    for (const [index, item] of evidence.cases.entries()) {
      expect(item).toMatchObject({ dumpable: index === 0 ? 1 : 0, uid: 1000, noNewPrivs: "1", capabilities: "0000000000000000", state: "T", memory: "GUEST_PTRACE_OK" });
      expect(item.syscall.length).toBeGreaterThan(0);
    }
  }, 120_000);
});

describe("Guest security", () => {
  const runId = "73f782aa-9439-4325-822b-40bf6fd9f468";
  const init = `#!/bin/sh\nexport PATH=/usr/bin:/bin LD_LIBRARY_PATH=/opt/rust-tsan/lib:/usr/lib HOME=/work TMPDIR=/work LANG=C\n/usr/bin/mount -t proc -o hidepid=2,nosuid,nodev,noexec proc /proc\n/bin/busybox chown 1000:1000 /work\n/usr/bin/setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --reuid=1000 --regid=1000 --clear-groups --no-new-privs -- /usr/bin/cc -std=gnu11 /probe.c -o /work/probe\n/usr/bin/bun --no-env-file --no-install /probe.js\n/bin/busybox poweroff -f\n`;
  const javascript = `import { spawnSync } from "node:child_process";\nconst p = spawnSync(${JSON.stringify(guestPrefix[0])}, [...${JSON.stringify(guestPrefix.slice(1))}, "/work/probe"], { cwd: "/work", env: { PATH: "/usr/bin:/bin", HOME: "/work", LANG: "C" }, stdio: ["ignore", "pipe", "pipe", "pipe"] });\nconst ok = p.status === 0 && p.stdout.toString().includes("BOUNDARY_OK");\nconst result = { recording: null, outcome: { kind: ok ? "passed" : "incomplete" }, error: ok ? null : { code: "PROBE_FAILED", message: 'status=' + p.status + ' ' + p.stderr.toString().slice(0, 400) } };\nprocess.stdout.write('WITNESS/1 ' + JSON.stringify({ type: 'result', runId: '${runId}', result }) + '\\n');\n`;

  test.skipIf(!workerTestAvailable)("guest denies host access", async () => {
    const dir = await mkdtemp(join(tmpdir(), "witness-kvm-boundary-"));
    try {
      const { imageSource, kernel } = resolveWorkerTestFiles();
      const imagePath = join(dir, "guest.cpio.gz");
      await copyWorkerTestImage(imageSource, imagePath);
      const padding = Buffer.alloc((4 - (await stat(imagePath)).size % 4) % 4);
      const source = await readFile(join(root, "tests/fixtures/native/process/kvm-boundary.c"));
      await appendFile(imagePath, Buffer.concat([padding, entry("init", 0o100755, Buffer.from(init)), entry("probe.js", 0o100644, Buffer.from(javascript)), entry("probe.c", 0o100644, source), entry("TRAILER!!!", 0, Buffer.alloc(0))]));
      const outcome = await runKvm({ kernel, initrd: imagePath, lock: join(dir, "lock"), runId, signal: new AbortController().signal, onPhase: () => {} });
      expect(outcome.kind).toBe("finished");
      if (outcome.kind === "finished") expect(outcome.result).toEqual({ recording: null, outcome: { kind: "passed" }, error: null });
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 120_000);
});
