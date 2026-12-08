// Runs the same automatic evidence review for captured and imported traces
// Preserves the authority and witness of every retained finding
// Supplies a whole-recording result that is independent of the replay cursor

import { assessAnalyses } from "./coverage";
import type { RetainedFailedCheck } from "../evidence/failed-checks";
import type { Recording } from "../recording";
import type { NativeRecordingBundle } from "../recording/native";
import type { ValidatedTrace } from "../trace";
import { freezeSnapshot } from "../trace/snapshot";
import { reviewAssessments } from "./assessments";
import { recordedSystemChecks } from "./checks";
import { collectRecordedFindings, type RecordedFinding, type RecordingReview, type TimelineReview } from "./findings";
import { moduleCoverage } from "../coverage/module";

export type { ReviewAnalysis } from "./assessments";
export { findingCounts, recordedFindings, reviewSummary,
  type RecordedFinding, type RecordingReview, type TimelineReview } from "./findings";

export function reviewTimeline(trace: ValidatedTrace, supplemental?: NativeRecordingBundle,
  retained: readonly RetainedFailedCheck[] = []): TimelineReview {
  const { runId, instrumentation, process } = trace.bundle;
  const origin = supplemental?.timeline;
  const matches = !origin || (origin.runId === runId && origin.process.nativeId === process.nativeId &&
    origin.instrumentation.siteMapHash === instrumentation.siteMapHash);
  const coverage = assessAnalyses(trace, supplemental, retained);
  const bound = matches && !coverage.processBoundary.reasons.includes("mismatched-recording");
  const evidence = bound ? supplemental : undefined;
  const retainedChecks = bound && evidence ? retained : [];
  const processGap = coverage.processBoundary.status === "incomplete";
  const evidenceIncomplete = !matches || trace.hasRepresentedEvidenceLoss || trace.bundle.supervisor.completeness !== "complete" ||
    processGap;
  const moduleGap = moduleCoverage(trace, evidence);
  const { checks, diagnostics } = recordedSystemChecks(trace, supplemental, evidenceIncomplete, moduleGap);
  const native = [...checks.flatMap((check) => check.findings), ...diagnostics];
  const findings: RecordedFinding[] = [...collectRecordedFindings(trace, evidence, retainedChecks, coverage.processBoundary)];
  for (const item of native) {
    if (item.reportId === undefined) { findings.push(item); continue; }
    const index = evidence?.reports.findIndex(({ id }) => id === item.reportId) ?? -1;
    if (index >= 0) findings.push({ kind: "detector", origin: "detector-report", engine: "witnesslane",
      family: "active-wait-cycle", reportId: item.reportId, index,
      ...(item.cycleIndex !== undefined ? { cycleIndex: item.cycleIndex } : {}),
      ...(item.qualification ? { qualification: item.qualification } : {}) });
  }
  const result: TimelineReview = { kind: "timeline", runId, timelineId: instrumentation.siteMapHash, checks, findings,
    coverage, analyses: reviewAssessments(coverage), evidenceIncomplete,
    verifiedModuleLoad: !processGap && moduleGap?.verifiedSuccessfulLoad === true };
  freezeSnapshot(result);
  return result;
}

export function reviewRecording(recording: Recording): RecordingReview {
  return reviewTimeline(recording.timeline, recording.native?.envelope, recording.native?.additionalFailedChecks);
}
