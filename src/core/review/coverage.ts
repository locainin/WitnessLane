// Assesses which evidence supports each available analysis
// Positive observations survive incomplete coverage
// Separates explicit checks and external reports from the built-in rules

import type { RetainedFailedCheck } from "../evidence/failed-checks";
import type { ValidatedTrace } from "../trace";
import type { NativeRecordingBundle, ValidatedNativeTrace } from "../recording/native";
import { assessDetector, type DetectorObservation } from "../coverage/detector";
import { assessProcessBoundaryCoverage, type ProcessBoundaryAssessment } from "../coverage/process-boundary";

export type CheckAssessment = Readonly<{
  emittedSites: number;
  unsupportedSites: number;
  invalidRetainedChannel?: true;
  authority: "assessed";
  observations: number; passed: number; failed: number; unknown: number; retainedFailures: number; unobservedSites: number;
  coverage: "no-reported-loss" | "incomplete";
  state: "evaluated" | "not-observed" | "not-assessed" | "unsupported" | "incomplete";
}>;

type RaceAssessment = Readonly<{
  authority: "assessed";
  channel: "retained" | "incomplete" | "unavailable" | "disabled";
  detector: DetectorObservation | null;
  reported: number;
}>;

export interface AnalysisAssessment {
  readonly processBoundary: ProcessBoundaryAssessment;
  readonly dataRaces: RaceAssessment;
  readonly applicationChecks: CheckAssessment;
  readonly observations: Readonly<{ memoryStatus: "enabled" | "unsupported" | "disabled" | "incomplete" | "unknown";
    emittedSites: number | null; skippedSites: number | null; skippedRmwCasSites: number | null;
    synchronizationEvents: number | null }>;
}

function applicationChecks(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  retained: readonly RetainedFailedCheck[], processIncomplete: boolean): CheckAssessment {
  const emitted = trace.bundle.siteMap.filter((site) => site.checkKind);
  const unsupportedSites = trace.bundle.siteMap.filter((site) => site.checkUnsupported).length;
  const events = trace.bundle.events.filter((event) => event.kind === "check");
  const observedSites = new Set(events.map((event) => event.siteId));
  for (const check of retained) observedSites.add(check.site);
  const passed = events.filter((event) => event.passed === true).length;
  const failed = events.filter((event) => event.passed === false).length;
  const unknown = events.length - passed - failed;
  const invalidRetainedChannel = !!(trace as Partial<ValidatedNativeTrace>).invalidRetainedChecks && !!evidence;
  const loss = processIncomplete || invalidRetainedChannel || trace.hasRepresentedEvidenceLoss || trace.bundle.supervisor.completeness !== "complete"
    || evidence?.rawChannels?.failedChecks?.truncated === true;
  // State summarizes evaluation availability, not a program-wide verdict.
  const state = loss || unknown > 0 ? "incomplete" : events.length || retained.length ? "evaluated"
    : emitted.length ? "not-observed" : unsupportedSites ? "unsupported" : "not-assessed";
  return Object.freeze({ authority: "assessed", emittedSites: emitted.length, unsupportedSites, observations: events.length,
    passed, failed, unknown, retainedFailures: retained.length,
    unobservedSites: emitted.filter((site) => !observedSites.has(site.id)).length,
    coverage: loss ? "incomplete" : "no-reported-loss", state,
    ...(invalidRetainedChannel ? { invalidRetainedChannel: true as const } : {}) });
}

export function assessAnalyses(trace: ValidatedTrace, evidence?: NativeRecordingBundle,
  retained: readonly RetainedFailedCheck[] = []): AnalysisAssessment {
  const processBoundary = assessProcessBoundaryCoverage(evidence, trace);
  const untrusted = processBoundary.status === "incomplete";
  // Supplemental counts require the exact envelope used to validate this trace
  if (!evidence || processBoundary.reasons.includes("mismatched-recording")) {
    evidence = undefined;
    retained = [];
  }
  const reported = evidence?.reports.filter((report) => report.kind === "data-race").length ?? 0;
  const detector = evidence ? assessDetector(evidence, trace) : null;
  const channel = detector?.status === "disabled" ? "disabled" : detector && (detector.status === "incomplete" || detector.status === "runtime-failure") ? "incomplete"
    : evidence?.rawChannels?.tsan || reported > 0 ? "retained" : "unavailable";
  const memory = trace.bundle.coverage.memory;
  const inventory = evidence?.compilerInventory;
  const memoryStatus = memory?.status === "enabled" && (trace.hasRepresentedEvidenceLoss ||
    untrusted) ? "incomplete"
    : memory?.status ?? "unknown";
  return Object.freeze({
    processBoundary,
    dataRaces: Object.freeze({ authority: "assessed", reported, channel, detector: detector?.observation ?? null }),
    applicationChecks: applicationChecks(trace, evidence, retained, untrusted),
    observations: Object.freeze({ memoryStatus, emittedSites: inventory?.sites.length ?? null,
      skippedSites: inventory?.skipped.length ?? null,
      skippedRmwCasSites: inventory?.skipped.filter((site) =>
        site.operation === "atomic-rmw" || site.operation === "compare-exchange").length ?? null,
      synchronizationEvents: untrusted ? null : trace.bundle.events.filter((event) =>
        event.kind === "barrierarrive" || event.kind === "barrierleave" || event.kind === "joincomplete").length }),
  });
}
