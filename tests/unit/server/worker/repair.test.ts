// What: Tests worker repair cleanup and repair service orchestration.
// Why: Protects server-side repair lifecycle and cleanup invariants.
// Expected: Repair service transitions and cleanups preserve exact state and fail closed.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerCleanupMarkerError, cleanupWorkerJob, hasPendingWorkerCleanup, retryPendingWorkerCleanup } from "../../../../src/server/worker/repair/cleanup";
import { type RepairOperations, WorkerRepairFault, createWorkerRepairService } from "../../../../src/server/worker/repair/service";
import { withWorkerCapacityLock } from "../../../../src/server/worker/storage";

describe("Repair cleanup", () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "witness-cleanup-"));
    const cache = join(root, "worker");
    const staging = join(cache, "staging");
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(cache, "capacity.lock"), "");
    return { root, cache, staging };
  }

  test("Retains intent while capacity is busy and clears on retry", async () => {
    const { root, cache, staging } = fixture();
    const id = crypto.randomUUID();
    const job = join(staging, id);
    const live = join(staging, crypto.randomUUID());
    mkdirSync(job);
    mkdirSync(live);
    writeFileSync(join(live, "keep"), "active");
    try {
      await withWorkerCapacityLock(cache, async () => {
        await expect(cleanupWorkerJob(cache, id)).rejects.toMatchObject({ code: "CAPACITY_BUSY" });
        expect(existsSync(job)).toBe(true);
        expect(await hasPendingWorkerCleanup(cache)).toBe(true);
      });
      await retryPendingWorkerCleanup(cache);
      expect(existsSync(job)).toBe(false);
      expect(existsSync(join(live, "keep"))).toBe(true);
      expect(await hasPendingWorkerCleanup(cache)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Rejects symlinked markers and unsafe marker directories", async () => {
    const { root, cache, staging } = fixture();
    const id = crypto.randomUUID();
    const job = join(staging, id);
    const marks = join(cache, "pending-cleanup");
    mkdirSync(job);
    mkdirSync(marks, { mode: 0o700 });
    symlinkSync(job, join(marks, id));
    try {
      await expect(retryPendingWorkerCleanup(cache)).rejects.toThrow();
      expect(existsSync(job)).toBe(true);
      rmSync(marks, { recursive: true, force: true });
      symlinkSync(root, marks);
      await expect(cleanupWorkerJob(cache, id)).rejects.toBeInstanceOf(WorkerCleanupMarkerError);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("Repair service", () => {
  const generation = "a".repeat(64);
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  function operations(calls: string[]): RepairOperations {
    return {
      stage: async () => { calls.push("stage"); return generation; },
      verify: async () => { calls.push("verify"); },
      smoke: async () => { calls.push("smoke"); },
      activate: async () => { calls.push("activate"); },
      cleanup: async () => { calls.push("cleanup"); },
    };
  }

  async function terminal(service: ReturnType<typeof createWorkerRepairService>, id: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = service.get(id);
      if (["ready", "failed", "canceled"].includes(job.phase)) return job;
      await pause();
    }
    throw new Error("Repair did not finish");
  }

  test("Stages requested profile, verifies before activation, and blocks activation on smoke failure", async () => {
    const calls: string[] = [];
    const profiles: string[] = [];
    const ops = operations(calls);
    ops.stage = async (_id, _signal, profile) => { calls.push("stage"); profiles.push(profile); return generation; };
    const service = createWorkerRepairService(ops, () => false);
    expect((await terminal(service, service.start("observe-tsan").id))).toMatchObject({ phase: "ready", generation, error: null });
    expect(calls).toEqual(["stage", "verify", "smoke", "verify", "activate", "cleanup"]);
    expect(profiles).toEqual(["observe-tsan"]);
    await service.stop();

    const failCalls: string[] = [];
    const failOps = operations(failCalls);
    failOps.smoke = async () => { failCalls.push("smoke"); throw new WorkerRepairFault("SELF_TEST_FAILED", "Self-test failed."); };
    const failing = createWorkerRepairService(failOps, () => false);
    expect(await terminal(failing, failing.start().id)).toMatchObject({ phase: "failed", error: { code: "SELF_TEST_FAILED" } });
    expect(failCalls).toEqual(["stage", "verify", "smoke", "cleanup"]);
    await failing.stop();
  });

  test("Retries failed cleanup and preserves activated generation on post-activate cleanup error", async () => {
    const cleaned: string[] = [];
    let fail = true;
    const ops = operations([]);
    ops.cleanup = async (id) => { cleaned.push(id); if (fail) throw new Error("Cleanup failed"); };
    const service = createWorkerRepairService(ops, () => false);
    const first = service.start();
    expect(await terminal(service, first.id)).toMatchObject({ phase: "ready", generation, error: { code: "REPAIR_FAILED" } });
    expect(service.cleanupPending).toBe(true);
    fail = false;
    const second = service.start();
    expect(await terminal(service, second.id)).toMatchObject({ phase: "ready", error: null });
    expect(cleaned).toEqual([first.id, first.id, second.id]);
    expect(service.cleanupPending).toBe(false);
    await service.stop();
  });

  test("Cancellation awaits cleanup, activation prevents cancellation, and busy workers block setup", async () => {
    const calls: string[] = [];
    const started = deferred<void>();
    const exited = deferred<void>();
    const ops = operations(calls);
    ops.stage = async (_id, signal) => {
      calls.push("stage"); started.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      calls.push("abort"); await exited.promise; return generation;
    };
    const service = createWorkerRepairService(ops, () => false);
    const job = service.start();
    await started.promise;
    expect(() => service.start()).toThrow("busy");
    expect(service.cancel(job.id).phase).toBe("stopping");
    exited.resolve();
    expect((await terminal(service, job.id)).phase).toBe("canceled");
    expect(calls).toEqual(["stage", "abort", "cleanup"]);
    await service.stop();

    const entered = deferred<void>();
    const release = deferred<void>();
    const actOps = operations([]);
    actOps.activate = async () => { entered.resolve(); await release.promise; };
    const actService = createWorkerRepairService(actOps, () => false);
    const actJob = actService.start();
    await entered.promise;
    expect(() => actService.cancel(actJob.id)).toThrow("activation");
    release.resolve();
    expect((await terminal(actService, actJob.id)).phase).toBe("ready");
    await actService.stop();

    const captureBusy = createWorkerRepairService(operations([]), () => true);
    expect(() => captureBusy.start()).toThrow("busy");
    await captureBusy.stop();
  });

  test("Shutdown awaits in-progress setup", async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const ops = operations([]);
    ops.stage = async (_id, signal) => {
      entered.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      await release.promise;
      throw new Error("stopped");
    };
    const service = createWorkerRepairService(ops, () => false);
    const job = service.start();
    await entered.promise;
    let finished = false;
    const stopping = service.stop().then(() => { finished = true; });
    await pause();
    expect(finished).toBe(false);
    expect(service.get(job.id).phase).toBe("stopping");
    release.resolve();
    await stopping;
    expect(service.get(job.id).phase).toBe("canceled");
  });
});
