// Coordinates worker readiness checks and repair jobs
// Connects capture capacity to the repair lifecycle
// Cleans temporary worker state after jobs settle

import type { ObservationProfile } from "../../core/capture/options";
import type { WorkerHealth, WorkerRepair } from "../../core/worker/protocol";
import { checkWorkerHealth, type WorkerHealthProbes } from "./check-health";
import { activateWorkerGeneration } from "./generation/activate";
import { createWorkerGenerationStore } from "./generation/store";
import { verifyWorkerCandidate } from "./generation/verify-candidate";
import { workerPaths } from "./paths";
import { cleanupWorkerJob, hasPendingWorkerCleanup, retryPendingWorkerCleanup, WorkerCleanupMarkerError } from "./repair/cleanup";
import { createWorkerRepairService, repairCleanupMessage, WorkerRepairFault } from "./repair/service";
import { assertWorkerStorage, withWorkerStorageLock } from "./storage";

export interface WorkerControl {
  readonly busy: boolean;
  health(signal: AbortSignal): Promise<WorkerHealth>;
  start(profile?: ObservationProfile): WorkerRepair;
  get(id: string): WorkerRepair;
  cancel(id: string): WorkerRepair;
  stop(): Promise<void>;
}

export function createWorkerControl(captureBusy: () => boolean, paths: { root: string; cache: string } = workerPaths,
  probes?: Partial<WorkerHealthProbes>): WorkerControl {
  const { root, cache } = paths;
  const store = createWorkerGenerationStore(cache);
  const repairs = createWorkerRepairService({
    recover: async () => {
      try { await retryPendingWorkerCleanup(cache); }
      catch (error) {
        if (error instanceof WorkerRepairFault) throw error;
        throw new WorkerRepairFault("REPAIR_FAILED", repairCleanupMessage);
      }
    },
    stage: async (id, signal, profile) => {
      await assertWorkerStorage(cache);
      return (await import("./repair/stage")).stageWorker(root, id, signal, profile, cache);
    },
    verify: async (id, generation, signal) => verifyWorkerCandidate(root, store.candidateGeneration(id, generation), signal),
    smoke: async (id, generation, signal, profile) => (await import("./repair/smoke")).smokeWorker(root, cache, id, generation, signal, profile),
    activate: async (id, generation) => withWorkerStorageLock(cache, () => activateWorkerGeneration(root, cache, id, generation), generation),
    cleanup: async (id) => {
      try { await cleanupWorkerJob(cache, id); }
      catch (error) {
        if (error instanceof WorkerCleanupMarkerError) throw new WorkerRepairFault("REPAIR_FAILED",
          "The worker could not save cleanup recovery information. Keep the application running and retry repair.");
        throw error;
      }
    },
  }, captureBusy);
  return {
    get busy() { return repairs.busy; },
    async health(signal) {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(new DOMException("Health check timed out", "TimeoutError")), 30_000);
      let health: WorkerHealth;
      try {
        health = await checkWorkerHealth({ root, cache, signal: AbortSignal.any([signal, timeout.signal]), ...(probes ? { probes } : {}) });
      } finally {
        clearTimeout(timer);
      }
      const current = repairs.current;
      if (current) return { ...health, state: "repairing", canRepair: false, activeRepair: current };
      if (captureBusy()) return { ...health, state: "busy", canRepair: false,
        issues: [...health.issues.filter((issue) => issue.code !== "CAPACITY_BUSY").slice(0, 15),
          { code: "CAPACITY_BUSY", message: "A capture is running or stopping." }] };
      // Cleanup remains available even when the worker cannot be rebuilt yet
      let pending = repairs.cleanupPending;
      try { pending ||= await hasPendingWorkerCleanup(cache); }
      catch { return { ...health, canRepair: false,
        issues: [...health.issues.slice(0, 15), { code: "REPAIR_FAILED", message: "Worker cleanup records are inaccessible or unsafe." }] }; }
      if (pending && health.state !== "busy") return { ...health, canRepair: true,
        issues: [...health.issues.slice(0, 15), { code: "REPAIR_FAILED", message: repairCleanupMessage }] };
      if (health.canRepair) {
        try { await assertWorkerStorage(cache); }
        catch (error) {
          if (!(error instanceof WorkerRepairFault)) throw error;
          return { ...health, canRepair: false, issues: [...health.issues.slice(0, 15), { code: error.code, message: error.message }] };
        }
      }
      return health;
    },
    start: (profile) => repairs.start(profile), get: (id) => repairs.get(id), cancel: (id) => repairs.cancel(id), stop: () => repairs.stop(),
  };
}
