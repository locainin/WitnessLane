// Explains why the validated recording cannot establish process coverage

import type { NativeRecordingBundle, ValidatedNativeTrace } from "../recording/native";
import { recordedBuildCoversUnits } from "../recording/build-receipt";
import { decodeRawEventsChannel } from "../recording/input";
import type { ValidatedTrace } from "../trace";

export type ProcessBoundaryReason = "missing-recording" | "mismatched-recording" | "observed-boundary" | "missing-marker" |
  "missing-profile" | "missing-build-proof" | "inconsistent-build-proof" | "incomplete-recording" | "unknown-producer" | "unverified-launch";

export interface ProcessBoundaryAssessment {
  readonly status: "complete" | "incomplete";
  readonly reasons: readonly ProcessBoundaryReason[];
}

export interface LocalWitnessAuthority {
  readonly qualified: boolean;
  readonly reasons: readonly ProcessBoundaryReason[];
}

function incomplete(reasons: ProcessBoundaryReason[]): ProcessBoundaryAssessment {
  return Object.freeze({ status: "incomplete", reasons: Object.freeze(reasons) });
}

function complete(): ProcessBoundaryAssessment {
  return Object.freeze({ status: "complete", reasons: Object.freeze([]) });
}

function supervisedBuildBound(evidence: NativeRecordingBundle): boolean {
  return evidence.buildReceipt?.version === 2 && evidence.buildReceipt.executableSha256 !== null &&
    evidence.buildReceipt.executableSha256 === evidence.binarySha256;
}

function unqualifiedLocal(reasons: ProcessBoundaryReason[]): LocalWitnessAuthority {
  return Object.freeze({ qualified: false, reasons: Object.freeze(reasons) });
}

// Local positive witnesses require a supervised run with verified prelaunch identity and no observed process boundary
export function assessLocalWitnessAuthority(evidence: NativeRecordingBundle | undefined,
  trace?: ValidatedTrace): LocalWitnessAuthority {
  if (!evidence || !trace) return unqualifiedLocal(["missing-recording"]);
  const native = trace as Partial<ValidatedNativeTrace>;
  if (native.envelope !== evidence || evidence.timeline !== trace.bundle) {
    return unqualifiedLocal(["mismatched-recording"]);
  }
  if (evidence.processBoundaryMarker?.observed) {
    return unqualifiedLocal(["observed-boundary"]);
  }
  const reasons: ProcessBoundaryReason[] = [];
  if (!evidence.processBoundaryMarker) reasons.push("missing-marker");
  if (native.provenance !== "supervised") reasons.push("unknown-producer");
  if (native.semanticConsistency === "inconsistent") {
    reasons.push("inconsistent-build-proof");
  }
  if (!evidence.compilerObserver || !evidence.compilerInventory || !evidence.rawChannels ||
      (!supervisedBuildBound(evidence) && native.semanticConsistency !== "consistent")) {
    reasons.push("missing-build-proof");
  }
  if (!evidence.prelaunchIdentity) reasons.push("unverified-launch");
  return Object.freeze({ qualified: reasons.length === 0, reasons: Object.freeze(reasons) });
}

// Deep recursion past WITNESS_STACK_LIMIT (32) drops only scope-stack frames, never memory, sync, or boundary records
export function onlyScopeStackDrops(trace: ValidatedTrace, evidence?: NativeRecordingBundle): boolean {
  const channels = evidence?.rawChannels;
  if (!channels || channels.events.truncated || channels.native.truncated) return false;
  if (trace.bundle.supervisor.termination !== "exited") return false;
  if ((trace.bundle.coverage.memory?.droppedEvents ?? 0) > 0) return false;
  if (!channels.events.text.includes("scopeDropped") && !channels.events.text.includes("\\u")) return false;
  const started = new Set<string>();
  const ended = new Set<string>();
  for (const event of trace.orderedEvents) {
    if (event.kind === "threadstart") started.add(event.threadId);
    else if (event.kind === "threadend") ended.add(event.threadId);
  }
  if (!started.size || started.size !== trace.bundle.threads.length || started.size !== ended.size) return false;
  for (const thread of trace.bundle.threads) {
    if (!started.has(thread.id) || !ended.has(thread.id)) return false;
  }
  const rows = decodeRawEventsChannel(channels.events);
  if (!rows) return false;
  const pid = trace.bundle.process.nativeId;
  let sawStatus = false;
  let sawScopeDrop = false;
  for (const parsed of rows) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    if (record["kind"] !== "status") continue;
    if (record["pid"] !== pid) return false;
    sawStatus = true;
    if (record["extra"] !== "0") return false;
    if (record["value"] !== "0") {
      if (typeof record["value"] !== "string" || record["scopeDropped"] !== record["value"]) return false;
      sawScopeDrop = true;
    }
  }
  return sawStatus && sawScopeDrop;
}

// Supervised launch closure additionally requires verified LD_AUDIT object closure and complete channels
export function supervisedLaunchClosed(evidence: NativeRecordingBundle | undefined,
  trace?: ValidatedTrace): boolean {
  if (!evidence || !trace || !assessLocalWitnessAuthority(evidence, trace).qualified) return false;
  const channels = evidence.rawChannels;
  const complete = (!trace.hasRepresentedEvidenceLoss && trace.bundle.supervisor.completeness === "complete") ||
    onlyScopeStackDrops(trace, evidence);
  return evidence.launchReceipt !== undefined && !!channels &&
    !channels.events.truncated && !channels.native.truncated && complete;
}

// The supervisor can establish the boundary of this execution independently of
// the compiler's proof for all paths. Retain every other build and recording gate
function observedSingleProcess(evidence: NativeRecordingBundle, trace: ValidatedTrace): boolean {
  const history = evidence.launchReceipt?.taskHistory;
  const { supervisor, threads } = trace.bundle;
  if (!history || supervisor.termination !== "exited" || supervisor.code !== "0" ||
      evidence.observationProfile !== "observe" || evidence.captureOptions?.focus ||
      !evidence.buildReceipt || !recordedBuildCoversUnits(evidence.buildReceipt, ["c", "rust"]) ||
      !supervisedLaunchClosed(evidence, trace)) return false;
  const observed = new Set(history.threads);
  return threads.length === observed.size && threads.every(({ nativeId }) => observed.has(nativeId));
}

export function assessProcessBoundaryCoverage(evidence: NativeRecordingBundle | undefined,
  trace?: ValidatedTrace): ProcessBoundaryAssessment {
  if (!evidence || !trace) return incomplete(["missing-recording"]);
  const native = trace as Partial<ValidatedNativeTrace>;
  // Matching run IDs alone do not bind a supplemental envelope to this snapshot
  if (native.envelope !== evidence || evidence.timeline !== trace.bundle) return incomplete(["mismatched-recording"]);
  if (evidence.processBoundaryMarker?.observed) return incomplete(["observed-boundary"]);

  const reasons: ProcessBoundaryReason[] = [];
  if (!evidence.processBoundaryMarker) reasons.push("missing-marker");
  const languages = trace.bundle.sources.filter(({ id }) => id === "c" || id === "rust").map(({ id }) => id);
  const profilesV2 = evidence.compilerInventory?.processBoundaryProfilesV2 ?? [];
  const profilesV1 = evidence.compilerInventory?.processBoundaryProfiles ?? [];
  const hasLaunchClosure = evidence.launchReceipt !== undefined && evidence.prelaunchIdentity !== undefined;
  const profiles = hasLaunchClosure ? [...profilesV2, ...profilesV1] : profilesV2;
  const compilerCovered = languages.length > 0 && profiles.length === languages.length &&
    languages.every((language) => profiles.some((profile) => profile === language));
  if (!compilerCovered && !(languages.length === 2 && observedSingleProcess(evidence, trace))) reasons.push("missing-profile");
  if (!native.semanticConsistency || native.semanticConsistency === "unavailable") {
    if (!(hasLaunchClosure && supervisedBuildBound(evidence))) reasons.push("missing-build-proof");
  } else if (native.semanticConsistency === "inconsistent") reasons.push("inconsistent-build-proof");
  const channels = evidence.rawChannels;
  if (!channels || channels.events.truncated || channels.native.truncated || trace.hasRepresentedEvidenceLoss ||
      trace.bundle.supervisor.completeness !== "complete") reasons.push("incomplete-recording");
  if (native.provenance !== "supervised") reasons.push("unknown-producer");
  if (!hasLaunchClosure) reasons.push("unverified-launch");
  return reasons.length === 0 ? complete() : incomplete(reasons);
}

const reasonText: Record<ProcessBoundaryReason, string> = {
  "missing-recording": "The validated native recording is unavailable.",
  "mismatched-recording": "The process evidence is not bound to this validated recording.",
  "observed-boundary": "A process boundary was observed.",
  "missing-marker": "The process-boundary observation is missing.",
  "missing-profile": "The process-boundary compiler profile does not cover every source unit.",
  "missing-build-proof": "The run-bound build claim is missing.",
  "inconsistent-build-proof": "The run-bound build claim is inconsistent.",
  "incomplete-recording": "The process recording or its retained channels are incomplete.",
  "unknown-producer": "The imported recording does not establish a trusted producer.",
  "unverified-launch": "The launch and loaded-object closure are not validated for this run.",
};

export function describeProcessBoundaryCoverage(assessment: ProcessBoundaryAssessment): string {
  return assessment.reasons.map((reason) => reasonText[reason]).join(" ");
}

export function processBoundaryCoverageGap(evidence: NativeRecordingBundle | undefined, trace?: ValidatedTrace): boolean {
  return assessProcessBoundaryCoverage(evidence, trace).status === "incomplete";
}
