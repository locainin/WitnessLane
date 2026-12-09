// What: Tests worker health checks, control, hashes, paths, and storage (Worker health, Worker control, Worker hashes, Worker paths, Worker storage).
// Why: Protects the src/core/worker/protocol, src/server/worker/check-health, src/server/worker/control invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkerHealthSchema } from "../../../../src/core/worker/protocol";
import { type WorkerHealthProbes, checkWorkerHealth } from "../../../../src/server/worker/check-health";
import { createWorkerControl } from "../../../../src/server/worker/control";
import { fileHash, sourceHashesMatch } from "../../../../src/server/worker/hashes";
import { workerPaths } from "../../../../src/server/worker/paths";
import { assertWorkerStorage, withWorkerStorageLock } from "../../../../src/server/worker/storage";
import { copyWorkerRecipe, workerFixture, writeActive } from "../../../fixtures/server/worker";

describe("Worker health & control", () => {
  const healthyProbes: WorkerHealthProbes = {
    kvm: () => true,
    missingCaptureTools: () => [],
    missingRepairTools: async () => [],
    capacity: async () => "free",
  };
  const check = (root: string, cache: string, probes: WorkerHealthProbes = healthyProbes) =>
    checkWorkerHealth({ root, cache, signal: new AbortController().signal, probes });

  test("Ready worker skips repair checks while missing worker reports prerequisites", async () => {
    const { root, cache } = workerFixture();
    try {
      const missing = await check(root, cache);
      expect(missing).toMatchObject({ state: "missing", generation: null, canRepair: true });
      const blocked = await check(root, cache, { ...healthyProbes, missingRepairTools: async () => ["clang"] });
      expect(blocked.canRepair).toBe(false);
      expect(blocked.issues.map((issue) => issue.code)).toContain("TOOL_MISSING");

      const generation = writeActive(cache, "valid");
      let repairChecks = 0;
      const ready = await check(root, cache, { ...healthyProbes, missingRepairTools: async () => { repairChecks++; return ["rustc"]; } });
      expect(WorkerHealthSchema.parse(ready)).toEqual({ state: "ready", generation: generation.id, issues: [], canRepair: false,
        profiles: [], languages: ["c", "rust"] });
      expect(repairChecks).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Damaged artifacts, invalid pointer, KVM failure, and unsafe capacity fail closed", async () => {
    const { root, cache } = workerFixture();
    try {
      const generation = writeActive(cache, "valid");
      writeFileSync(join(root, "tools/capture/guest.ts"), "changed source");
      writeFileSync(join(generation.directory, "kernel"), "changed kernel");
      writeFileSync(join(generation.directory, "guest.cpio.gz"), "changed image");
      const changed = await check(root, cache);
      expect(changed).toMatchObject({ state: "changed", generation: generation.id, canRepair: true });
      expect(changed.issues.map((issue) => issue.code).sort()).toEqual(["IMAGE_MISMATCH", "KERNEL_MISMATCH", "SOURCE_CHANGED"]);

      const noKvm = await check(root, cache, { ...healthyProbes, kvm: () => false, missingCaptureTools: () => ["qemu-system-x86_64"] });
      expect(noKvm).toMatchObject({ state: "unavailable", canRepair: false });
      expect(noKvm.issues.map((issue) => issue.code)).toContain("KVM_UNAVAILABLE");

      writeFileSync(join(cache, "active"), "invalid\n");
      expect(await check(root, cache)).toMatchObject({ state: "incompatible", generation: null, canRepair: true });

      symlinkSync(join(cache, "kernel"), join(cache, "capacity.lock"));
      const { capacity: _cap, ...otherProbes } = healthyProbes;
      const unsafe = await checkWorkerHealth({ root, cache, signal: new AbortController().signal, probes: otherProbes });
      expect(unsafe.issues.map((issue) => issue.code)).toContain("CAPACITY_UNAVAILABLE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Cancellation stops health check and control tracks source drift", async () => {
    const { root, cache } = workerFixture();
    try {
      writeActive(cache, "old");
      copyWorkerRecipe(root);
      const signal = AbortSignal.abort(new Error("check canceled"));
      await expect(checkWorkerHealth({ root, cache, signal, probes: healthyProbes })).rejects.toThrow("check canceled");

      const guest = join(root, "tools/capture/guest.ts");
      const control = createWorkerControl(() => false, { root, cache }, healthyProbes);
      writeFileSync(guest, "changed guest");
      expect((await control.health(new AbortController().signal)).canRepair).toBe(true);
      writeFileSync(guest, "source:tools/capture/guest.ts");
      expect((await control.health(new AbortController().signal)).state).toBe("ready");
      await control.stop();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Worker hashes & paths", () => {
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");

  test("Source and included observer header changes invalidate image", async () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-integrity-"));
    try {
      mkdirSync(join(dir, "tools/capture/llvm-observer/threads"), { recursive: true });
      const pass = "tools/capture/llvm-observer/pass.cpp";
      const header = "tools/capture/llvm-observer/threads/mixed-custody.h";
      const source = '#include "threads/mixed-custody.h"\n';
      const sources: Record<string, string> = { [pass]: hash(source) };
      writeFileSync(join(dir, pass), source);
      const signal = new AbortController().signal;
      expect(await sourceHashesMatch(dir, sources, signal)).toBe(false);
      sources[header] = hash("reviewed header");
      writeFileSync(join(dir, header), "reviewed header");
      expect(await sourceHashesMatch(dir, sources, signal)).toBe(true);
      writeFileSync(join(dir, header), "changed header");
      expect(await sourceHashesMatch(dir, sources, signal)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("Rejects path escapes, oversized files, and honors cancellation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-integrity-"));
    const outside = mkdtempSync(join(tmpdir(), "witness-outside-"));
    try {
      writeFileSync(join(outside, "file"), "outside");
      symlinkSync(join(outside, "file"), join(dir, "link"));
      const signal = new AbortController().signal;
      expect(await sourceHashesMatch(dir, { link: hash("outside") }, signal)).toBe(false);
      expect(await sourceHashesMatch(dir, { "../outside": hash("outside") }, signal)).toBe(false);

      const big = join(dir, "source");
      writeFileSync(big, "");
      truncateSync(big, 64 * 1024 * 1024 + 1);
      const digest = await fileHash(big, signal);
      expect(await sourceHashesMatch(dir, { source: digest }, signal)).toBe(false);

      const aborted = AbortSignal.abort(new Error("already canceled"));
      await expect(sourceHashesMatch(dir, { "../outside": "a".repeat(64) }, aborted)).rejects.toThrow("already canceled");
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
  });

  test("Resolves frozen checkout worker paths", () => {
    const checkout = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
    expect(workerPaths).toEqual({ root: checkout, cache: join(checkout, ".local-runs", "worker") });
    expect(Object.isFrozen(workerPaths)).toBe(true);
  });
});

describe("Worker storage", () => {
  const enoughSpace = async () => ({ bsize: 1n, bavail: 5n * 1024n * 1024n * 1024n });

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "witness-worker-storage-"));
    const cache = join(root, ".local-runs/worker");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "capacity.lock"), "");
    return { root, cache };
  }

  async function competingLock(path: string): Promise<number | null> {
    const child = spawn("/usr/bin/flock", ["--nonblock", "--conflict-exit-code", "200", path, "/usr/bin/true"], { stdio: "ignore" });
    return await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  }

  test("Enforces retained generation limit, disk space floor, and symlink rejection", async () => {
    const { root, cache } = fixture();
    try {
      const dir = join(cache, "generations");
      mkdirSync(dir);
      mkdirSync(join(dir, "published"));
      writeFileSync(join(dir, ".partial"), "keep");
      symlinkSync("published", join(dir, "link"));
      await expect(assertWorkerStorage(cache, enoughSpace)).resolves.toBeUndefined();
      writeFileSync(join(dir, "fourth"), "keep too");
      await expect(assertWorkerStorage(cache, enoughSpace)).rejects.toMatchObject({ code: "STORAGE_LIMIT" });
      expect(readFileSync(join(dir, "fourth"), "utf8")).toBe("keep too");

      rmSync(dir, { recursive: true, force: true });
      const tooLittle = async () => ({ bsize: 1n, bavail: 5n * 1024n * 1024n * 1024n - 1n });
      await expect(assertWorkerStorage(cache, tooLittle)).rejects.toMatchObject({ code: "STORAGE_LIMIT" });
      await expect(assertWorkerStorage(cache, async () => { throw new Error("unavailable"); })).rejects.toMatchObject({ code: "REPAIR_FAILED" });

      const alias = join(root, "alias");
      symlinkSync(join(root, ".local-runs"), alias);
      await expect(assertWorkerStorage(join(alias, "worker"), enoughSpace)).rejects.toMatchObject({ code: "REPAIR_FAILED" });
      await expect(withWorkerStorageLock(join(alias, "worker"), async () => "no")).rejects.toMatchObject({ code: "CAPACITY_UNAVAILABLE" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Activation lock serializes access, releases on failure, and rechecks storage", async () => {
    const { root, cache } = fixture();
    try {
      const value = await withWorkerStorageLock(cache, async () => {
        expect(await competingLock(join(cache, "capacity.lock"))).toBe(200);
        await expect(withWorkerStorageLock(cache, async () => "no")).rejects.toMatchObject({ code: "CAPACITY_BUSY" });
        return "committed";
      });
      expect(value).toBe("committed");
      expect(await competingLock(join(cache, "capacity.lock"))).toBe(0);

      await expect(withWorkerStorageLock(cache, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
      expect(await competingLock(join(cache, "capacity.lock"))).toBe(0);

      const dir = join(cache, "generations");
      mkdirSync(dir);
      for (let i = 0; i < 4; i++) writeFileSync(join(dir, String(i)), `existing ${i}`);
      await expect(withWorkerStorageLock(cache, async () => {})).rejects.toMatchObject({ code: "STORAGE_LIMIT" });
      expect(await competingLock(join(cache, "capacity.lock"))).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
