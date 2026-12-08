// Formats capture progress and terminal outcomes
// Distinguishes completed checks from worker failures
// Provides concise status text for the workspace

import type { CaptureJob } from "../../core/capture";

const outcomeMessages: Record<Extract<CaptureJob, { phase: "ready" }>["outcome"]["kind"], string> = {
  witnessed: "Recording ready. Diagnostic evidence is available; inspect its provenance and coverage.",
  "failed-check": "Recording ready. A program check failed.",
  passed: "Recording ready. Recorded application checks passed.",
  signaled: "Recording ready. The target was signaled.",
  deadline: "Recording ready. The supervisor reached its deadline.",
  incomplete: "Recording ready with incomplete evidence.",
};

// Job outcome and evidence completeness are separate observations
export function captureMessage(job: CaptureJob): string {
  if (job.phase === "failed") {
    // Keep the source filename without showing the disposable guest directory
    const message = job.error.code === "BUILD_FAILED"
      ? job.error.message.replace(/\/tmp\/witness-work-[A-Za-z0-9_-]+\//g, "") : job.error.message;
    return `Capture failed: ${message}`;
  }
  if (job.phase === "canceled") return "Capture canceled.";
  return job.outcome === null ? "Capture complete." : outcomeMessages[job.outcome.kind];
}
