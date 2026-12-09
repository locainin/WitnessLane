// Computes one canonical evidence authority decision per (trace, evidence) pair
// Separates authority tiers from ordering edge construction and centralizes admission policy
// Nothing outside src/core/authority/ should import coverage/process-boundary directly

import { assertNever } from "../assert-never";
import {
  assessLocalWitnessAuthority,
  assessProcessBoundaryCoverage,
  describeProcessBoundaryCoverage,
  onlyScopeStackDrops,
  supervisedLaunchClosed,
  type ProcessBoundaryAssessment,
  type ProcessBoundaryReason,
} from "../coverage/process-boundary";
import type { NativeRecordingBundle, RawCaptureChannels, ValidatedNativeTrace } from "../recording/native";
import type { CheckId } from "../review/check-registry";
import type { ValidatedTrace } from "../trace";

export { describeProcessBoundaryCoverage, onlyScopeStackDrops };
export type { ProcessBoundaryAssessment, ProcessBoundaryReason };

export type AuthorityTier =
  | "withheld"    // observed boundary, mismatched identity, or absent native recording
  | "diagnostic"  // identity-bound, no observed boundary, untrusted producer or missing local proof
  | "local"       // locally proved supervised witness (prelaunchIdentity + build proof), no launch closure
  | "closed";     // supervisedLaunchClosed (full launch receipt + complete channels)

export type FindingKind = CheckId | "recorded-check" | "retained-check" | "detector-report";
export type Admission = "authoritative" | "process-unproved" | "withheld";

export interface CoverageGaps {
  readonly moduleGap?: boolean;
  readonly hasOmission?: boolean;
}

export interface EvidenceAuthority {
  readonly tier: AuthorityTier;
  readonly assessment: ProcessBoundaryAssessment;
  readonly reasons: readonly ProcessBoundaryReason[];
  readonly bound: NativeRecordingBundle | undefined;          // identity-bound AND no observed boundary (for native analysis)
  readonly identityBound: NativeRecordingBundle | undefined;  // identity-bound envelope (for bounded retained/detector diagnostics)
  readonly channels: "complete" | "prefix" | "absent";
  readonly termination: "exited" | "signaled" | "other";
  readonly processComplete: boolean;
  readonly scopeDropsOnly: boolean;
  admits(kind: FindingKind, gaps?: CoverageGaps): Admission;
}

export function attachedEnvelope(trace: ValidatedTrace): NativeRecordingBundle | undefined {
  return "envelope" in trace ? (trace as ValidatedNativeTrace).envelope : undefined;
}

// True when an exited or signaled run has completely untruncated native + event channels and zero memory drops
// Covers signaled crashes and abrupt _exit() calls where atexit/threadend teardown was bypassed
export function hasIntactRawChannels(trace: ValidatedTrace, channels: RawCaptureChannels | undefined): boolean {
  const term = trace.bundle.supervisor.termination;
  return !!channels && (term === "signaled" || term === "exited") &&
    !channels.native.truncated && !channels.events.truncated &&
    (trace.bundle.coverage.memory?.droppedEvents ?? 0) === 0;
}

const authorityCache = new WeakMap<ValidatedTrace, {
  readonly evidence: NativeRecordingBundle | undefined;
  readonly authority: EvidenceAuthority;
}>();

function computeAdmission(
  tier: AuthorityTier,
  processComplete: boolean,
  hasIdentityBound: boolean,
  kind: FindingKind,
  gaps: CoverageGaps = {},
): Admission {
  switch (kind) {
    case "data-race":
      if (tier === "withheld") return "withheld";
      if (tier === "closed" && !gaps.moduleGap && !gaps.hasOmission) return "authoritative";
      return "process-unproved";
    case "heap-use-after-free":
    case "double-free":
    case "invalid-free":
    case "invalid-mutex-operation":
    case "mutex-deadlock":
      if (tier === "withheld") return "withheld";
      if ((tier === "local" || tier === "closed") && !gaps.hasOmission) return "authoritative";
      return "process-unproved";
    case "recorded-check":
      if (tier === "local" || tier === "closed") return "authoritative";
      return "process-unproved";
    case "retained-check":
      if (!hasIdentityBound) return "withheld";
      if (tier === "local" || tier === "closed") return "authoritative";
      return "process-unproved";
    case "detector-report":
      if (!hasIdentityBound) return "withheld";
      if (processComplete) return "authoritative";
      return "process-unproved";
    default:
      return assertNever(kind, "FindingKind");
  }
}

export function evidenceAuthority(trace: ValidatedTrace, evidence?: NativeRecordingBundle): EvidenceAuthority {
  const cacheable = Object.isFrozen(trace) && Object.isFrozen(trace.bundle) && (!evidence || Object.isFrozen(evidence));
  if (cacheable) {
    const cached = authorityCache.get(trace);
    if (cached && cached.evidence === evidence) return cached.authority;
  }

  const assessment = assessProcessBoundaryCoverage(evidence, trace);
  const reasons = assessment.reasons;
  const observedBoundary = reasons.includes("observed-boundary");
  const mismatched = reasons.includes("mismatched-recording");
  const identityBound = !evidence || mismatched ? undefined : evidence;
  const bound = observedBoundary ? undefined : identityBound;
  const processComplete = assessment.status === "complete";
  const scopeDropsOnly = bound ? onlyScopeStackDrops(trace, bound) : false;

  let tier: AuthorityTier;
  if (!bound) {
    tier = "withheld";
  } else if (supervisedLaunchClosed(bound, trace)) {
    tier = "closed";
  } else if (assessLocalWitnessAuthority(bound, trace).qualified) {
    tier = "local";
  } else {
    tier = "diagnostic";
  }

  const raw = bound?.rawChannels;
  const channels: EvidenceAuthority["channels"] = !raw
    ? "absent"
    : !raw.events.truncated && !raw.native.truncated
      ? "complete"
      : "prefix";

  const rawTermination = trace.bundle.supervisor.termination;
  const termination: EvidenceAuthority["termination"] =
    rawTermination === "exited" ? "exited" : rawTermination === "signaled" ? "signaled" : "other";

  const authority: EvidenceAuthority = Object.freeze({
    tier,
    assessment,
    reasons,
    bound,
    identityBound,
    channels,
    termination,
    processComplete,
    scopeDropsOnly,
    admits: (kind: FindingKind, gaps?: CoverageGaps) =>
      computeAdmission(tier, processComplete, identityBound !== undefined, kind, gaps),
  });

  if (cacheable) authorityCache.set(trace, { evidence, authority });
  return authority;
}
