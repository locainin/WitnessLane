// Builds the reference race input for certified thread-only profiles
// Joins exact timeline accesses to token-qualified native thread handoffs
// Leaves every other recording outside the qualified analysis subset

import { analyzeNativeRaces } from "../native/analyze";
import type { NativeRaceEvent, NativeRaceInput, NativeRaceResult } from "../native/model";
import { nativeAccessEvidence, type NativeAccessEvidence } from "../../evidence/native-access-context";
import { cThreadCustody } from "../../thread/native/custody";
import { nativeThreadHandoffs, type NativeThreadHandoff } from "../../thread/native/handoffs";
import { unqualifiedPthreadMutexes } from "../../mutex/native/custody";
import { nativeMutexHandoffs } from "../../mutex/native/handoffs";
import { decodeNativeChannel } from "../../journal/records";
import { qualifiedStaticStorage, recordedStaticStorageCandidate } from "./storage";
import { closedRaceCoverageGap, raceCoverageCandidateGap } from "./coverage";
import { onlyScopeStackDrops } from "../../coverage/process-boundary";
import type { NativeRecordingBundle, RawCaptureChannels } from "../../recording/native";
import type { TraceEvent, ValidatedTrace } from "../../trace";

import { isMemoryAccess } from "../../trace/memory-access";
import type { ExcludedAccessSite } from "../../review/check-registry";

interface Pending { readonly order: bigint; readonly event: NativeRaceEvent }

interface RecordedRaceModel {
  readonly input: NativeRaceInput;
  readonly handoffs: readonly NativeThreadHandoff[];
  readonly excludedAccessSites: readonly ExcludedAccessSite[];
}

export function recordedNativeRaceModel(trace: ValidatedTrace, evidence?: NativeRecordingBundle): RecordedRaceModel | { coverageGap: string } | null {
  return recordedModel(trace, evidence, "qualified");
}

// Replays the retained facts but does not establish process custody
export function recordedNativeRaceModelCandidate(trace: ValidatedTrace, evidence?: NativeRecordingBundle): RecordedRaceModel | { coverageGap: string } | null {
  return recordedModel(trace, evidence, "candidate");
}

function recordedModel(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  authority: "qualified" | "candidate"): RecordedRaceModel | { coverageGap: string } | null {
  const channels = evidence?.rawChannels;
  const inventory = evidence?.compilerInventory;
  const scopeDropsOnly = onlyScopeStackDrops(trace, evidence);
  if (!evidence || !channels || !inventory ||
      evidence.captureOptions?.focus ||
      channels.events.truncated || channels.native.truncated ||
      (!scopeDropsOnly && (trace.hasRepresentedEvidenceLoss || trace.bundle.supervisor.completeness !== "complete"))) return null;
  if (!inventory.closedThreadProfile && !inventory.cThreadCustody) return null;
  if (evidence.observationProfile === "observe-tsan") {
    return { coverageGap: "Sanitizer runtime interposition is outside the compiler-certified closed-thread profile." };
  }
  if (evidence.observationProfile !== "observe") return null;
  // Mixed custody is narrower than general Rust or cross-language storage
  const isMixedCustody = !!inventory.cThreadCustody?.rustSourceSha256;
  const custody = inventory.cThreadCustody ? cThreadCustody(trace, channels, evidence) : null;
  if (!inventory.closedThreadProfile && !custody) return null;
  const profile = isMixedCustody ? "mixed-custody" : "closed-c";
  const coverageGap = authority === "qualified" ? closedRaceCoverageGap(trace, inventory, profile, evidence)
    : raceCoverageCandidateGap(trace, inventory, profile);
  // Mixed and C-custody histories can still retain positive ordering proofs outside this profile
  if (coverageGap) return custody ? null : { coverageGap };
  const observed = nativeAccessEvidence(trace, channels);
  if (!observed) return null;
  // Thread handoffs require both the compiler profile and the root provider receipt
  if ((!custody && !inventory.libcThreadProfile) || !observed.rootLibcProvider)
    return { coverageGap: "The root thread has no verified libc provider for the compiled calls." };
  if (trace.bundle.supervisor.termination !== "exited")
    return { coverageGap: "The libc thread profile requires a normal process exit." };
  const storage = authority === "qualified" ? qualifiedStaticStorage(trace, evidence) : recordedStaticStorageCandidate(trace, evidence);
  return recordedRaceModelCandidate(trace, channels, storage, custody, observed, evidence);
}

// A candidate model has no authority until the caller has qualified its custody
export function recordedRaceModelCandidate(trace: ValidatedTrace, channels: RawCaptureChannels,
  storage: ReadonlyMap<string, string>, custody: ReturnType<typeof cThreadCustody>, observed: NativeAccessEvidence,
  evidence?: NativeRecordingBundle):
  RecordedRaceModel | { coverageGap: string } | null {
  if (!storage.size) return null;
  const sites = new Set(trace.bundle.siteMap.map(({ id }) => id));
  const journal = decodeNativeChannel(channels.native, sites, false);
  if (journal.status !== "valid") return null;
  const hasMutexRecords = journal.records.some((record) => "lockId" in record);
  if (journal.records.some((record) => !("threadToken" in record) && !("lockId" in record))) return null;
  if (hasMutexRecords) {
    if (custody?.inventory.cThreadCustody?.rustSourceSha256 || !evidence) return null;
    if (unqualifiedPthreadMutexes(journal.records, evidence).size > 0) return null;
    if (nativeMutexHandoffs(channels.native, sites, false).status !== "qualified") return null;
  }
  // The mixed profile binds each parent call and completion to its libc receipt
  if (custody && journal.records.some((record) => {
    if (record.kind === "thread-create-start" || record.kind === "thread-create-end") {
      return custody.callSites.get(record.site) !== "create" ||
        (record.kind === "thread-create-end" && record.libcThreadProvider !== "glibc");
    }
    if (record.kind === "join-start" || record.kind === "join-end") {
      return custody.callSites.get(record.site) !== "join" ||
        (record.kind === "join-end" && record.libcThreadProvider !== "glibc");
    }
    return false;
  })) return null;
  const handoffs = nativeThreadHandoffs(channels.native, sites, trace.bundle.process.nativeId, false);
  if (handoffs.status !== "qualified") return null;
  const byNative = new Map(trace.bundle.threads.map((thread) => [thread.nativeId, thread.id]));
  const root = byNative.get(trace.bundle.process.nativeId);
  if (!root || byNative.size !== trace.bundle.threads.length) return null;
  const eventsByThread = new Map<string, TraceEvent[]>();
  for (const event of trace.orderedEvents) {
    const list = eventsByThread.get(event.threadId) ?? [];
    list.push(event);
    eventsByThread.set(event.threadId, list);
  }
  const pending = new Map<string, Pending[]>();
  const bounds = new Map<string, { start: bigint; end: bigint; startSite: string | null; endSite: string | null }>();
  const identities = new Map<string, string>();
  for (const thread of trace.bundle.threads) {
    const events = eventsByThread.get(thread.id) ?? [];
    const starts = events.filter((event) => event.kind === "threadstart");
    const ends = events.filter((event) => event.kind === "threadend");
    if (starts.length !== 1 || ends.length !== 1) return null;
    const start = observed.observationOrders.get(starts[0]!.id);
    const end = observed.observationOrders.get(ends[0]!.id);
    if (start === undefined || end === undefined || start >= end) return null;
    bounds.set(thread.id, { start, end, startSite: starts[0]!.siteId, endSite: ends[0]!.siteId });
    const list: Pending[] = [
      { order: start, event: { kind: "thread-start", id: starts[0]!.id, thread: thread.id, sequence: "0" } },
      { order: end, event: { kind: "thread-end", id: ends[0]!.id, thread: thread.id, sequence: "0" } },
    ];
    for (const event of events) {
      const identity = storage.get(event.id);
      if (!identity) continue;
      const order = observed.observationOrders.get(event.id);
      if (order === undefined || order <= start || order >= end || !event.memory || !event.siteId ||
          event.memory.atomicity !== "non-atomic" || (event.kind !== "valueread" && event.kind !== "valuewrite")) return null;
      if (!identities.has(identity)) identities.set(identity, `static-${identities.size + 1}`);
      list.push({ order, event: { kind: "access", id: event.id, thread: thread.id, sequence: "0", address: event.memory.address,
        width: event.memory.widthBytes, storage: identities.get(identity)!, mode: event.kind === "valueread" ? "read" : "write",
        atomicity: "non-atomic", order: null, readFrom: null, site: event.siteId } });
    }
    pending.set(thread.id, list);
  }
  const creates = handoffs.edges.filter((edge) => edge.kind === "create");
  const joins = handoffs.edges.filter((edge) => edge.kind === "join");
  if (creates.length !== byNative.size - 1 || joins.length !== creates.length ||
      new Set(creates.map((edge) => edge.token)).size !== creates.length ||
      new Set(joins.map((edge) => edge.token)).size !== joins.length) return null;
  const joined = new Map(joins.map((edge) => [edge.token, edge]));
  const children = new Map<string, { joiner: string; order: bigint }>();
  for (const create of creates) {
    const join = joined.get(create.token);
    const parent = byNative.get(create.before.tid);
    const child = byNative.get(create.after.tid);
    const joiner = join && byNative.get(join.after.tid);
    if (!join || !parent || !child || !joiner || child === root || children.has(child) || join.before.tid !== create.after.tid) return null;
    const childBounds = bounds.get(child)!;
    const tokenStart = BigInt(create.after.observationOrder);
    const tokenEnd = BigInt(join.before.observationOrder);
    const legacy = tokenStart < childBounds.start && tokenEnd > childBounds.end;
    // First-probe registration encloses the token lifetime at the same create site
    // Scope-stack overflow emits one status record immediately before threadend at the same site
    const statusAtEnd = tokenEnd + 2n === childBounds.end && onlyScopeStackDrops(trace, evidence) &&
      (eventsByThread.get(child) ?? []).some((event) =>
        event.kind === "status" && event.siteId === join.before.site &&
        observed.observationOrders.get(event.id) === tokenEnd + 1n);
    const firstProbe = childBounds.start + 1n === tokenStart &&
      (tokenEnd + 1n === childBounds.end || statusAtEnd) &&
      childBounds.startSite === create.after.site && childBounds.endSite === join.before.site;
    if ((!legacy && !firstProbe) || pending.get(child)!.some(({ order, event }) =>
      event.kind === "access" && (order <= tokenStart || order >= tokenEnd))) return null;
    const parentOrder = BigInt(create.before.observationOrder);
    const joinOrder = BigInt(join.after.observationOrder);
    const parentBounds = bounds.get(parent)!;
    const joinerBounds = bounds.get(joiner)!;
    if (parentOrder <= parentBounds.start || parentOrder >= parentBounds.end ||
        joinOrder <= joinerBounds.start || joinOrder >= joinerBounds.end) return null;
    pending.get(parent)!.push({ order: parentOrder, event: { kind: "thread-create", id: `wl-create-${create.token}`,
      thread: parent, sequence: "0", target: child, success: true } });
    pending.get(joiner)!.push({ order: joinOrder, event: { kind: "thread-join", id: `wl-join-${create.token}`,
      thread: joiner, sequence: "0", target: child, success: true } });
    children.set(child, { joiner, order: joinOrder });
  }
  if (children.size !== byNative.size - 1) return null;
  if (hasMutexRecords) {
    for (const record of journal.records) {
      if (!("lockId" in record)) continue;
      if (record.kind !== "lock-acquired" && record.kind !== "lock-release-start") continue;
      const thread = byNative.get(record.tid);
      if (!thread || !record.observationOrder) return null;
      const threadBounds = bounds.get(thread)!;
      const order = BigInt(record.observationOrder);
      if (order <= threadBounds.start || order >= threadBounds.end) return null;
      if (record.kind === "lock-acquired") {
        if (record.status !== "0" || record.predecessorToken === undefined) return null;
        pending.get(thread)!.push({ order, event: { kind: "mutex-acquire", id: `wl-acq-${record.tid}-${record.seq}`,
          thread, sequence: "0", mutex: `lock-${record.lockId}`, success: true,
          predecessor: record.predecessorToken === "0" ? null : record.predecessorToken } });
      } else {
        if (record.status !== "0" || !record.releaseToken) return null;
        pending.get(thread)!.push({ order, event: { kind: "mutex-release", id: `wl-rel-${record.tid}-${record.seq}`,
          thread, sequence: "0", mutex: `lock-${record.lockId}`, success: true, token: record.releaseToken } });
      }
    }
  }
  // A retained join completion must follow the journal's join of the same child
  for (const event of trace.orderedEvents) {
    if (!event.joinedThreadId) continue;
    const joined = children.get(event.joinedThreadId);
    const order = observed.observationOrders.get(event.id);
    if (!joined || joined.joiner !== event.threadId || order === undefined || order <= joined.order)
      return { coverageGap: "A recorded join completion disagrees with the native thread journal." };
  }
  const events: NativeRaceEvent[] = [];
  for (const list of pending.values()) {
    list.sort((first, second) => first.order < second.order ? -1 : first.order > second.order ? 1 : 0);
    if (list.some((item, index) => index > 0 && item.order === list[index - 1]!.order)) return null;
    events.push(...list.map((item, index) => ({ ...item.event, sequence: String(index + 1) })));
  }
  const input: NativeRaceInput = { runId: trace.bundle.runId, processInstance: trace.bundle.process.nativeId, rootThread: root,
    coverage: { memory: true, synchronization: true, storage: true, threads: true, atomics: true }, events };
  // Group observations outside this storage model by their recorded source site
  const excluded = new Map<string | null, number>();
  for (const event of trace.orderedEvents) {
    if (isMemoryAccess(event) && !storage.has(event.id)) excluded.set(event.siteId, (excluded.get(event.siteId) ?? 0) + 1);
  }
  return { input, handoffs: handoffs.edges, excludedAccessSites: Array.from(excluded, ([siteId, count]) => ({ siteId, count })) };
}

export function recordedNativeRace(trace: ValidatedTrace, evidence?: NativeRecordingBundle): (NativeRaceResult & { excludedAccessSites: readonly ExcludedAccessSite[] }) | { coverageGap: string } | null {
  const model = recordedNativeRaceModel(trace, evidence);
  if (!model || "coverageGap" in model) return model;
  return { ...analyzeNativeRaces(model.input), excludedAccessSites: model.excludedAccessSites };
}
