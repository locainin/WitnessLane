// Classifies capture outcomes from validated evidence
// Gives supervisor cutoffs and detector reports their own outcomes
// Keeps retained failures visible even when replay is incomplete

import type { CaptureJob } from "../core/capture";
import type { Recording } from "../core/recording";
import { reviewRecording, type TimelineReview } from "../core/review/recording";
import type { ValidatedTrace } from "../core/trace";

type Outcome = NonNullable<CaptureJob["outcome"]>;

function cutoff(kind: Outcome["kind"]): boolean {
  return kind === "canceled" || kind === "deadline" || kind === "signaled";
}

export function outcomeWithoutRecording(supervised: Outcome): Outcome {
  return cutoff(supervised.kind) ? supervised : { kind: "incomplete" };
}

// Only reviewed checks can change the outcome; raw channels remain diagnostics
export function timelineOutcome(trace: ValidatedTrace, review: TimelineReview, missingSelectedProperty: boolean): Outcome {
  const { supervisor, instrumentation, runId } = trace.bundle;
  if (supervisor.termination === "timeout") return { kind: "deadline" };
  if (supervisor.termination === "signaled") return { kind: "signaled" };
  if (review.runId !== runId || review.timelineId !== instrumentation.siteMapHash) return { kind: "incomplete" };
  const checks = review.coverage.applicationChecks;
  const failures = review.findings.filter(({ origin }) => origin === "recorded-check").length;
  if ([checks.emittedSites, checks.unsupportedSites].some((count) => !Number.isSafeInteger(count) || count < 0)) {
    return { kind: "incomplete" };
  }
  const counts = [checks.observations, checks.passed, checks.failed, checks.unknown, checks.retainedFailures, checks.unobservedSites];
  if (counts.some((count) => !Number.isSafeInteger(count) || count < 0) ||
      checks.passed + checks.failed + checks.unknown !== checks.observations ||
      checks.failed + checks.retainedFailures !== failures) return { kind: "incomplete" };
  const qualified = review.findings.filter((finding) => !("qualification" in finding) || finding.qualification !== "process-unproved");
  if (qualified.some(({ origin }) => origin !== "recorded-check")) return { kind: "witnessed" };
  if (qualified.some(({ origin }) => origin === "recorded-check")) return { kind: "failed-check" };
  // Any remaining finding is process-unproved and must withhold a passing verdict
  if (review.findings.length > 0) return { kind: "incomplete" };
  if (supervisor.completeness !== "complete" || trace.hasRepresentedEvidenceLoss ||
      checks.coverage === "incomplete" || missingSelectedProperty) return { kind: "incomplete" };
  if (checks.state !== "evaluated" || checks.observations === 0 || checks.unknown > 0 || checks.unsupportedSites > 0) return { kind: "incomplete" };
  if (supervisor.termination !== "exited" || supervisor.code !== "0") return { kind: "incomplete" };
  return { kind: "passed" };
}

// Report observations from the validated recording, keeping supervisor cutoffs distinct
export function recordingOutcome(recording: Recording, supervised: Outcome): Outcome {
  if (cutoff(supervised.kind)) return supervised;
  const review = reviewRecording(recording);
  const trace = recording.timeline;
  const selected = recording.native?.selectedPropertySiteId;
  const missingSelectedProperty = selected !== undefined &&
    !trace.bundle.events.some((event) => event.kind === "check" && event.siteId === selected && event.passed !== null);
  // Detector loss has its own status and does not change assessed checks
  return timelineOutcome(trace, review, missingSelectedProperty);
}
