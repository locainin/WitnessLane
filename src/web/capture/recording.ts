// Validates a recording returned by a supervised capture
// Checks the run, source snapshots and target inputs
// Returns the same validated model used by replay

import type { CaptureJob } from "../../core/capture";
import type { Inspection } from "../../core/source/protocol";
import { readRecording, recordingEvidence, type Recording } from "../../core/recording";
import { targetEnvKey, type TargetEnv } from "../../core/capture/target-env";
import { captureOptionsKey, type CaptureOptions } from "../../core/capture/options";

// A locally supervised label requires the owned run and matching source snapshots
export async function validateCaptureRecording(
  text: string,
  job: Pick<CaptureJob, "id">,
  inspection: Pick<Inspection, "submittedText" | "canonicalText" | "sourceHash">,
  targetEnv?: TargetEnv,
  captureOptions?: CaptureOptions,
): Promise<Recording> {
  const recording = await readRecording(text, "supervised");
  const bundle = recordingEvidence(recording).bundle;
  const original = bundle.sources.find((source) => source.id === "original");
  const submitted = bundle.sources.find((source) => source.id === "submitted");
  if (bundle.origin !== "native-recording" || bundle.runId !== job.id || original?.sha256 !== inspection.sourceHash ||
      original.text !== inspection.canonicalText ||
      (inspection.submittedText !== inspection.canonicalText && submitted?.text !== inspection.submittedText) ||
      targetEnvKey(recording.native?.envelope.targetEnv) !== targetEnvKey(targetEnv) ||
      captureOptionsKey(recording.native?.envelope.captureOptions) !== captureOptionsKey(captureOptions)) {
    throw new Error("Capture recording does not match the submitted source, target inputs, and job.");
  }
  return recording;
}
