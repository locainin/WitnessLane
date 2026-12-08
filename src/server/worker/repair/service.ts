// Manages the worker repair job lifecycle
// Runs preparation, validation and activation in order
// Keeps failures and cancellation visible to the caller

import { randomUUID } from "node:crypto";
import { WorkerGenerationSchema, type WorkerIssue, type WorkerRepair } from "../../../core/worker/protocol";
import type { ObservationProfile } from "../../../core/capture/options";
import { InspectionError } from "../../inspect";

export const repairCleanupMessage = "The worker could not remove its temporary files. A later repair will retry cleanup.";

export interface RepairOperations {
  recover?(): Promise<void>;
  stage(id: string, signal: AbortSignal, profile: ObservationProfile): Promise<string>;
  verify(id: string, generation: string, signal: AbortSignal): Promise<void>;
  smoke(id: string, generation: string, signal: AbortSignal, profile: ObservationProfile): Promise<void>;
  activate(id: string, generation: string): Promise<void>;
  cleanup(id: string): Promise<void>;
}

export class WorkerRepairFault extends Error {
  constructor(readonly code: WorkerIssue["code"], message: string) { super(message); }
}

interface Entry {
  job: WorkerRepair;
  profile: ObservationProfile;
  abort: AbortController;
  done: Promise<void>;
}

function interrupted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error("Repair interrupted");
}

function repairError(error: unknown): WorkerIssue {
  if (error instanceof WorkerRepairFault && error.message.length > 0 && error.message.length <= 512) {
    return { code: error.code, message: error.message };
  }
  return { code: "REPAIR_FAILED", message: "The worker setup could not be completed." };
}

class WorkerRepairService {
  private readonly jobs = new Map<string, Entry>();
  private active: Entry | null = null;
  private pendingCleanup: string | null = null;
  private stopping = false;

  constructor(private readonly ops: RepairOperations, private readonly captureBusy: () => boolean) {}

  get busy(): boolean { return this.active !== null; }
  get current(): WorkerRepair | null { return this.active ? { ...this.active.job } : null; }
  get cleanupPending(): boolean { return this.pendingCleanup !== null; }

  private entry(id: string): Entry {
    const entry = this.jobs.get(id);
    if (!entry) throw new InspectionError(404, "REPAIR_NOT_FOUND", "Worker setup was not found.");
    return entry;
  }

  get(id: string): WorkerRepair { return { ...this.entry(id).job }; }

  start(profile: ObservationProfile = "observe"): WorkerRepair {
    if (this.stopping || this.active || this.captureBusy()) throw new InspectionError(409, "WORKER_BUSY", "The worker is busy running or stopping another job.");
    // Keep a bounded set of completed status records
    if (this.jobs.size >= 16) this.jobs.delete(this.jobs.keys().next().value!);
    const job: WorkerRepair = { id: randomUUID(), phase: "queued", generation: null, error: null };
    const entry: Entry = { job, profile, abort: new AbortController(), done: Promise.resolve() };
    this.jobs.set(job.id, entry);
    this.active = entry;
    entry.done = Promise.resolve().then(() => this.execute(entry));
    return { ...job };
  }

  cancel(id: string): WorkerRepair {
    const entry = this.entry(id);
    if (entry === this.active && entry.job.phase === "activating") throw new InspectionError(409, "REPAIR_COMMITTING", "Worker activation has started and cannot be canceled.");
    if (entry === this.active && !entry.abort.signal.aborted) {
      entry.job.phase = "stopping";
      entry.abort.abort();
    }
    return { ...entry.job };
  }

  private async build(entry: Entry): Promise<void> {
    const { job, abort } = entry;
    const signal = abort.signal;
    interrupted(signal);
    job.phase = "building";
    const generation = WorkerGenerationSchema.parse(await this.ops.stage(job.id, signal, entry.profile));
    interrupted(signal);
    job.generation = generation;
    job.phase = "verifying";
    await this.ops.verify(job.id, generation, signal);
    interrupted(signal);
    job.phase = "testing";
    await this.ops.smoke(job.id, generation, signal, entry.profile);
    interrupted(signal);
    job.phase = "verifying";
    await this.ops.verify(job.id, generation, signal);
    interrupted(signal);
    // Once activation starts, the atomic pointer update must finish
    job.phase = "activating";
    await this.ops.activate(job.id, generation);
  }

  private async execute(entry: Entry): Promise<void> {
    // A failed cleanup remains owned by its original repair
    if (this.pendingCleanup !== null) {
      try {
        await this.ops.cleanup(this.pendingCleanup);
        this.pendingCleanup = null;
      } catch (error) {
        entry.job.phase = "failed";
        entry.job.error = error instanceof WorkerRepairFault ? repairError(error) : { code: "REPAIR_FAILED", message: repairCleanupMessage };
        if (this.active === entry) this.active = null;
        return;
      }
      if (entry.abort.signal.aborted) {
        entry.job.phase = "canceled";
        if (this.active === entry) this.active = null;
        return;
      }
    }
    try { await this.ops.recover?.(); }
    catch (error) {
      if (entry.abort.signal.aborted) entry.job.phase = "canceled";
      else { entry.job.phase = "failed"; entry.job.error = repairError(error); }
      if (this.active === entry) this.active = null;
      return;
    }
    if (entry.abort.signal.aborted) {
      entry.job.phase = "canceled";
      if (this.active === entry) this.active = null;
      return;
    }
    let error: unknown;
    let committed = false;
    let cleaned = true;
    try { await this.build(entry); committed = true; }
    catch (caught) { error = caught; }
    try { await this.ops.cleanup(entry.job.id); }
    catch (caught) {
      cleaned = false;
      this.pendingCleanup = entry.job.id;
      error = caught instanceof WorkerRepairFault ? caught : new WorkerRepairFault("REPAIR_FAILED", repairCleanupMessage);
    }
    if (committed) entry.job.phase = "ready";
    else if (entry.abort.signal.aborted && cleaned) entry.job.phase = "canceled";
    else { entry.job.phase = "failed"; entry.job.error = repairError(error); }
    if (committed && !cleaned) entry.job.error = repairError(error);
    if (this.active === entry) this.active = null;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const entry = this.active;
    if (!entry) return;
    if (entry.job.phase !== "activating") {
      entry.job.phase = "stopping";
      entry.abort.abort();
    }
    await entry.done;
  }
}

export function createWorkerRepairService(ops: RepairOperations, captureBusy: () => boolean) {
  return new WorkerRepairService(ops, captureBusy);
}
