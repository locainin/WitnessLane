// Translates guest worker results into capture outcomes
// Keeps cancellation, deadline and worker failure distinct
// Preserves any complete recording returned during shutdown

import type { CaptureWorkerResult } from "../../../core/capture";
import type { runKvm, WorkerFailureReason } from "./process";

const workerFailure: Record<WorkerFailureReason, string> = {
  spawn: "The isolated capture worker could not start (spawn).",
  lease: "The isolated capture worker could not confirm its capacity lease (lease).",
  exit: "The isolated capture worker exited unexpectedly (exit).",
  protocol: "The isolated capture worker returned an invalid response (protocol).",
  incomplete: "The isolated capture worker returned an incomplete response (incomplete).",
  "missing-result": "The isolated capture worker exited without a result.",
  "invalid-final-frame": "The isolated capture worker returned an invalid final frame.",
};

export function failure(code: string, message: string): CaptureWorkerResult {
  return { recording: null, outcome: { kind: "incomplete" }, error: { code, message } };
}

export function canceled(): CaptureWorkerResult {
  return { recording: null, outcome: { kind: "canceled" }, error: null };
}

export function captureOutcome(outcome: Awaited<ReturnType<typeof runKvm>>): CaptureWorkerResult {
  if (outcome.kind === "finished") return outcome.result;
  // A complete recording may have arrived while shutdown was starting
  if (outcome.kind === "canceled") return { ...canceled(), recording: outcome.result?.recording ?? null };
  if (outcome.kind === "deadline") return { recording: null, outcome: { kind: "deadline" }, error: { code: "WORKER_DEADLINE", message: "The capture worker exceeded its deadline." } };
  if (outcome.kind === "busy") return failure("WORKER_BUSY", "Another capture is running. Wait for it to finish and try again.");
  return failure("WORKER_FAILED", workerFailure[outcome.reason]);
}
