// Defines lightweight recording review types, finding collectors, and lock-recording review
// Kept separate from full native check engines so the browser main thread avoids bundling worker-only analyzers

import type { AnalysisAssessment } from "./coverage";
import type { RetainedFailedCheck } from "../evidence/failed-checks";
import type { NativeRecordingBundle } from "../recording/native";
import type { ValidatedTrace } from "../trace";
import { freezeSnapshot } from "../trace/snapshot";
import type { ReviewAnalysis } from "./assessments";
import type { BuiltinCheckResult, NativeFinding } from "./check-registry";
import { assessProcessBoundaryCoverage, type ProcessBoundaryAssessment } from "../coverage/process-boundary";

interface ReportFinding {
  readonly kind: "detector";
  readonly origin: "detector-report";
  readonly reportId: string;
  readonly index: number;
  readonly cycleIndex?: number;
  readonly qualification?: "process-unproved";
}

export type RecordedFinding =
  | NativeFinding
  | { readonly kind: "check"; readonly origin: "recorded-check"; readonly engine: "witnesslane"; readonly eventId: string;
      readonly qualification?: "process-unproved" }
  | { readonly kind: "retained-check"; readonly origin: "recorded-check"; readonly engine: "witnesslane"; readonly index: number;
      readonly qualification?: "process-unproved" }
  | (ReportFinding & { readonly engine: "external-detector"; readonly family: "data-race" })
  | (ReportFinding & { readonly engine: "witnesslane"; readonly family: "active-wait-cycle" });

interface ReviewBase {
  readonly runId: string;
  readonly checks: readonly BuiltinCheckResult[];
  readonly findings: readonly RecordedFinding[];
}

export interface TimelineReview extends ReviewBase {
  readonly kind: "timeline";
  readonly timelineId: string;
  readonly coverage: AnalysisAssessment;
  readonly analyses: readonly ReviewAnalysis[];
  readonly evidenceIncomplete: boolean;
  readonly verifiedModuleLoad: boolean;
}

export type RecordingReview = TimelineReview;

export function collectRecordedFindings(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  retained: readonly RetainedFailedCheck[], processBoundary: ProcessBoundaryAssessment): readonly RecordedFinding[] {
  if (processBoundary.reasons.includes("mismatched-recording") || !evidence) {
    evidence = undefined;
    retained = [];
  }
  const qualification = processBoundary.status === "incomplete" ? { qualification: "process-unproved" as const } : {};
  const findings: RecordedFinding[] = [];
  for (const [index, report] of (evidence?.reports ?? []).entries()) {
    if (report.runId !== trace.bundle.runId) continue;
    const shared = { kind: "detector" as const, origin: "detector-report" as const, reportId: report.id, index };
    if (report.kind === "data-race") findings.push({ ...shared, engine: "external-detector", family: "data-race", ...qualification });
  }
  for (const event of trace.orderedEvents) {
    if (event.kind === "check" && event.passed === false) {
      findings.push({ kind: "check", eventId: event.id, origin: "recorded-check", engine: "witnesslane", ...qualification });
    }
  }
  for (const [index] of retained.entries()) findings.push({ kind: "retained-check", origin: "recorded-check", engine: "witnesslane", index, ...qualification });
  freezeSnapshot(findings);
  return findings;
}

export function recordedFindings(trace: ValidatedTrace, evidence?: NativeRecordingBundle,
  retained: readonly RetainedFailedCheck[] = []): readonly RecordedFinding[] {
  return collectRecordedFindings(trace, evidence, retained, assessProcessBoundaryCoverage(evidence, trace));
}

export function findingCounts(result: RecordingReview) {
  const checkFailures = result.findings.filter(({ origin }) => origin === "recorded-check").length;
  const externalFindings = result.findings.filter(({ engine }) => engine === "external-detector").length;
  return { findings: result.findings.length, checkFailures, externalFindings,
    independentFindings: result.findings.length - externalFindings - checkFailures };
}

export function reviewSummary(result: RecordingReview) {
  const checks = result.checks.map(({ id, label, status, evaluatedOccurrences, findings, reason, occurrenceKind }) =>
    ({ id, label, status, evaluatedOccurrences, findingCount: findings.length, reason, ...(occurrenceKind ? { occurrenceKind } : {}) }));
  const findingQualifications = result.findings.map((item) => ({ origin: item.origin, engine: item.engine,
    qualification: "qualification" in item && item.qualification ? item.qualification : "authoritative" as const }));
  return { ...findingCounts(result), findingQualifications,
    processStatus: result.coverage.processBoundary.status,
    analysisIncomplete: checks.some(({ status, reason }) => status !== "no-counterexample" && reason !== null),
    checks, evidenceIncomplete: result.evidenceIncomplete,
    applicationChecks: result.coverage.applicationChecks,
    verifiedModuleLoad: result.verifiedModuleLoad };
}
