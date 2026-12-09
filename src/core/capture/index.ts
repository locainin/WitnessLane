// Defines capture requests, plans, jobs and worker results
// Validates the source revision and job lifecycle fields
// Builds immutable plans from inspected source units

import { z } from "zod";
import type { Inspection, SourceRegion } from "../source/protocol";
import { sourceUnits } from "./units";
import { TargetEnvSchema, type TargetEnv } from "./target-env";
import type { RawArchiveBytesPage, RawArchivePage } from "../recording/raw-stream";
import { CaptureOptionsSchema, type CaptureOptions } from "./options";
export { CapturePlanError } from "./units";

export const maxCaptureRequestBytes = 2 * 1024 * 1024;

const id = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const RunRequestSchema = z.strictObject({ inspectionId: id, expectedSourceHash: hash, clientRequestId: id,
  expectedWorkerGeneration: hash.optional(), regionSelection: z.string().min(1).max(128).optional(),
  targetEnv: TargetEnvSchema.optional(), captureOptions: CaptureOptionsSchema.optional() });
export type RunRequest = z.infer<typeof RunRequestSchema>;
const CapturePhaseSchema = z.enum(["preparing", "compiling", "recording", "stopping", "validating", "ready", "failed", "canceled"]);
export type CapturePhase = z.infer<typeof CapturePhaseSchema>;
const finishedOutcome = z.strictObject({ kind: z.enum(["passed", "failed-check", "signaled", "deadline", "incomplete", "witnessed"]) });
const canceledOutcome = z.strictObject({ kind: z.literal("canceled") });
const outcome = z.union([finishedOutcome, canceledOutcome]);
const failure = z.strictObject({ code: z.string().min(1).max(64), message: z.string().min(1).max(512) });
export const CaptureWorkerResultSchema = z.strictObject({ recording: z.string().max(8 * 1024 * 1024).nullable(), outcome, error: failure.nullable(),
  workerGeneration: hash.nullable().optional(), capturePlanId: id.optional() });
export type CaptureWorkerResult = z.infer<typeof CaptureWorkerResultSchema>;
const jobIdentity = {
  id, inspectionId: id, sourceHash: hash,
  workerGeneration: hash.nullable().optional(), capturePlanId: id.optional(),
};
export const CaptureJobSchema = z.discriminatedUnion("phase", [
  z.strictObject({ ...jobIdentity, phase: CapturePhaseSchema.exclude(["ready", "failed", "canceled"]),
    outcome: z.null(), error: z.null(), recordingAvailable: z.literal(false) }),
  z.strictObject({ ...jobIdentity, phase: z.literal("ready"),
    outcome: finishedOutcome, error: z.null(), recordingAvailable: z.literal(true) }),
  z.strictObject({ ...jobIdentity, phase: z.literal("failed"),
    outcome: finishedOutcome.nullable(), error: failure, recordingAvailable: z.boolean() }),
  z.strictObject({ ...jobIdentity, phase: z.literal("canceled"),
    outcome: canceledOutcome, error: failure.nullable(), recordingAvailable: z.boolean() }),
]);
export type CaptureJob = Readonly<z.infer<typeof CaptureJobSchema>>;

const planFields = {
  runId: id, inspectionId: id, sourceHash: hash,
  submittedText: z.string().max(65536), canonicalText: z.string().max(65536),
  host: z.enum(["c", "rust"]), units: z.strictObject({ c: z.string().max(65536), rust: z.string().max(65536) }),
};
const unitRange = z.strictObject({ start: z.number().int().min(0).max(65536), end: z.number().int().min(0).max(65536) });
export const CapturePlanSchema = z.strictObject({ ...planFields, adapter: z.literal("source"),
  targetEnv: TargetEnvSchema.optional(), captureOptions: CaptureOptionsSchema.optional(),
  unitRanges: z.strictObject({ c: unitRange.nullable(), rust: unitRange.nullable() }) });
export type CapturePlan = Readonly<z.infer<typeof CapturePlanSchema>>;
export type SourceCapturePlan = CapturePlan;

export interface CaptureWorker {
  readonly available: boolean;
  readonly reason: string | null;
  readonly generation?: string | null;
  capture(plan: CapturePlan, context: { signal: AbortSignal; onPhase: (phase: CapturePhase) => void;
    workerGeneration?: string | null; capturePlanId?: string; releaseEvidence?: { budgetBytes: number } }): Promise<CaptureWorkerResult>;
  rawPage?(runId: string, offset: number, limit: number): Promise<RawArchivePage> | null;
  rawBytesPage?(runId: string, offset: number, limit: number): Promise<RawArchiveBytesPage> | null;
  discardRaw?(runId: string): void;
  disposeRaw?(): void;
  buildEvidence?(runId: string): { runId: string; bytes: number; entries: number; truncated: boolean; manifest: string | null;
    sha256: string; directory: string | null } | null;
  discardBuildEvidence?(runId: string): void;
  disposeBuildEvidence?(): void;
}

// Build only units identified from this immutable inspection
export function createCapturePlan(inspection: Inspection, runId: string, selection?: string, extra: SourceRegion[] = [],
  targetEnv: TargetEnv = [], captureOptions?: CaptureOptions): SourceCapturePlan {
  const source = sourceUnits(inspection, selection, extra);
  return Object.freeze({
    runId, inspectionId: inspection.id, sourceHash: inspection.sourceHash, submittedText: inspection.submittedText,
    canonicalText: inspection.canonicalText, ...source, adapter: "source", targetEnv,
    ...(captureOptions === undefined ? {} : { captureOptions }),
  });
}
