// Reports what each engine actually evaluated for this immutable recording
// Keeps positive witnesses visible when another part of the analysis is incomplete
// Does not turn an empty report channel into a program-wide correctness verdict

import type { AnalysisAssessment } from "./coverage";
import { describeProcessBoundaryCoverage } from "../coverage/process-boundary";

export type ReviewAnalysis = Readonly<{
  id: string;
  engine: "witnesslane" | "external-detector";
  label: string;
  scope: string;
  reason: string | null;
  status: "findings" | "evaluated" | "incomplete" | "not-assessed" | "unavailable";
  findingCount: number; evaluatedOccurrences: number;
}>;

function checks(assessment: AnalysisAssessment): ReviewAnalysis {
  const observed = assessment.applicationChecks;
  const findingCount = observed.failed + observed.retainedFailures;
  const status = findingCount > 0 ? "findings" : observed.state === "evaluated" ? "evaluated"
    : observed.state === "unsupported" ? "unavailable" : observed.state === "incomplete" ? "incomplete" : "not-assessed";
  const coverageReason = observed.coverage === "incomplete" || observed.unknown > 0
    ? "Some check results are unknown or evidence is incomplete."
    : observed.unsupportedSites > 0 || observed.unobservedSites > 0
      ? "Some check sites were unsupported or were not observed. Only recorded results were evaluated."
      : observed.state === "not-assessed" ? "No application check was recorded. Process success is not a check result."
        : null;
  const reason = [coverageReason, observed.invalidRetainedChannel ? "The retained failed-check channel could not be validated; its raw bytes remain available." : null,
    assessment.processBoundary.status === "incomplete"
    ? `Process coverage is unproved. ${describeProcessBoundaryCoverage(assessment.processBoundary)} Recorded results are diagnostics.` : null]
    .filter(Boolean).join(" ") || null;
  return { id: "application-checks", engine: "witnesslane", label: "Application checks", status,
    findingCount, evaluatedOccurrences: observed.passed + observed.failed + observed.retainedFailures,
    scope: "Recorded predicates and separately retained failed checks", reason };
}

function externalRaces(assessment: AnalysisAssessment): ReviewAnalysis {
  const { channel, reported } = assessment.dataRaces;
  return { id: "external-data-races", engine: "external-detector", label: "ThreadSanitizer reports",
    status: reported > 0 ? "findings" : channel === "disabled" ? "not-assessed" : channel === "unavailable" ? "unavailable"
      : channel === "incomplete" ? "incomplete" : "evaluated",
    findingCount: reported, evaluatedOccurrences: reported, scope: "Retained detector channel",
    reason: [channel === "disabled" ? "The external detector was disabled for this recording."
      : channel === "unavailable" ? "No detector channel is available. WitnessLane's other analyses still run."
      : channel === "incomplete" ? "The detector channel or its access coverage is incomplete. Retained reports remain available."
        : "Report count does not establish complete coverage or protocol correctness.",
      assessment.processBoundary.status === "incomplete"
        ? `Process coverage is unproved. ${describeProcessBoundaryCoverage(assessment.processBoundary)} Retained reports are diagnostics.` : null]
      .filter(Boolean).join(" ") };
}

export function reviewAssessments(assessment: AnalysisAssessment): readonly ReviewAnalysis[] {
  return Object.freeze([checks(assessment), externalRaces(assessment)].map((item) => Object.freeze(item)));
}
