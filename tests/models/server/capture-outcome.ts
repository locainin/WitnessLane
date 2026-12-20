// Capture outcome classification must preserve cutoffs, prioritize qualified findings, and never report passed with unproved findings
import { z } from "zod";
import { checkOutcome, finding, systemChecks } from "../../../src/core/review/check-registry";
import type { RecordedFinding, TimelineReview } from "../../../src/core/review/recording";
import type { ValidatedTrace } from "../../../src/core/trace";
import { timelineOutcome } from "../../../src/server/capture-outcome";

export const captureOutcome = z.strictObject({
  termination: z.enum(["exited_0", "exited_1", "timeout", "signaled"]),
  completeness: z.enum(["complete", "incomplete"]),
  evidenceLoss: z.boolean(),
  missingProperty: z.boolean(),
  checkResult: z.enum(["passed", "failed_qualified", "failed_unproved", "unknown", "none"]),
  detectorFinding: z.enum(["none", "qualified", "unproved"]),
});

export function checkCaptureOutcome({
  termination, completeness, evidenceLoss, missingProperty, checkResult, detectorFinding,
}: z.infer<typeof captureOutcome>) {
  const supervisor = termination === "timeout"
    ? { termination: "timeout" as const, code: null, completeness }
    : termination === "signaled"
      ? { termination: "signaled" as const, code: null, completeness }
      : { termination: "exited" as const, code: termination === "exited_0" ? "0" : "1", completeness };

  const trace = {
    bundle: {
      runId: "run-1",
      instrumentation: { siteMapHash: "map-1" },
      supervisor,
    },
    hasRepresentedEvidenceLoss: evidenceLoss,
  } as unknown as ValidatedTrace;

  const findings: RecordedFinding[] = [];
  if (detectorFinding !== "none") {
    const base = finding("heap-use-after-free", "uaf", "Use after free", []);
    findings.push(detectorFinding === "unproved" ? { ...base, qualification: "process-unproved" } : base);
  }
  if (checkResult === "failed_qualified" || checkResult === "failed_unproved") {
    findings.push({
      kind: "check",
      origin: "recorded-check",
      engine: "witnesslane",
      eventId: "ev-check",
      ...(checkResult === "failed_unproved" ? { qualification: "process-unproved" as const } : {}),
    });
  }

  const failed = checkResult === "failed_qualified" || checkResult === "failed_unproved" ? 1 : 0;
  const passed = checkResult === "passed" ? 1 : 0;
  const unknown = checkResult === "unknown" ? 1 : 0;
  const observations = passed + failed + unknown;

  const review: TimelineReview = {
    kind: "timeline",
    runId: "run-1",
    timelineId: "map-1",
    findings,
    checks: systemChecks(
      detectorFinding === "qualified"
        ? { "heap-use-after-free": checkOutcome([finding("heap-use-after-free", "uaf", "Use after free", [])], 1, null) }
        : {},
    ),
    coverage: {
      applicationChecks: {
        authority: "assessed",
        observations,
        passed,
        failed,
        unknown,
        retainedFailures: 0,
        unobservedSites: 0,
        emittedSites: observations > 0 ? 1 : 0,
        unsupportedSites: 0,
        coverage: "no-reported-loss",
        state: observations > 0 ? "evaluated" : "not-assessed",
      },
      dataRaces: { authority: "assessed", channel: "unavailable", detector: null, reported: 0 },
      processBoundary: { qualified: true, reasons: [] },
      observations: { memoryStatus: "enabled", emittedSites: 1, skippedSites: 0, skippedRmwCasSites: 0, synchronizationEvents: 0 },
    },
    analyses: [],
    evidenceIncomplete: completeness !== "complete" || evidenceLoss,
    verifiedModuleLoad: false,
  } as unknown as TimelineReview;

  const actual = timelineOutcome(trace, review, missingProperty).kind;

  // Independent classification oracle
  let expected: string;
  if (termination === "timeout") expected = "deadline";
  else if (termination === "signaled") expected = "signaled";
  else if (detectorFinding === "qualified") expected = "witnessed";
  else if (checkResult === "failed_qualified") expected = "failed-check";
  else if (
    detectorFinding === "unproved" ||
    checkResult !== "passed" ||
    completeness !== "complete" ||
    evidenceLoss ||
    missingProperty ||
    termination !== "exited_0"
  ) {
    expected = "incomplete";
  } else {
    expected = "passed";
  }

  return actual === expected;
}
