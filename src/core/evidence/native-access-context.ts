// Relates memory observations to recorded lock context
// Uses shared thread-local order from the native journal
// Leaves context unknown when the evidence has gaps

import { z } from "zod";
import { decodeCheckOperand } from "./check-sites";
import { ComparisonPayloadSchema } from "../comparison";
import { decimal, isLockAttempt, parseNativeObservations, type NativeLockMode, type NativeObservation } from "../journal/records";
import { AtomicRmwPayloadSchema, BarrierObservationSchema, CompareExchangePayloadSchema, type TraceEvent, type ValidatedTrace } from "../trace";
import type { NativeRecordingBundle, RawCaptureChannels, ValidatedNativeTrace } from "../recording/native";
import { unqualifiedPthreadMutexes } from "../mutex/native/custody";
import { onlyScopeStackDrops } from "../coverage/process-boundary";
import { matchesRawHeap } from "../heap/native-records";
import { processBoundaryCoverageGap } from "../coverage/process-boundary";
import { ProvenanceWireRawRecordSchema, ProvenanceWireRecordSchema } from "../recording/provenance";
import { decodeRawEventsChannel, parseUnambiguousJson } from "../recording/input";

export interface AccessLock {
  readonly lockId: string;
  readonly address: string;
  readonly size: string;
  readonly mode: NativeLockMode;
  readonly acquisitionSite: string;
}

export interface NativeAccessEvidence {
  readonly rootLibcProvider: boolean;
  readonly rootCThreadCustodyProvider: boolean;
  readonly contexts: ReadonlyMap<string, readonly AccessLock[]>;
  readonly observationOrders: ReadonlyMap<string, bigint>;
  readonly uncertainLocks: ReadonlySet<string>;
}

const positive = decimal.refine((value) => value !== "0");
const maxRetainedLocks = 65_536;
const emptyLocks: readonly AccessLock[] = Object.freeze([]);
const rawEvent = z.object({
  pid: positive,
  tid: positive,
  seq: positive,
  observationOrder: positive,
  libcThreadProvider: z.unknown().optional(),
  cThreadCustodyProvider: z.unknown().optional(),
  kind: z.string(),
  site: z.string().nullable(),
  value: z.string().nullable(),
  extra: z.string().optional(),
  atomic: CompareExchangePayloadSchema.omit({ operation: true, observedOld: true }).optional(),
  rmw: AtomicRmwPayloadSchema.optional(),
  barrier: BarrierObservationSchema.optional(),
  comparison: ComparisonPayloadSchema.optional(),
  heap: z.unknown().optional(),
  provenance: ProvenanceWireRecordSchema.optional(),
});
type Ordered =
  | { readonly order: bigint; readonly event: TraceEvent }
  | { readonly order: bigint; readonly journal: NativeObservation };

// The timeline and journal remain separate; this cache only indexes their immutable snapshot
const cached = new WeakMap<ValidatedTrace, WeakMap<RawCaptureChannels, NativeAccessEvidence | null>>();

function readEvents(trace: ValidatedTrace, source: string | { readonly text: string }, ordered: Map<string, Ordered[]>):
  Pick<NativeAccessEvidence, "rootLibcProvider" | "rootCThreadCustodyProvider"> | null {
  let rootLibcProvider = false;
  let rootCThreadCustodyProvider = false;
  let rows: readonly unknown[] | null;
  if (typeof source === "string") {
    if (!source.endsWith("\n")) return null;
    const parsed: unknown[] = [];
    try {
      for (const line of source.slice(0, -1).split("\n")) parsed.push(parseUnambiguousJson(line));
    } catch {
      return null;
    }
    rows = parsed;
  } else {
    rows = decodeRawEventsChannel(source);
    if (!rows) return null;
  }
  const threads = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  const sites = new Map(trace.bundle.siteMap.map((site) => [site.id, site]));
  const events = new Map(trace.bundle.events.map((event) => [`${threads.get(event.threadId)}:${event.sequence}`, event]));
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const rawValue = rows[i];
    const result = rawEvent.safeParse(rawValue);
      if (!result.success) return null;
      const item = result.data;
      // A matching thread ID alone does not establish the process
      if (item.pid !== trace.bundle.process.nativeId) return null;
      const key = `${item.tid}:${item.seq}`;
      const event = events.get(key);
      if (!event || seen.has(key) || event.kind !== item.kind || event.siteId !== item.site) return null;
      const value = event.kind === "check" && item.value !== null
        ? decodeCheckOperand(item.value, event.siteId === null ? undefined : sites.get(event.siteId)?.checkEncoding) : item.value;
      if (((event.value !== null || event.memory) && event.value !== value) || (event.memory && event.memory.address !== item.extra) ||
          (event.kind === "joincomplete" && (!event.joinedThreadId || threads.get(event.joinedThreadId) !== item.value))) return null;
      if (item.heap !== undefined || event.heap !== undefined) {
        if (!event.heap || !matchesRawHeap(item.kind, item.heap, item.tid, item.seq, event.heap)) return null;
      }
      if (!!event.provenance !== !!item.provenance || (event.provenance && item.provenance &&
          JSON.stringify(event.provenance) !== JSON.stringify(item.provenance))) return null;
      if (item.kind === "provenance") {
        const exact = ProvenanceWireRawRecordSchema.safeParse(rawValue);
        if (!exact.success || event.provenanceAnchor?.observationOrder !== exact.data.observationOrder) return null;
        const call = exact.data.scope === "0" ? null : `call-${item.tid}-${exact.data.scope}`;
        if (event.scopeContext ? event.scopeContext.rawScope !== exact.data.scope || event.scopeContext.rawParent !== exact.data.parent :
          event.callId !== call) return null;
      }
      if (!!event.atomic !== !!item.atomic || (event.atomic && item.atomic &&
          (event.atomic.expectedBefore !== item.atomic.expectedBefore || event.atomic.desired !== item.atomic.desired ||
           event.atomic.success !== item.atomic.success || event.atomic.weak !== item.atomic.weak ||
           event.atomic.successOrder !== item.atomic.successOrder || event.atomic.failureOrder !== item.atomic.failureOrder))) return null;
      if (!!event.rmw !== !!item.rmw || (event.rmw && item.rmw &&
          (event.rmw.operation !== item.rmw.operation || event.rmw.operand !== item.rmw.operand ||
           event.rmw.result !== item.rmw.result || event.rmw.order !== item.rmw.order))) return null;
      if (!!event.barrier !== !!item.barrier || (event.barrier && item.barrier &&
          (event.barrier.address !== item.barrier.address || event.barrier.participants !== item.barrier.participants ||
           event.barrier.status !== item.barrier.status || event.barrier.lifetime !== item.barrier.lifetime ||
           event.barrier.ordinal !== item.barrier.ordinal))) return null;
      if (!!event.comparison !== !!item.comparison || (event.comparison && item.comparison &&
          (event.comparison.predicate !== item.comparison.predicate || event.comparison.left !== item.comparison.left ||
           event.comparison.right !== item.comparison.right || event.comparison.widthBytes !== item.comparison.widthBytes ||
           event.comparison.result !== item.comparison.result))) return null;
      // The process leader supplies the provider receipt once, before application work
      if (item.libcThreadProvider !== undefined) {
        if (item.kind !== "threadstart" || item.pid !== item.tid || item.seq !== "1" ||
            item.observationOrder !== "1" || item.libcThreadProvider !== "glibc") return null;
        rootLibcProvider = true;
      }
      // The custody receipt adds synchronization providers to the root check
      if (item.cThreadCustodyProvider !== undefined) {
        if (item.kind !== "threadstart" || item.pid !== item.tid || item.seq !== "1" ||
            item.observationOrder !== "1" || item.libcThreadProvider !== "glibc" || item.cThreadCustodyProvider !== "glibc") return null;
        rootCThreadCustodyProvider = true;
      }
      seen.add(key);
      const thread = ordered.get(item.tid) ?? [];
      thread.push({ order: BigInt(item.observationOrder), event });
      ordered.set(item.tid, thread);
  }
  return seen.size === events.size && events.size === trace.bundle.events.length ? { rootLibcProvider, rootCThreadCustodyProvider } : null;
}

// Replay needs a verified local order, not a complete lock ownership history
export function journalReplayOrders(trace: ValidatedTrace, channels: RawCaptureChannels,
  records: readonly NativeObservation[]): ReadonlyMap<string, bigint> | null {
  const threads = new Set(trace.bundle.threads.map((thread) => thread.nativeId));
  if (threads.size !== trace.bundle.threads.length) return null;
  const ordered = new Map<string, Ordered[]>();
  // Only complete event rows can be matched to retained timeline events
  const source = channels.events.truncated
    ? channels.events.text.slice(0, channels.events.text.lastIndexOf("\n") + 1) : channels.events;
  if (!readEvents(trace, source, ordered)) return null;
  const invalid = new Set<string>();
  for (const [tid, entries] of ordered) {
    let sequence = 0n;
    for (const entry of entries) if ("event" in entry) {
      const next = BigInt(entry.event.sequence);
      if (next <= sequence) invalid.add(tid);
      sequence = next;
    }
  }
  const journalSequences = new Map<string, bigint>();
  for (const item of records) {
    if (item.pid !== trace.bundle.process.nativeId) return null;
    const sequence = BigInt(item.seq);
    if (sequence !== (journalSequences.get(item.tid) ?? 0n) + 1n) invalid.add(item.tid);
    journalSequences.set(item.tid, sequence);
    if (!item.observationOrder) { invalid.add(item.tid); continue; }
    const entries = ordered.get(item.tid) ?? [];
    entries.push({ order: BigInt(item.observationOrder), journal: item });
    ordered.set(item.tid, entries);
  }
  const result = new Map<string, bigint>();
  for (const [tid, entries] of ordered) {
    if (invalid.has(tid)) continue;
    entries.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0);
    let eventSequence = 0n;
    let journalSequence = 0n;
    let valid = true;
    for (const [position, entry] of entries.entries()) {
      // Require a complete local sequence before trusting its order
      if (entry.order !== BigInt(position + 1)) { valid = false; break; }
      if ("event" in entry) {
        const sequence = BigInt(entry.event.sequence);
        if (sequence <= eventSequence) { valid = false; break; }
        eventSequence = sequence;
      } else {
        const sequence = BigInt(entry.journal.seq);
        if (sequence !== journalSequence + 1n) { valid = false; break; }
        journalSequence = sequence;
      }
    }
    if (valid) for (const entry of entries) if ("event" in entry) result.set(entry.event.id, entry.order);
  }
  return result;
}

function buildContexts(trace: ValidatedTrace, channels: RawCaptureChannels, evidence?: NativeRecordingBundle): NativeAccessEvidence | null {
  const native = "envelope" in trace ? (trace as ValidatedNativeTrace).envelope : undefined;
  const attached = evidence?.rawChannels === channels ? evidence : native?.rawChannels === channels ? native : undefined;
  const scopeDropsOnly = onlyScopeStackDrops(trace, attached);
  if (channels.events.truncated || channels.native.truncated || !channels.native.text ||
      (!scopeDropsOnly && (trace.hasRepresentedEvidenceLoss || trace.bundle.coverage.memory?.status !== "enabled")) ||
      (scopeDropsOnly && trace.bundle.coverage.memory?.status !== "enabled" && trace.bundle.coverage.memory?.status !== "incomplete")) return null;
  const threads = new Set(trace.bundle.threads.map((thread) => thread.nativeId));
  if (threads.size !== trace.bundle.threads.length) return null;
  const ordered = new Map<string, Ordered[]>();
  const receipt = readEvents(trace, channels.events, ordered);
  if (!receipt) return null;
  const rows: NativeObservation[] = [];
  const nestedReleases = new Set<NativeObservation>();
  const journal = parseNativeObservations(channels.native, new Set(trace.bundle.siteMap.map((site) => site.id)), (item, state) => {
    rows.push(item);
    if (item.kind === "lock-release-start" && state.threads.get(`${item.pid}:${item.tid}`)?.release?.nested) {
      nestedReleases.add(item);
    }
  });
  if (!journal) return null;
  // An unfinished release can change another thread's held-lock context
  const uncertainLocks = new Set(journal.uncertainReleases);
  for (const key of unqualifiedPthreadMutexes(rows, attached)) uncertainLocks.add(key);
  for (const thread of journal.threads.values()) {
    if (thread.release) uncertainLocks.add(`${thread.pid}:${thread.release.lockId}`);
  }
  for (const item of rows) {
    if (!item.observationOrder || item.pid !== trace.bundle.process.nativeId || !threads.has(item.tid)) return null;
    // A known participant may have journal observations without timeline events
    const thread = ordered.get(item.tid) ?? [];
    thread.push({ order: BigInt(item.observationOrder), journal: item });
    ordered.set(item.tid, thread);
  }
  const result = new Map<string, readonly AccessLock[]>();
  const observationOrders = new Map<string, bigint>();
  let remainingLocks = maxRetainedLocks;
  for (const [tid, entries] of ordered) {
    entries.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0);
    const held = new Map<string, AccessLock>();
    const pending = new Set<string>();
    let uncertainHeld = 0;
    let snapshot: readonly AccessLock[] | null = emptyLocks;
    let eventSequence = 0n;
    let journalSequence = 0n;
    for (const [position, entry] of entries.entries()) {
      // Any missing observation can hide a lock operation, so context becomes unknown
      if (entry.order !== BigInt(position + 1)) return null;
      if ("event" in entry) {
        const sequence = BigInt(entry.event.sequence);
        if (sequence <= eventSequence) return null;
        eventSequence = sequence;
        observationOrders.set(entry.event.id, entry.order);
        if (entry.event.memory && pending.size === 0 && uncertainHeld === 0) {
          // Reuse the snapshot until ownership changes, and bound retained lock entries
          if (snapshot === null && held.size <= remainingLocks) {
            snapshot = Object.freeze([...held.values()]);
            remainingLocks -= held.size;
          }
          if (snapshot !== null) result.set(entry.event.id, snapshot);
        }
        continue;
      }
      const item = entry.journal;
      const sequence = BigInt(item.seq);
      if (sequence <= journalSequence) return null;
      journalSequence = sequence;
      if (!("lockId" in item)) continue;
      if (isLockAttempt(item.kind)) pending.add(`acquire:${item.lockId}`);
      if (item.kind === "lock-acquired" || item.kind === "lock-failed") pending.delete(`acquire:${item.lockId}`);
      if (item.kind === "lock-release-start") {
        pending.add(`release:${item.lockId}`);
        if (!nestedReleases.has(item) && held.delete(item.lockId)) {
          if (uncertainLocks.has(`${trace.bundle.process.nativeId}:${item.lockId}`)) uncertainHeld--;
          snapshot = held.size === 0 ? emptyLocks : null;
        }
      }
      if (item.kind === "lock-released" || item.kind === "lock-release-failed") pending.delete(`release:${item.lockId}`);
      if (item.kind !== "lock-acquired") continue;
      const lock = journal.locks.get(`${trace.bundle.process.nativeId}:${item.lockId}`);
      if (!lock || item.tid !== tid) return null;
      if (!held.has(item.lockId)) {
        held.set(item.lockId, { lockId: item.lockId, address: item.address, size: item.size, mode: lock.mode, acquisitionSite: item.site });
        if (uncertainLocks.has(`${trace.bundle.process.nativeId}:${item.lockId}`)) uncertainHeld++;
        snapshot = null;
      }
    }
  }
  return { ...receipt, contexts: result, observationOrders, uncertainLocks };
}

export function nativeAccessEvidence(trace: ValidatedTrace, channels: RawCaptureChannels | undefined,
  evidence?: NativeRecordingBundle): NativeAccessEvidence | null {
  if (!channels) return null;
  const attached = "envelope" in trace ? (trace as ValidatedNativeTrace).envelope : undefined;
  const stableEvidence = evidence ?? attached;
  if ((evidence && evidence !== attached) || (stableEvidence && (!Object.isFrozen(trace) || !Object.isFrozen(stableEvidence))) ||
      !Object.isFrozen(channels) || !Object.isFrozen(channels.events) || !Object.isFrozen(channels.native)) {
    return buildContexts(trace, channels, evidence);
  }
  let recordings = cached.get(trace);
  if (!recordings) { recordings = new WeakMap(); cached.set(trace, recordings); }
  if (!recordings.has(channels)) recordings.set(channels, buildContexts(trace, channels, evidence));
  return recordings.get(channels)!;
}

export function observationBoundary<T extends { readonly order: bigint }>(
  candidates: readonly T[], order: bigint, before: boolean): T | undefined {
  let low = 0;
  let high = candidates.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (candidates[middle]!.order < order) low = middle + 1;
    else high = middle;
  }
  const item = candidates[before ? low - 1 : low];
  return item && (before ? item.order < order : item.order > order) ? item : undefined;
}

export function accessLockContexts(trace: ValidatedTrace, channels: RawCaptureChannels | undefined,
  evidence?: NativeRecordingBundle): ReadonlyMap<string, readonly AccessLock[]> | null {
  const attached = "envelope" in trace ? (trace as ValidatedNativeTrace).envelope : undefined;
  const recording = evidence ?? attached;
  // Derived ownership requires the same qualified recording and retained channels
  if (processBoundaryCoverageGap(recording, trace) || recording?.rawChannels !== channels) return null;
  return nativeAccessEvidence(trace, channels, recording)?.contexts ?? null;
}
