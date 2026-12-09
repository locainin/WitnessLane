// Infers sound atomic release -> acquire synchronizes-with edges from recorded observations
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
  readonly isRelease: boolean;
  readonly isRmw: boolean;
  readonly isAcquire: boolean;
}

interface AtomicAcquire {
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

function classifyMemorySync(event: TraceEvent): {
  write?: AtomicWrite;
  acquire?: AtomicAcquire;
} {
  if (!event.memory) return {};
  const address = event.memory.address;
  const width = event.memory.widthBytes;
  const out: {
    write?: AtomicWrite;
    acquire?: AtomicAcquire;
  } = {};

  if (event.kind === "valuewrite" && event.value !== null) {
    const isAtomic = event.memory.atomicity === "atomic";
    const isRelease = isAtomic && !!event.memory.order && RELEASE_ORDERS.has(event.memory.order);
    out.write = { id: event.id, thread: event.threadId, address, width, value: event.value, isAtomic, isRelease, isRmw: false, isAcquire: false };
  } else if (event.kind === "valueread" && event.value !== null) {
    if (event.memory.atomicity === "atomic" && event.memory.order && ACQUIRE_ORDERS.has(event.memory.order)) {
      out.acquire = { id: event.id, thread: event.threadId, address, width, value: event.value };
    }
  } else if (event.kind === "atomicrmw" && event.rmw) {
    const isAcquire = ACQUIRE_ORDERS.has(event.rmw.order);
    out.write = {
      id: event.id,
      thread: event.threadId,
      address,
      width,
      value: event.rmw.result,
      isAtomic: true,
      isRelease: RELEASE_ORDERS.has(event.rmw.order),
      isRmw: true,
      isAcquire,
    };
    if (event.value !== null && isAcquire) {
      out.acquire = { id: event.id, thread: event.threadId, address, width, value: event.value };
    }
  } else if (event.kind === "atomiccompareexchange" && event.atomic) {
    const loadOrder = event.atomic.success ? event.atomic.successOrder : event.atomic.failureOrder;
    const isAcquire = ACQUIRE_ORDERS.has(loadOrder);
    if (event.atomic.success) {
      out.write = {
        id: event.id,
        thread: event.threadId,
        address,
        width,
        value: event.atomic.desired,
        isAtomic: true,
        isRelease: RELEASE_ORDERS.has(event.atomic.successOrder),
        isRmw: true,
        isAcquire,
      };
    }
    if (event.value !== null && isAcquire) {
      out.acquire = { id: event.id, thread: event.threadId, address, width, value: event.value };
    }
  }
  return out;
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

  for (const event of trace.orderedEvents) {
    const evClock = baseClocks.get(event.id);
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
    const classified = classifyMemorySync(event);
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
      if (w.isRelease) pushMap(idx.releasesByThread, w.thread, { write: w, clock: evClock });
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

    const crossThreadReleases = viableMatches.filter((w) => w.thread !== acq.thread && w.isRelease);
    const crossThreadNonReleases = viableMatches.filter((w) => w.thread !== acq.thread && !w.isRelease);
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
    atomicEdges.push([crossThreadReleases[0]!.id, acq.id]);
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
