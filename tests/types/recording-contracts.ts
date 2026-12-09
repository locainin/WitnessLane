// Checks recording boundaries at compile time
// Keeps detector access and replay event types distinct
// Rejects capture states with missing or unrelated data

import type { DetectorAccess } from "../../src/core/recording/native";
import type { CaptureJob } from "../../src/core/capture/index";
import type { ReportAccessCorrelation } from "../../src/core/replay/evidence-query";
import type { TraceBundle, TraceEvent, ValidatedTrace } from "../../src/core/trace";
import { replay } from "../../src/core/replay/index";
import { accessLockContexts, type AccessLock } from "../../src/core/evidence/native-access-context";

export function checkRecordingBoundaries(bundle: TraceBundle, event: TraceEvent, reported: DetectorAccess,
  validated: ValidatedTrace, correlation: ReportAccessCorrelation): void {
  replay(validated, 0);
  const unvalidated = { bundle, orderedEvents: [event], hasRepresentedEvidenceLoss: false };
  // @ts-expect-error Replay requires validation even if the public fields match
  replay(unvalidated, 0);

  // @ts-expect-error A detector access has no native event identity
  const native: TraceEvent = reported;
  void native;

  if (correlation.kind === "candidates") {
    // @ts-expect-error A candidate collection supplies no uniquely identified native event
    void correlation.event;
  }

  const context = accessLockContexts(validated, undefined)?.get(event.id);
  // @ts-expect-error An unavailable lock context cannot be treated as a known held-lock list
  const held: readonly AccessLock[] = context;
  void held;
}

export function checkCapturePhases(ready: Extract<CaptureJob, { phase: "ready" }>): void {
  // @ts-expect-error A running capture cannot expose a validated artifact or outcome
  const ongoing: CaptureJob = { ...ready, phase: "validating" };
  // @ts-expect-error Failed capture state requires a diagnostic
  const failed: CaptureJob = { ...ready, phase: "failed" };
  // @ts-expect-error Canceling a capture publishes a distinct outcome
  const canceled: CaptureJob = { ...ready, phase: "canceled" };
  void ongoing;
  void failed;
  void canceled;
}
