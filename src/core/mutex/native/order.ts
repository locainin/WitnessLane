// Maps qualified mutex handoffs onto retained timeline observations
// Uses shared thread-local observation numbers and qualified lock lifetimes
// Leaves missing or unsupported synchronization outside the ordering graph

import { nativeAccessEvidence, observationBoundary } from "../../evidence/native-access-context";
import type { NativeRecordingBundle, RawCaptureChannels, ValidatedNativeTrace } from "../../recording/native";
import type { TraceEvent, ValidatedTrace } from "../../trace";
import { nativeMutexHandoffs, type NativeMutexHandoff } from "./handoffs";

export interface NativeMutexLink {
  readonly beforeEventId: string;
  readonly afterEventId: string;
  readonly handoff: NativeMutexHandoff;
}

interface Candidate { readonly event: TraceEvent; readonly order: bigint }
const cached = new WeakMap<ValidatedTrace, WeakMap<RawCaptureChannels, readonly NativeMutexLink[]>>();

function buildMutexLinks(trace: ValidatedTrace, channels: RawCaptureChannels, evidence?: NativeRecordingBundle): readonly NativeMutexLink[] {
  if (trace.bundle.supervisor.completeness !== "complete") return [];
  const access = nativeAccessEvidence(trace, channels, evidence);
  if (!access) return [];
  const qualified = nativeMutexHandoffs(channels.native, new Set(trace.bundle.siteMap.map((site) => site.id)), channels.native.truncated);
  if (qualified.status === "incomplete") return [];
  const nativeThreads = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  const candidates = new Map<string, Candidate[]>();
  for (const event of trace.orderedEvents) {
    // Provenance rows explain pointer evidence but are not application operations
    if (event.kind === "provenance") continue;
    const tid = nativeThreads.get(event.threadId);
    const order = access.observationOrders.get(event.id);
    if (!tid || order === undefined) return [];
    const items = candidates.get(tid) ?? [];
    items.push({ event, order });
    candidates.set(tid, items);
  }
  for (const items of candidates.values()) {
    items.sort((first, second) => first.order < second.order ? -1 : first.order > second.order ? 1 : 0);
  }
  const links: NativeMutexLink[] = [];
  for (const handoff of qualified.edges) {
    if (handoff.pid !== trace.bundle.process.nativeId) return [];
    if (access.uncertainLocks.has(`${handoff.pid}:${handoff.lockId}`)) continue;
    const release = BigInt(handoff.release.observationOrder);
    const acquire = BigInt(handoff.acquire.observationOrder);
    const before = observationBoundary(candidates.get(handoff.owner.tid) ?? [], release, true);
    const after = observationBoundary(candidates.get(handoff.acquire.tid) ?? [], acquire, false);
    if (!before || !after) continue;
    links.push({ beforeEventId: before.event.id, afterEventId: after.event.id, handoff });
  }
  return links;
}

export function nativeMutexLinks(trace: ValidatedTrace, channels: RawCaptureChannels | undefined,
  evidence?: NativeRecordingBundle): readonly NativeMutexLink[] {
  if (!channels) return [];
  const attached = "envelope" in trace ? (trace as ValidatedNativeTrace).envelope : undefined;
  const stableEvidence = evidence ?? attached;
  if ((evidence && evidence !== attached) || (stableEvidence && (!Object.isFrozen(trace) || !Object.isFrozen(stableEvidence))) ||
      !Object.isFrozen(channels) || !Object.isFrozen(channels.events) || !Object.isFrozen(channels.native)) {
    return buildMutexLinks(trace, channels, evidence);
  }
  let recordings = cached.get(trace);
  if (!recordings) { recordings = new WeakMap(); cached.set(trace, recordings); }
  if (!recordings.has(channels)) recordings.set(channels, Object.freeze([...buildMutexLinks(trace, channels, evidence)]));
  return recordings.get(channels)!;
}
