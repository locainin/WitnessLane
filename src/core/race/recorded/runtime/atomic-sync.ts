// Infers synchronization between release and acquire operations or fences from recorded reads
// Fails closed on mixed-size atomics, ambiguous writers, uneliminated initial values, release sequences, and cycles

import { HB_ATOMIC_FIXPOINT_ROUNDS, HB_MAX_ATOMIC_CHECKS, HB_MAX_ATOMIC_EDGES } from "../../../limits";
import { clockPrecedes, type EventClock } from "../../native/coherence";
import type { TraceEvent, ValidatedTrace } from "../../../trace";
import { addEdge, computeClocks, pushMap } from "./clock-graph";

const MAX_ATOMIC_EDGES = HB_MAX_ATOMIC_EDGES;
const MAX_ATOMIC_CHECKS = HB_MAX_ATOMIC_CHECKS;

const RELEASE_ORDERS = new Set(["release", "acq-rel", "seq-cst"]);
const ACQUIRE_ORDERS = new Set(["acquire", "acq-rel", "seq-cst"]);

interface AtomicWrite {
  readonly id: string;
  readonly thread: string;
  readonly address: string;
  readonly width: number;
  readonly value: string;
  readonly isAtomic: boolean;
  readonly releaseId: string | undefined;
  readonly isRmw: boolean;
  readonly isAcquire: boolean;
}

interface AtomicAcquire {
  readonly acquireId: string;
  readonly id: string;
  readonly thread: string;
  readonly address: string;
  readonly width: number;
  readonly value: string;
}

interface LocationWriteIndex {
  readonly byValue: Map<string, AtomicWrite[]>;
  readonly byThread: Map<string, { write: AtomicWrite; clock: EventClock }[]>;
  readonly releasesByThread: Map<string, { write: AtomicWrite; clock: EventClock }[]>;
}

// A fence synchronizes through an atomic operation, never through its timestamp.
// Walk each thread in reverse program order to bind reads to the next acquire fence
function acquireFences(events: readonly TraceEvent[]): Map<string, string> {
  const next = new Map<string, string>();
  const targets = new Map<string, string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.fenceOrder && ACQUIRE_ORDERS.has(event.fenceOrder)) next.set(event.threadId, event.id);
    if (event.memory?.atomicity !== "atomic" || event.kind === "valuewrite") continue;
    const target = next.get(event.threadId);
    if (target) targets.set(event.id, target);
  }
  return targets;
}

function classifyMemorySync(event: TraceEvent, releaseFence?: string, acquireFence?: string): {
  write?: AtomicWrite;
  acquire?: AtomicAcquire;
} {
  if (!event.memory || event.value === null) return {};
  const { address, widthBytes: width, atomicity } = event.memory;
  const { id, threadId: thread, value, atomic, rmw } = event;
  const isAtomic = atomicity === "atomic";
  const order = atomic ? (atomic.success ? atomic.successOrder : atomic.failureOrder) : rmw?.order ?? event.memory.order;
  const isAcquire = isAtomic && !!order && ACQUIRE_ORDERS.has(order);
  // Keep the real load/store IDs for coherence. Only the synchronization edge
  // moves to the fence so that intervening ordinary accesses remain unordered
  const releaseId = isAtomic && order && RELEASE_ORDERS.has(order) ? id : isAtomic ? releaseFence : undefined;
  const acquireId = isAcquire ? id : isAtomic ? acquireFence : undefined;
  const location = { id, thread, address, width };
  const written = event.kind === "valuewrite" ? value : rmw?.result ?? (atomic?.success ? atomic.desired : undefined);
  return {
    ...(written !== undefined ? { write: { ...location, value: written, isAtomic, releaseId,
      isRmw: !!rmw || !!atomic, isAcquire } } : {}),
    ...(acquireId && event.kind !== "valuewrite" ? { acquire: { ...location, value, acquireId } } : {}),
  };
}

function latestWriteBefore(
  list: readonly { write: AtomicWrite; clock: EventClock }[],
  target: EventClock,
  excludeId: string,
): { write: AtomicWrite; clock: EventClock } | null {
  if (!list.length) return null;
  const thread = list[0]!.clock.thread;
  const limit = target.counters[thread]!;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.clock.counters[thread]! <= limit) lo = mid + 1;
    else hi = mid;
  }
  for (let pos = lo - 1; pos >= 0; pos--) {
    if (list[pos]!.write.id !== excludeId) return list[pos]!;
  }
  return null;
}

export function inferAtomicSyncEdges(
  trace: ValidatedTrace,
  baseClocks: ReadonlyMap<string, EventClock>,
  eventsPrefixTruncated: boolean,
): readonly [string, string][] | null {
  const writeIndexByLocation = new Map<string, LocationWriteIndex>();
  const atomicRanges = new Map<string, { start: bigint; end: bigint }>();
  const acquires: AtomicAcquire[] = [];
  const releases = new Map<string, string>();
  const targets = acquireFences(trace.orderedEvents);

  for (const event of trace.orderedEvents) {
    const evClock = baseClocks.get(event.id);
    if (event.fenceOrder) {
      if (!evClock || eventsPrefixTruncated) return null;
      if (RELEASE_ORDERS.has(event.fenceOrder)) releases.set(event.threadId, event.id);
      continue;
    }
    if (!evClock) continue;
    if (event.memory) {
      if (event.memory.atomicity === "unknown") return null;
      if (event.memory.atomicity === "atomic") {
        const key = `${event.memory.address}:${event.memory.widthBytes}`;
        if (!atomicRanges.has(key)) {
          const start = BigInt(event.memory.address);
          const end = start + BigInt(event.memory.widthBytes);
          for (const existing of atomicRanges.values()) {
            if (start < existing.end && existing.start < end) return null;
          }
          atomicRanges.set(key, { start, end });
        }
      }
    }
    const classified = classifyMemorySync(event, releases.get(event.threadId), targets.get(event.id));
    if (classified.write) {
      const w = classified.write;
      const locKey = `${w.address}:${w.width}`;
      let idx = writeIndexByLocation.get(locKey);
      if (!idx) {
        idx = { byValue: new Map(), byThread: new Map(), releasesByThread: new Map() };
        writeIndexByLocation.set(locKey, idx);
      }
      pushMap(idx.byValue, w.value, w);
      pushMap(idx.byThread, w.thread, { write: w, clock: evClock });
      if (w.releaseId) pushMap(idx.releasesByThread, w.thread, { write: w, clock: evClock });
    }
    if (classified.acquire) acquires.push(classified.acquire);
  }
  if (eventsPrefixTruncated && acquires.length > 0) return null;

  for (const idx of writeIndexByLocation.values()) {
    for (const list of idx.byThread.values()) {
      list.sort((a, b) => a.clock.counters[a.clock.thread]! - b.clock.counters[b.clock.thread]!);
    }
    for (const list of idx.releasesByThread.values()) {
      list.sort((a, b) => a.clock.counters[a.clock.thread]! - b.clock.counters[b.clock.thread]!);
    }
  }

  const atomicEdges: [string, string][] = [];
  let atomicChecks = 0;
  for (const acq of acquires) {
    const idx = writeIndexByLocation.get(`${acq.address}:${acq.width}`);
    if (!idx) continue;
    const matchingByValue = idx.byValue.get(acq.value);
    if (!matchingByValue?.length) continue;
    const acqClock = baseClocks.get(acq.id);
    if (!acqClock) continue;

    const latestBeforeAcq: { write: AtomicWrite; clock: EventClock }[] = [];
    for (const thrList of idx.byThread.values()) {
      const latest = latestWriteBefore(thrList, acqClock, acq.id);
      if (latest) latestBeforeAcq.push(latest);
    }

    const viableMatches: AtomicWrite[] = [];
    for (const w of matchingByValue) {
      if (++atomicChecks > MAX_ATOMIC_CHECKS) return null;
      if (w.id === acq.id) continue;
      const wClock = baseClocks.get(w.id);
      if (!wClock || clockPrecedes(acqClock, wClock)) continue;
      let overwritten = false;
      for (const latest of latestBeforeAcq) {
        if (++atomicChecks > MAX_ATOMIC_CHECKS) return null;
        if (latest.write.id !== w.id && clockPrecedes(wClock, latest.clock)) {
          overwritten = true;
          break;
        }
      }
      if (!overwritten) viableMatches.push(w);
    }

    const crossThreadReleases = viableMatches.filter((w) => w.thread !== acq.thread && w.releaseId);
    const crossThreadNonReleases = viableMatches.filter((w) => w.thread !== acq.thread && !w.releaseId);
    const sameThreadMatches = viableMatches.filter((w) => w.thread === acq.thread);

    if (crossThreadReleases.length === 0) {
      // Unmodeled C11/C++20 release sequence — cross-thread atomic non-release writes or same-thread
      // non-acquire RMWs that could extend a cross-thread release sequence without already synchronizing
      const candidateSeqWrites = [
        ...crossThreadNonReleases,
        ...sameThreadMatches.filter((w) => w.isRmw && !w.isAcquire),
      ];
      const possibleReleaseSeq = candidateSeqWrites.some((w) => {
        if (!w.isAtomic) return false;
        const wClock = baseClocks.get(w.id)!;
        for (const [relThread, relList] of idx.releasesByThread) {
          if (relThread === acq.thread || !relList.length) continue;
          for (const rel of relList) {
            if (++atomicChecks > MAX_ATOMIC_CHECKS) return true;
            if (rel.write.id !== w.id && !clockPrecedes(wClock, rel.clock)) return true;
          }
        }
        return false;
      });
      if (possibleReleaseSeq) return null;
      continue;
    }

    // Fail closed if multiple writes, same-thread/non-release writes, or an uneliminated initial value
    // (no recorded write causally preceding acq) compete with this release
    if (crossThreadReleases.length > 1 ||
        sameThreadMatches.length > 0 ||
        crossThreadNonReleases.length > 0 ||
        latestBeforeAcq.length === 0) {
      return null;
    }
    if (atomicEdges.length >= MAX_ATOMIC_EDGES) return null;
    atomicEdges.push([crossThreadReleases[0]!.releaseId!, acq.acquireId]);
  }
  return atomicEdges;
}

export type AtomicFixpointResult =
  | { readonly kind: "converged"; readonly clocks: Map<string, EventClock>; readonly edges: readonly [string, string][] }
  | { readonly kind: "exhausted"; readonly clocks: Map<string, EventClock>; readonly edges: readonly [string, string][] }
  | { readonly kind: "inconsistent" }
  | { readonly kind: "unavailable" };

// Iterates sound atomic release -> acquire inference to an explicit fixed point
// Never treats reaching HB_ATOMIC_FIXPOINT_ROUNDS with new edges as converged
export function runAtomicSyncFixpoint(
  trace: ValidatedTrace,
  nodes: ReadonlyMap<string, { readonly thread: string }>,
  threadIndex: ReadonlyMap<string, number>,
  edges: Map<string, Set<string>>,
  eventsPrefixTruncated: boolean,
  maxRounds: number = HB_ATOMIC_FIXPOINT_ROUNDS,
): AtomicFixpointResult {
  let clocks = computeClocks(nodes, threadIndex, edges);
  if (!clocks) return { kind: "inconsistent" };
  const inferred = new Set<string>();
  const addedEdges: [string, string][] = [];
  for (let round = 0; round < maxRounds; round++) {
    const atomicEdges = inferAtomicSyncEdges(trace, clocks, eventsPrefixTruncated);
    if (!atomicEdges) return { kind: "unavailable" };
    let added = 0;
    for (const [src, dst] of atomicEdges) {
      if (!nodes.has(src) || !nodes.has(dst) || src === dst) continue;
      const key = `${src}->${dst}`;
      if (inferred.has(key)) continue;
      inferred.add(key);
      addEdge(edges, src, dst);
      addedEdges.push([src, dst]);
      added++;
    }
    if (added === 0) return { kind: "converged", clocks, edges: addedEdges };
    const updated = computeClocks(nodes, threadIndex, edges);
    if (!updated) return { kind: "inconsistent" };
    clocks = updated;
  }
  // Final verification pass: distinguish exact convergence on the last round from budget exhaustion
  const verify = inferAtomicSyncEdges(trace, clocks, eventsPrefixTruncated);
  if (!verify) return { kind: "unavailable" };
  for (const [src, dst] of verify) {
    if (!nodes.has(src) || !nodes.has(dst) || src === dst) continue;
    if (!inferred.has(`${src}->${dst}`)) {
      return { kind: "exhausted", clocks, edges: addedEdges };
    }
  }
  return { kind: "converged", clocks, edges: addedEdges };
}
