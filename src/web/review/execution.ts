// Executes automatic review on one worker-owned recording snapshot
// Freezes cloned inputs before any evidence cache is populated
// Returns one bounded result or a controlled analysis error

import { reviewTimeline } from "../../core/review/recording";
import { readRecordingValue } from "../../core/recording";
import type { ValidatedNativeTrace } from "../../core/recording/native";
import { freezeSnapshot } from "../../core/trace/snapshot";
import type { ReviewReply, ReviewWork } from "./protocol";

export function executeReview(work: ReviewWork): ReviewReply {
  try {
    freezeSnapshot(work);
    const { trace, evidence, checks } = work;
    return { kind: "ready", result: reviewTimeline(trace, evidence, checks) };
  } catch {
    return { kind: "error", message: "Recording analysis could not complete." };
  }
}

function isReviewWork(value: unknown): value is ReviewWork {
  return value !== null && typeof value === "object" && "trace" in value &&
    value.trace !== null && typeof value.trace === "object" && "bundle" in value.trace;
}

// Worker cloning loses the importer's private journal-digest binding
export async function executeWorkerReview(work: ReviewWork): Promise<ReviewReply> {
  if (!isReviewWork(work)) {
    return { kind: "error", message: "Recording analysis received invalid input." };
  }
  try {
    const { trace, evidence } = work;
    const native = trace as Partial<ValidatedNativeTrace>;
    if (!evidence || (!evidence.waitSnapshot && !evidence.waitSample) || native.envelope !== evidence ||
        evidence.timeline !== trace.bundle) return executeReview(work);
    const recording = await readRecordingValue(evidence, native.provenance ?? "imported");
    if (!recording.timeline || !recording.native) throw new Error("Expected native recording");
    return executeReview({ trace: recording.timeline, evidence: recording.native.envelope,
      checks: recording.native.additionalFailedChecks });
  } catch {
    return { kind: "error", message: "Recording analysis could not validate the retained wait snapshot." };
  }
}
