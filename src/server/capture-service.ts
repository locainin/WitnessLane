// Manages capture requests, jobs and their recordings
// Binds each job to its inspected source and worker generation
// Tracks cancellation, retries and access to validated output

import { createHash, randomUUID } from "node:crypto";
import { CaptureWorkerResultSchema, type CaptureJob, type CapturePhase, type CapturePlan, type CaptureWorker, type CaptureWorkerResult, type RunRequest } from "../core/capture";
import { createPlanProcess, ParserProcessError } from "./parser-process";
import { sha256 } from "../core/trace";
import { readRecording, recordingEvidence } from "../core/recording";
import { InspectionError, type createInspectionService } from "./inspect";
import { outcomeWithoutRecording, recordingOutcome } from "./capture-outcome";
import { targetEnvKey } from "../core/capture/target-env";
import { captureOptionsKey } from "../core/capture/options";
import { RawArchiveBusy } from "./raw-archive";

const maxJobs = 4;
const maxRequests = 4096;
interface Entry {
  job: CaptureJob;
  abort: AbortController;
  recording: string | null;
  finished: Promise<void>;
  workerGeneration: string | null;
  capturePlanId: string;
}
interface RequestIdentity { id: string; inspectionId: string; sourceHash: string; expectedWorkerGeneration: string | null;
  regionSelection: string | null; targetEnvHash: string; optionsHash: string }
const failed = (code: string, message: string) => ({ code, message });

type RecordingBundle = ReturnType<typeof recordingEvidence>["bundle"];
type CaptureResult = Pick<CaptureWorkerResult, "recording" | "outcome" | "error">;

function checkOriginal(bundle: RecordingBundle, plan: CapturePlan): void {
  const original = bundle.sources.find((source) => source.id === "original");
  if (bundle.origin !== "native-recording" || bundle.runId !== plan.runId || !original || original.text !== plan.canonicalText || original.sha256 !== plan.sourceHash) throw new Error("Source mismatch");
}

async function checkSubmitted(bundle: RecordingBundle, plan: CapturePlan): Promise<void> {
  const submitted = bundle.sources.find((source) => source.id === "submitted");
  if (!submitted || submitted.text !== plan.submittedText || submitted.sha256 !== await sha256(plan.submittedText)) throw new Error("Submitted source mismatch");
}

class CaptureService {
  private readonly jobs = new Map<string, Entry>();
  // Keep small tombstones after artifact eviction so a retry cannot run twice
  private readonly requests = new Map<string, RequestIdentity>();
  private active: Entry | null = null;
  private rawDownloads = 0;
  private readonly rawDownloadPins = new Map<string, number>();
  private planning: { input: RunRequest; promise: Promise<CaptureJob> } | null = null;
  private readonly planner = createPlanProcess(4000);
  private stopping = false;

  constructor(private readonly inspections: ReturnType<typeof createInspectionService>, private readonly worker: CaptureWorker,
    private readonly repairBusy: () => boolean) {}

  get busy(): boolean { return this.active !== null || this.planning !== null; }

  private entry(id: string): Entry {
    const entry = this.jobs.get(id);
    if (!entry) throw new InspectionError(404, "RUN_NOT_FOUND", "Capture was not found.");
    return entry;
  }

  private phase(entry: Entry, phase: CapturePhase): void {
    if (!entry.abort.signal.aborted && entry.job.outcome === null && entry.job.error === null &&
        (phase === "compiling" || phase === "recording" || phase === "validating")) {
      entry.job = { ...entry.job, phase };
    }
  }

  private async validateResult(entry: Entry, plan: CapturePlan, raw: unknown): Promise<CaptureResult> {
    const result = CaptureWorkerResultSchema.parse(raw);
    if (entry.workerGeneration !== null && (result.workerGeneration !== entry.workerGeneration || result.capturePlanId !== entry.capturePlanId)) {
      return { recording: null, outcome: { kind: "incomplete" },
        error: failed("WORKER_IDENTITY_MISMATCH", "The worker returned a result from a different capture plan or generation.") };
    }
    const outcome = outcomeWithoutRecording(result.outcome);
    if (result.recording === null) return { ...result, outcome };
    this.phase(entry, "validating");
    try {
      const validated = await readRecording(result.recording, "supervised");
      const bundle = recordingEvidence(validated).bundle;
      checkOriginal(bundle, plan);
      if (plan.submittedText !== plan.canonicalText) await checkSubmitted(bundle, plan);
      const recordedEnv = validated.native?.envelope.targetEnv;
      if (targetEnvKey(recordedEnv) !== targetEnvKey(plan.targetEnv)) {
        throw new Error("Target environment mismatch");
      }
      const recordedOptions = validated.native?.envelope.captureOptions;
      if (captureOptionsKey(recordedOptions) !== captureOptionsKey(plan.captureOptions)) {
        throw new Error("Capture options mismatch");
      }
      return { ...result, outcome: recordingOutcome(validated, result.outcome) };
    } catch {
      return { recording: null, outcome, error: failed("INVALID_RECORDING", "The worker returned an invalid or mismatched recording.") };
    }
  }

  private finish(entry: Entry, result: CaptureResult): void {
    const { outcome, recording, error } = result;
    // Publish the validated recording and the terminal state together
    entry.recording = recording;
    if (entry.abort.signal.aborted || outcome.kind === "canceled") {
      entry.job = { ...entry.job, phase: "canceled", outcome: { kind: "canceled" }, error, recordingAvailable: recording !== null };
    } else if (error || recording === null) {
      entry.job = { ...entry.job, phase: "failed", outcome,
        error: error ?? failed("INCOMPLETE_CAPTURE", "Capture ended without a valid recording."), recordingAvailable: recording !== null };
    } else {
      entry.job = { ...entry.job, phase: "ready", outcome, error: null, recordingAvailable: true };
    }
  }

  private fail(entry: Entry): void {
    entry.job = entry.abort.signal.aborted
      ? { ...entry.job, phase: "canceled", outcome: { kind: "canceled" }, error: null, recordingAvailable: false }
      : { ...entry.job, phase: "failed", outcome: null, error: failed("WORKER_FAILED", "The isolated capture worker failed."), recordingAvailable: false };
  }

  private async execute(entry: Entry, plan: CapturePlan): Promise<void> {
    try {
      const raw = await this.worker.capture(plan, { signal: entry.abort.signal, onPhase: (phase) => this.phase(entry, phase),
        workerGeneration: entry.workerGeneration, capturePlanId: entry.capturePlanId });
      this.finish(entry, await this.validateResult(entry, plan, raw));
    } catch {
      this.fail(entry);
    } finally {
      if (entry.recording === null) this.worker.discardRaw?.(plan.runId);
      // The worker resolves only after its complete guest process is reaped
      if (this.active === entry) this.active = null;
    }
  }

  private prior(input: RunRequest, targetEnvHash: string, optionsHash: string): CaptureJob | null {
    const previous = this.requests.get(input.clientRequestId);
    if (!previous) return null;
    if (previous.inspectionId !== input.inspectionId || previous.sourceHash !== input.expectedSourceHash ||
        previous.expectedWorkerGeneration !== (input.expectedWorkerGeneration ?? null) ||
        previous.regionSelection !== (input.regionSelection ?? null) ||
        previous.targetEnvHash !== targetEnvHash || previous.optionsHash !== optionsHash) {
      throw new InspectionError(409, "REQUEST_CONFLICT", "The request ID belongs to another capture.");
    }
    const retained = this.jobs.get(previous.id);
    if (!retained) throw new InspectionError(410, "RUN_EXPIRED", "This capture result has expired; start a new capture.");
    return retained.job;
  }

  private makeRoom(): void {
    // Each active export owns its recording until the stream finishes
    if (this.jobs.size >= maxJobs) {
      const oldest = [...this.jobs.keys()].find((id) => !this.rawDownloadPins.has(id));
      if (oldest === undefined) throw new InspectionError(429, "RAW_ARCHIVE_BUSY", "Wait for an archive export to finish before starting another capture.");
      this.worker.discardRaw?.(oldest);
      this.jobs.delete(oldest);
    }
  }

  private checkReady(workerGeneration: string | null): void {
    if (this.stopping || this.active) throw new InspectionError(409, "CAPTURE_BUSY", "Another capture is still running or stopping.");
    if (this.repairBusy()) throw new InspectionError(409, "WORKER_BUSY", "Worker setup is still running or stopping.");
    if (!this.worker.available || (this.worker.generation ?? null) !== workerGeneration) {
      throw new InspectionError(409, "WORKER_CHANGED", "The worker changed. Check its status and try again.");
    }
  }

  private async prepare(input: RunRequest): Promise<{ plan: CapturePlan; workerGeneration: string | null; capturePlanId: string }> {
    if (this.requests.size >= maxRequests) throw new InspectionError(503, "SESSION_LIMIT", "This session has reached its capture limit. Restart the application.");
    const inspection = this.inspections.get(input.inspectionId);
    if (inspection.sourceHash !== input.expectedSourceHash) throw new InspectionError(409, "SOURCE_CHANGED", "Inspect the current source before capturing.");
    if (this.stopping || this.active) throw new InspectionError(409, "CAPTURE_BUSY", "Another capture is still running or stopping.");
    if (this.repairBusy()) throw new InspectionError(409, "WORKER_BUSY", "Worker setup is still running or stopping.");
    if (!this.worker.available) throw new InspectionError(503, "NATIVE_UNAVAILABLE", this.worker.reason ?? "The isolated capture worker is unavailable.");
    const workerGeneration = this.worker.generation ?? null;
    if (input.expectedWorkerGeneration && input.expectedWorkerGeneration !== workerGeneration) throw new InspectionError(409, "WORKER_CHANGED", "The worker changed. Check its status and try again.");
    const runId = randomUUID();
    try {
      const result = await this.planner.plan({ source: inspection.submittedText, inspectionId: inspection.id, runId,
        targetEnv: input.targetEnv, captureOptions: input.captureOptions,
        ...(input.regionSelection ? { selection: input.regionSelection } : {}) });
      if (!result.ok) {
        if (result.code === "REGION_SELECTION_REQUIRED" && "regions" in result) {
          throw new InspectionError(422, result.code, result.message, result.regions, result.allowNone);
        }
        throw new InspectionError(422, result.code, result.message);
      }
      if (result.plan.sourceHash !== inspection.sourceHash || result.plan.canonicalText !== inspection.canonicalText) {
        throw new InspectionError(409, "SOURCE_CHANGED", "Inspect the current source before capturing.");
      }
      if (result.plan.runId !== runId || result.plan.inspectionId !== inspection.id || result.plan.submittedText !== inspection.submittedText ||
          targetEnvKey(result.plan.targetEnv) !== targetEnvKey(input.targetEnv) ||
          captureOptionsKey(result.plan.captureOptions) !== captureOptionsKey(input.captureOptions)) {
        throw new InspectionError(409, "INVALID_PLAN", "The source plan does not match this inspection.");
      }
      this.checkReady(workerGeneration);
      return { plan: result.plan, workerGeneration, capturePlanId: randomUUID() };
    }
    catch (error) {
      if (error instanceof ParserProcessError) throw new InspectionError(503, error.code, "Source planning failed or timed out. Try again.");
      throw error;
    }
  }

  async start(input: RunRequest): Promise<CaptureJob> {
    const targetEnvHash = createHash("sha256").update(targetEnvKey(input.targetEnv)).digest("hex");
    const optionsHash = createHash("sha256").update(captureOptionsKey(input.captureOptions)).digest("hex");
    const previous = this.prior(input, targetEnvHash, optionsHash);
    if (previous) return previous;
    if (this.planning) {
      const pending = this.planning.input;
      if (pending.clientRequestId === input.clientRequestId && pending.inspectionId === input.inspectionId &&
          pending.expectedSourceHash === input.expectedSourceHash && pending.expectedWorkerGeneration === input.expectedWorkerGeneration &&
          pending.regionSelection === input.regionSelection &&
          targetEnvKey(pending.targetEnv) === targetEnvKey(input.targetEnv) &&
          captureOptionsKey(pending.captureOptions) === captureOptionsKey(input.captureOptions)) return this.planning.promise;
      throw new InspectionError(409, pending.clientRequestId === input.clientRequestId ? "REQUEST_CONFLICT" : "CAPTURE_BUSY",
        "Another capture is being prepared.");
    }
    const promise = this.prepare(input).then(({ plan, workerGeneration, capturePlanId }) => {
      // Shutdown and worker changes can run between preparation and this continuation
      this.checkReady(workerGeneration);
      this.makeRoom();
      const job: CaptureJob = { id: plan.runId, inspectionId: plan.inspectionId, sourceHash: plan.sourceHash, phase: "preparing",
        outcome: null, error: null, recordingAvailable: false, workerGeneration, capturePlanId };
      const entry: Entry = { job, abort: new AbortController(), recording: null, finished: Promise.resolve(), workerGeneration, capturePlanId };
      this.jobs.set(job.id, entry);
      this.requests.set(input.clientRequestId, { id: job.id, inspectionId: job.inspectionId, sourceHash: job.sourceHash,
        expectedWorkerGeneration: input.expectedWorkerGeneration ?? null, regionSelection: input.regionSelection ?? null,
        targetEnvHash, optionsHash });
      this.active = entry;
      entry.finished = this.execute(entry, plan);
      return job;
    }).finally(() => { this.planning = null; });
    this.planning = { input, promise };
    return promise;
  }

  get(id: string): CaptureJob { return this.entry(id).job; }

  recording(id: string): string {
    const entry = this.entry(id);
    if (entry.recording === null) throw new InspectionError(404, "RECORDING_NOT_READY", "No validated recording is available.");
    return entry.recording;
  }

  async rawBytes(id: string, offset: number, limit: number) {
    const entry = this.entry(id);
    if (entry.recording === null) throw new InspectionError(404, "RECORDING_NOT_READY", "No validated recording is available.");
    if (this.worker.rawBytesPage) {
      try {
        const page = await this.worker.rawBytesPage(id, offset, limit);
        if (page) return page;
      } catch (error) {
        if (error instanceof RangeError) throw new InspectionError(400, "INVALID_WINDOW", "The requested archive window is invalid.");
        if (error instanceof RawArchiveBusy) throw new InspectionError(429, "RAW_ARCHIVE_BUSY", "The archive is serving other pages. Try again shortly.");
        throw error;
      }
      throw new InspectionError(404, "RAW_ARCHIVE_NOT_FOUND", "No raw archive is available for this capture.");
    }
    const page = await this.raw(id, offset, limit);
    const bytes = Buffer.from(page.data, "base64");
    if (bytes.length !== page.nextOffset - page.offset || bytes.toString("base64") !== page.data) {
      throw new Error("Invalid archive page");
    }
    return { size: page.size, truncated: page.truncated, sha256: page.sha256, offset: page.offset, nextOffset: page.nextOffset, data: bytes };
  }

  async raw(id: string, offset: number, limit: number) {
    const entry = this.entry(id);
    if (entry.recording === null) throw new InspectionError(404, "RECORDING_NOT_READY", "No validated recording is available.");
    try {
      const page = await this.worker.rawPage?.(id, offset, limit);
      if (page) return page;
    } catch (error) {
      if (error instanceof RangeError) throw new InspectionError(400, "INVALID_WINDOW", "The requested archive window is invalid.");
      if (error instanceof RawArchiveBusy) throw new InspectionError(429, "RAW_ARCHIVE_BUSY", "The archive is serving other pages. Try again shortly.");
      throw error;
    }
    throw new InspectionError(404, "RAW_ARCHIVE_NOT_FOUND", "No raw archive is available for this capture.");
  }

  beginRawDownload(id: string): () => void {
    if (this.entry(id).recording === null) throw new InspectionError(404, "RECORDING_NOT_READY", "No validated recording is available.");
    if (this.rawDownloads >= 4) throw new InspectionError(429, "RAW_ARCHIVE_BUSY", "The server is already exporting raw evidence.");
    this.rawDownloads++;
    this.rawDownloadPins.set(id, (this.rawDownloadPins.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.rawDownloads--;
      const pins = this.rawDownloadPins.get(id)!;
      if (pins === 1) this.rawDownloadPins.delete(id);
      else this.rawDownloadPins.set(id, pins - 1);
    };
  }

  cancel(id: string): CaptureJob {
    const entry = this.entry(id);
    if (this.active === entry) this.abort(entry);
    return entry.job;
  }

  private abort(entry: Entry): void {
    if (entry.abort.signal.aborted || entry.job.outcome !== null || entry.job.error !== null) return;
    entry.job = { ...entry.job, phase: "stopping" };
    entry.abort.abort();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const planning = this.planning;
    await this.planner.stop();
    if (planning) await planning.promise.catch(() => {});
    const entry = this.active;
    if (entry) {
      this.abort(entry);
      await entry.finished;
    }
    this.worker.disposeRaw?.();
  }
}

export function createCaptureService(inspections: ReturnType<typeof createInspectionService>, worker: CaptureWorker, repairBusy: () => boolean = () => false) {
  return new CaptureService(inspections, worker, repairBusy);
}
