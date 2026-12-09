// Runs browser effects for worker health and repair
// Updates readiness as setup progresses or fails
// Keeps asynchronous worker requests cancelable

import type { WorkerHealth, WorkerRepair } from "../../core/worker/protocol";
import type { ObservationProfile } from "../../core/capture/options";
import { ApiResponseError, cancelWorkerRepair, checkWorker, startWorkerRepair, workerHealth, workerRepairStatus } from "../api";
import type { WorkerState, WorkspaceAction, WorkspaceState } from "../workspace/state";

interface WorkerEffectsOptions {
  getState(): WorkspaceState;
  dispatch(action: WorkspaceAction): void;
}

interface Operation {
  id: string;
  kind: "check" | "repair";
  controller: AbortController;
  poll: AbortController | null;
  wake: (() => void) | null;
  jobId: string | null;
  cancelRequested: boolean;
  cancelSent: boolean;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "The worker request could not be completed.";
}

function terminal(job: WorkerRepair): boolean {
  return job.phase === "ready" || job.phase === "failed" || job.phase === "canceled";
}

function cancellationPending(operation: Operation): boolean {
  return operation.cancelRequested && !operation.cancelSent;
}

function canCancel(operation: Operation, job: WorkerRepair): boolean {
  return operation.kind === "repair" && !terminal(job) && job.phase !== "activating" &&
    job.phase !== "stopping" && !operation.cancelRequested;
}

function retryable(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof ApiResponseError && (error.status === 429 || error.status >= 500));
}

function healthMessage(health: WorkerHealth): string {
  if (health.issues[0]) return health.issues[0].message;
  if (health.state === "ready") return "Worker ready.";
  return `Worker status: ${health.state}.`;
}

function verifyRepairHealth(job: WorkerRepair, health: WorkerHealth, previous: string | null): void {
  if (health.state === "ready" && !health.generation) throw new Error("Ready worker has no verified generation.");
  if (job.phase === "ready") {
    if (!job.generation || health.state !== "ready" || health.generation !== job.generation) {
      throw new Error("Verified worker generation does not match the completed repair.");
    }
  } else if (health.state === "ready" && health.generation !== previous) {
    throw new Error("Worker generation changed after an unfinished repair.");
  }
}

// Own one health check or repair while the reducer owns the visible state
export class WorkerEffects {
  private active: Operation | null = null;
  private disposed = false;

  constructor(private readonly options: WorkerEffectsOptions) {}

  private current(operation: Operation): boolean {
    return !this.disposed && this.active === operation && !operation.controller.signal.aborted;
  }

  private begin(kind: Operation["kind"]): Operation | null {
    if (this.disposed || this.active?.kind === "repair") return null;
    // A later health request can retire a stalled earlier request
    this.active?.controller.abort();
    const operation: Operation = {
      id: crypto.randomUUID(), kind, controller: new AbortController(), poll: null, wake: null,
      jobId: null, cancelRequested: false, cancelSent: false,
    };
    this.active = operation;
    this.options.dispatch({ type: "worker/started", id: operation.id });
    return operation;
  }

  private update(operation: Operation, patch: Partial<WorkerState>): void {
    if (!this.current(operation)) return;
    const worker = this.options.getState().worker;
    if (worker.requestId !== operation.id) return;
    this.options.dispatch({ type: "worker/updated", id: operation.id, worker: { ...worker, ...patch, requestId: operation.id } });
  }

  private finish(operation: Operation): void {
    if (this.active === operation) this.active = null;
  }

  async check(initial = false): Promise<void> {
    const operation = this.begin("check");
    if (!operation) return;
    try {
      const health = await (initial ? workerHealth : checkWorker)(operation.controller.signal);
      if (!this.current(operation)) return;
      if (health.state === "repairing" && health.activeRepair) {
        // Reconnect to the server-owned repair instead of starting another one
        await this.reconnect(operation, health, health.activeRepair);
        return;
      }
      if (health.state === "ready" && !health.generation) throw new Error("Ready worker has no verified generation.");
      this.update(operation, {
        phase: health.state, generation: health.generation, issues: health.issues, profiles: health.profiles,
        canRepair: health.canRepair, repair: null, message: healthMessage(health),
      });
    } catch (error) {
      this.update(operation, { phase: "unavailable", issues: [], canRepair: false, repair: null, message: `Worker check failed: ${message(error)}` });
    } finally {
      this.finish(operation);
    }
  }

  private async reconnect(operation: Operation, health: WorkerHealth, job: WorkerRepair): Promise<void> {
    operation.kind = "repair";
    operation.jobId = job.id;
    const previous = health.generation ?? this.options.getState().worker.generation;
    this.update(operation, { generation: previous, issues: health.issues, canRepair: false });
    await this.followRepair(operation, job, previous);
  }

  private progress(operation: Operation, job: WorkerRepair): void {
    // Job updates never replace the last verified active generation
    this.update(operation, { phase: "repairing", canRepair: false,
      repair: { ...job, canceling: operation.cancelRequested && !terminal(job) },
      message: terminal(job) ? "Confirming worker health…" : "Repairing worker…" });
  }

  private wait(operation: Operation, delay: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        operation.controller.signal.removeEventListener("abort", done);
        if (operation.wake === done) operation.wake = null;
        resolve();
      };
      const timer = setTimeout(done, delay);
      operation.wake = done;
      operation.controller.signal.addEventListener("abort", done, { once: true });
      if (operation.controller.signal.aborted) done();
    });
  }

  private verifyJob(operation: Operation, job: WorkerRepair): void {
    if (job.id !== operation.jobId) throw new Error("Repair response has a different job identity.");
  }

  private async poll(operation: Operation, id: string): Promise<WorkerRepair> {
    const controller = new AbortController();
    operation.poll = controller;
    try { return await workerRepairStatus(id, AbortSignal.any([operation.controller.signal, controller.signal])); }
    finally { if (operation.poll === controller) operation.poll = null; }
  }

  private async requestCancellation(operation: Operation, job: WorkerRepair, delay: number): Promise<[WorkerRepair, number]> {
    try {
      const canceled = await cancelWorkerRepair(job.id, operation.controller.signal);
      this.verifyJob(operation, canceled);
      operation.cancelSent = true;
      job = canceled;
      this.progress(operation, job);
      delay = 400;
    } catch (error) {
      if (this.current(operation)) {
        // A failed cancellation is not proof that the repair stopped
        operation.cancelRequested = false;
        this.update(operation, { message: `Cancellation request failed: ${message(error)}`,
          repair: { ...job, canceling: false } });
      }
    }
    return [job, delay];
  }

  private async pollProgress(operation: Operation, job: WorkerRepair, delay: number): Promise<[WorkerRepair, number]> {
    try {
      const next = await this.poll(operation, job.id);
      if (cancellationPending(operation)) return [job, delay];
      this.verifyJob(operation, next);
      job = next;
      delay = 400;
      this.progress(operation, job);
    } catch (error) {
      if (!this.current(operation) || cancellationPending(operation)) return [job, delay];
      if (!retryable(error)) throw error;
      this.update(operation, { message: `Repair status interrupted: ${message(error)} Retrying…` });
      delay = Math.min(delay * 2, 4000);
    }
    return [job, delay];
  }

  private async watch(operation: Operation, initial: WorkerRepair): Promise<WorkerRepair> {
    let job = initial;
    let delay = 400;
    while (this.current(operation) && !terminal(job)) {
      if (cancellationPending(operation)) {
        [job, delay] = await this.requestCancellation(operation, job, delay);
        continue;
      }
      await this.wait(operation, delay);
      if (!this.current(operation)) break;
      if (cancellationPending(operation)) continue;
      [job, delay] = await this.pollProgress(operation, job, delay);
    }
    return job;
  }

  private async followRepair(operation: Operation, job: WorkerRepair, previous: string | null): Promise<void> {
    this.progress(operation, job);
    const finished = await this.watch(operation, job);
    if (this.current(operation) && terminal(finished)) await this.confirm(operation, finished, previous);
  }

  private async confirm(operation: Operation, job: WorkerRepair, previous: string | null): Promise<void> {
    const health = await workerHealth(operation.controller.signal);
    verifyRepairHealth(job, health, previous);
    const result = job.phase === "ready" ? "Worker repair complete."
      : job.phase === "canceled" ? "Worker repair canceled."
        : `Worker repair failed${job.error ? `: ${job.error.message}` : "."}`;
    this.update(operation, {
      phase: health.state, generation: health.generation, profiles: health.profiles,
      issues: health.issues, canRepair: health.canRepair, repair: { ...job, canceling: false }, message: result,
    });
  }

  async repair(profile: ObservationProfile = "observe"): Promise<void> {
    const worker = this.options.getState().worker;
    const prepareTsan = profile === "observe-tsan" && worker.phase === "ready" && worker.profiles?.includes("observe-tsan") === false;
    if ((!worker.canRepair && !prepareTsan) || worker.phase === "repairing") return;
    const operation = this.begin("repair");
    if (!operation) return;
    const previous = worker.generation;
    this.update(operation, { phase: "repairing", canRepair: false, repair: null, message: "Preparing worker repair…" });
    try {
      const started = await startWorkerRepair(operation.controller.signal, profile);
      if (!this.current(operation)) return;
      operation.jobId = started.id;
      await this.followRepair(operation, started, previous);
    } catch (error) {
      this.update(operation, { phase: "unavailable", generation: previous, issues: [], canRepair: false,
        message: `Worker repair could not be confirmed: ${message(error)}` });
    } finally {
      this.finish(operation);
    }
  }

  cancel(): void {
    const operation = this.active;
    const job = this.options.getState().worker.repair;
    if (!operation || !job || !canCancel(operation, job)) return;
    operation.cancelRequested = true;
    this.update(operation, { repair: { ...job, canceling: true }, message: "Stopping worker repair…" });
    // Wake a delay or interrupt a status request before sending cancellation
    operation.poll?.abort();
    operation.wake?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const operation = this.active;
    this.active = null;
    operation?.controller.abort();
    operation?.poll?.abort();
    operation?.wake?.();
  }
}
