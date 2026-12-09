// Maps qualified mutex handoffs onto retained timeline observations
// Uses shared thread-local observation numbers and qualified lock lifetimes
// Supports per-lock journal-order handoffs for non-token modes and signaled crashes

import { journalReplayOrders, nativeAccessEvidence, observationBoundary } from "../../evidence/native-access-context";
import { decodeNativeChannel, type NativeObservation } from "../../journal/records";
import type { NativeRecordingBundle, RawCaptureChannels, ValidatedNativeTrace } from "../../recording/native";
import type { TraceEvent, ValidatedTrace } from "../../trace";
import { nativeMutexHandoffs, type NativeMutexHandoff } from "./handoffs";

export interface NativeMutexLink {
  readonly beforeEventId: string;
  readonly afterEventId: string;
  readonly handoff: NativeMutexHandoff;
}

export interface NativeMutexLinkOptions {
  readonly includeJournalOrderHandoffs?: boolean;
}

interface Candidate { readonly event: TraceEvent; readonly order: bigint }
const cached = new WeakMap<ValidatedTrace, WeakMap<RawCaptureChannels, { default?: readonly NativeMutexLink[]; journal?: readonly NativeMutexLink[] }>>();

// Builds per-lock journal-order handoffs for modes without tokens (rust-std-mutex, errorcheck, recursive)
// and for clean locks in signaled crashes where another lock had an unfinished operation.
// Justified by the recorder's global-CAS transport slot ordering (release recorded before unlock, acquire after lock).
function journalOrderMutexHandoffs(records: readonly NativeObservation[], pid: string, alreadyCoveredLocks: ReadonlySet<string>): NativeMutexHandoff[] {
  type LockRecord = Extract<NativeObservation, { lockId: string }>;
  const lockMode = new Map<string, string>();
  const disqualified = new Set<string>();
  const owner = new Map<string, { tid: string; acquire: LockRecord; depth: number }>();
  const lastRelease = new Map<string, { owner: LockRecord; release: LockRecord; tid: string }>();
  const pendingRelease = new Map<string, { owner: LockRecord; release: LockRecord }>();
  const edges: NativeMutexHandoff[] = [];
  let syntheticToken = 0;

  for (const item of records) {
    if (item.pid !== pid || !("lockId" in item)) continue;
    const key = `${item.pid}:${item.lockId}`;
    if (alreadyCoveredLocks.has(key) || disqualified.has(key)) continue;
    if (item.kind === "lock-created") {
      if (item.status !== "0" || lockMode.has(key)) { disqualified.add(key); continue; }
      lockMode.set(key, item.mode);
      continue;
    }
    const mode = lockMode.get(key);
    if (!mode || !item.observationOrder) { disqualified.add(key); continue; }
    if (item.kind === "lock-acquired") {
      const ok = item.status === "0" || (mode === "rust-std-mutex" && item.status === "1");
      if (!ok) { disqualified.add(key); continue; }
      const held = owner.get(key);
      if (held) {
        if (mode === "pthread-recursive" && held.tid === item.tid) {
          held.depth++;
          continue;
        }
        disqualified.add(key);
        continue;
      }
      owner.set(key, { tid: item.tid, acquire: item, depth: 1 });
      const prev = lastRelease.get(key);
      if (prev && prev.tid !== item.tid) {
        const ref = (r: LockRecord) => ({ tid: r.tid, seq: r.seq, observationOrder: r.observationOrder!, site: r.site });
        edges.push({
          pid: item.pid,
          lockId: item.lockId,
          token: `journal-${++syntheticToken}`,
          owner: ref(prev.owner),
          release: ref(prev.release),
          completion: ref(prev.release),
          acquire: ref(item),
          successorRelease: ref(item),
        });
      }
    } else if (item.kind === "lock-release-start") {
      if (item.status !== "0") { disqualified.add(key); continue; }
      const held = owner.get(key);
      if (!held || held.tid !== item.tid) { disqualified.add(key); continue; }
      held.depth--;
      if (held.depth === 0) {
        owner.delete(key);
        pendingRelease.set(key, { owner: held.acquire, release: item });
        lastRelease.set(key, { owner: held.acquire, release: item, tid: item.tid });
      }
    } else if (item.kind === "lock-released") {
      if (item.status !== "0") { disqualified.add(key); continue; }
      pendingRelease.delete(key);
    } else if (item.kind === "lock-release-failed" || item.kind === "lock-destroy-failed") {
      disqualified.add(key);
    } else if (item.kind === "lock-destroyed") {
      owner.delete(key);
      lastRelease.delete(key);
      pendingRelease.delete(key);
    }
  }
  return edges.filter((edge) => !disqualified.has(`${edge.pid}:${edge.lockId}`));
}

function buildMutexLinks(trace: ValidatedTrace, channels: RawCaptureChannels, evidence?: NativeRecordingBundle,
  options?: NativeMutexLinkOptions): readonly NativeMutexLink[] {
  const signaledIntact = !!options?.includeJournalOrderHandoffs &&
    trace.bundle.supervisor.termination === "signaled" &&
    !channels.events.truncated && !channels.native.truncated;
  if (trace.bundle.supervisor.completeness !== "complete" && !signaledIntact) return [];
  const sites = new Set(trace.bundle.siteMap.map((site) => site.id));
  const access = nativeAccessEvidence(trace, channels, evidence);
  let observationOrders = access?.observationOrders;
  const decoded = !observationOrders || options?.includeJournalOrderHandoffs
    ? decodeNativeChannel(channels.native, sites, channels.native.truncated) : undefined;
  if (!observationOrders && signaledIntact && decoded && decoded.status !== "invalid") {
    observationOrders = journalReplayOrders(trace, channels, decoded.records) ?? undefined;
  }
  if (!observationOrders) return [];
  const qualified = nativeMutexHandoffs(channels.native, sites, channels.native.truncated);
  const coveredLocks = new Set<string>();
  const allHandoffs: NativeMutexHandoff[] = [];
  if (qualified.status !== "incomplete") {
    for (const edge of qualified.edges) {
      coveredLocks.add(`${edge.pid}:${edge.lockId}`);
      allHandoffs.push(edge);
    }
  }
  if (options?.includeJournalOrderHandoffs && decoded && decoded.status !== "invalid" && !channels.native.truncated) {
    allHandoffs.push(...journalOrderMutexHandoffs(decoded.records, trace.bundle.process.nativeId, coveredLocks));
  }
  if (!allHandoffs.length) return [];
  const nativeThreads = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  const candidates = new Map<string, Candidate[]>();
  for (const event of trace.orderedEvents) {
    // Provenance rows explain pointer evidence but are not application operations
    if (event.kind === "provenance") continue;
    const tid = nativeThreads.get(event.threadId);
    const order = observationOrders.get(event.id);
    if (!tid || order === undefined) return [];
    const items = candidates.get(tid) ?? [];
    items.push({ event, order });
    candidates.set(tid, items);
  }
  for (const items of candidates.values()) {
    items.sort((first, second) => first.order < second.order ? -1 : first.order > second.order ? 1 : 0);
  }
  const uncertainLocks = access?.uncertainLocks;
  const links: NativeMutexLink[] = [];
  for (const handoff of allHandoffs) {
    if (handoff.pid !== trace.bundle.process.nativeId) return [];
    if (uncertainLocks?.has(`${handoff.pid}:${handoff.lockId}`)) continue;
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
  evidence?: NativeRecordingBundle, options?: NativeMutexLinkOptions): readonly NativeMutexLink[] {
  if (!channels) return [];
  const attached = "envelope" in trace ? (trace as ValidatedNativeTrace).envelope : undefined;
  const stableEvidence = evidence ?? attached;
  const mode = options?.includeJournalOrderHandoffs ? "journal" : "default";
  if ((evidence && evidence !== attached) || (stableEvidence && (!Object.isFrozen(trace) || !Object.isFrozen(stableEvidence))) ||
      !Object.isFrozen(channels) || !Object.isFrozen(channels.events) || !Object.isFrozen(channels.native)) {
    return buildMutexLinks(trace, channels, evidence, options);
  }
  let recordings = cached.get(trace);
  if (!recordings) { recordings = new WeakMap(); cached.set(trace, recordings); }
  let entry = recordings.get(channels);
  if (!entry) { entry = {}; recordings.set(channels, entry); }
  if (!entry[mode]) entry[mode] = Object.freeze([...buildMutexLinks(trace, channels, evidence, options)]);
  return entry[mode]!;
}
