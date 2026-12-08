// Resolves heap allocation lifetimes via vector clocks + direct heapaccess provenance
// Suppresses active mutex/barrier internal accesses only during their live lifetime
// Classifies memory accesses cleanly (keeping failed compare_exchange read-only)

import { clockPrecedes, type EventClock } from "../../native/coherence";
import type { NativeAccess } from "../../native/model";
import type { ValidatedTrace } from "../../../trace";
import { asProcessTimestampNs, pushMap, type ProcessTimestampNs } from "./clock-graph";
import type { SyncObjectRange } from "./sync-edges";

interface HeapSpan {
  readonly id: string;
  readonly base: bigint;
  readonly end: bigint;
  readonly allocTs: ProcessTimestampNs;
  readonly allocClock: EventClock;
  freeClock: EventClock | null;
}

interface HeapIndex {
  readonly byPage: ReadonlyMap<bigint, readonly HeapSpan[]>;
  readonly large: readonly HeapSpan[];
}

function overlapsActiveSyncObject(
  start: bigint,
  end: bigint,
  accessClock: EventClock,
  ranges: readonly SyncObjectRange[],
  clocks: ReadonlyMap<string, EventClock>,
): boolean {
  for (const range of ranges) {
    if (start >= range.end || range.start >= end) continue;
    const createClock = clocks.get(range.createNodeId);
    if (createClock && clockPrecedes(accessClock, createClock)) continue;
    const destroyClock = range.destroyNodeId ? clocks.get(range.destroyNodeId) : undefined;
    if (destroyClock && clockPrecedes(destroyClock, accessClock)) continue;
    return true;
  }
  return false;
}

function buildHeapIndex(
  trace: ValidatedTrace,
  clocks: ReadonlyMap<string, EventClock>,
): HeapIndex {
  const byAllocId = new Map<string, HeapSpan>();
  const byBaseAddress = new Map<bigint, HeapSpan[]>();
  const attemptInfo = new Map<string, { readonly allocId: string | null; readonly address: bigint; readonly clock: EventClock }>();
  const byPage = new Map<bigint, HeapSpan[]>();
  const large: HeapSpan[] = [];

  // Pass 1: index all allocations and free attempts regardless of cross-thread timestamp ties
  for (const event of trace.orderedEvents) {
    const clock = clocks.get(event.id);
    if (!clock) continue;
    if (event.kind === "heapallocate" && event.heap && "size" in event.heap) {
      const base = BigInt(event.heap.address);
      const size = BigInt(event.heap.size);
      if (base === 0n || size === 0n) continue;
      const end = base + size;
      const span: HeapSpan = {
        id: event.heap.allocationId,
        base,
        end,
        allocTs: asProcessTimestampNs(event.timestampNs),
        allocClock: clock,
        freeClock: null,
      };
      byAllocId.set(span.id, span);
      pushMap(byBaseAddress, base, span);
      const firstPage = base >> 12n;
      const lastPage = (end - 1n) >> 12n;
      if (lastPage - firstPage <= 256n) {
        for (let p = firstPage; p <= lastPage; p++) pushMap(byPage, p, span);
      } else {
        large.push(span);
      }
    } else if (event.kind === "heapfreeattempt" && event.heap && "allocator" in event.heap) {
      attemptInfo.set(event.id, {
        allocId: event.heap.allocationId ?? null,
        address: BigInt(event.heap.address),
        clock,
      });
    }
  }

  // Pass 2: attach completed releases (both provenance-tracked and opaque address-matched)
  for (const event of trace.orderedEvents) {
    if (event.kind !== "heapfreecomplete" || !event.heap || !("attemptId" in event.heap)) continue;
    if (event.heap.released === false) continue;
    const clock = clocks.get(event.id);
    if (!clock) continue;
    const attempt = attemptInfo.get(event.heap.attemptId);
    if (!attempt) continue;
    let span: HeapSpan | undefined;
    if (attempt.allocId) {
      span = byAllocId.get(attempt.allocId);
    } else if (attempt.address !== 0n) {
      const candidates = (byBaseAddress.get(attempt.address) ?? []).filter(
        (candidate) => candidate.freeClock === null && !clockPrecedes(attempt.clock, candidate.allocClock),
      );
      if (candidates.length === 1) span = candidates[0];
    }
    if (span && span.freeClock === null) {
      span.freeClock = clock;
    }
  }
  return { byPage, large };
}

function spanIsLater(candidate: HeapSpan, current: HeapSpan): boolean {
  if (clockPrecedes(current.allocClock, candidate.allocClock)) return true;
  if (clockPrecedes(candidate.allocClock, current.allocClock)) return false;
  return candidate.allocTs > current.allocTs;
}

function resolveStorage(
  start: bigint,
  end: bigint,
  accessClock: EventClock,
  heapIndex: HeapIndex,
): string {
  const firstPage = start >> 12n;
  const lastPage = (end - 1n) >> 12n;
  const best: { provenLive: HeapSpan | null; concurrentLive: HeapSpan | null; freed: HeapSpan | null } = {
    provenLive: null,
    concurrentLive: null,
    freed: null,
  };
  const inspect = (spans: readonly HeapSpan[]): void => {
    for (const span of spans) {
      if (span.base >= end || start >= span.end) continue;
      if (clockPrecedes(accessClock, span.allocClock)) continue;
      const freedBefore = span.freeClock !== null && clockPrecedes(span.freeClock, accessClock);
      if (!freedBefore) {
        if (clockPrecedes(span.allocClock, accessClock)) {
          if (!best.provenLive || spanIsLater(span, best.provenLive)) best.provenLive = span;
        } else if (!best.concurrentLive || spanIsLater(span, best.concurrentLive)) {
          best.concurrentLive = span;
        }
      } else if (!best.freed || spanIsLater(span, best.freed)) {
        best.freed = span;
      }
    }
  };
  for (let p = firstPage; p <= lastPage; p++) {
    const spans = heapIndex.byPage.get(p);
    if (spans) inspect(spans);
  }
  if (heapIndex.large.length > 0) inspect(heapIndex.large);
  if (best.provenLive) return `heap:${best.provenLive.id}`;
  if (best.concurrentLive) return `heap:${best.concurrentLive.id}`;
  if (best.freed) return `heap:${best.freed.id}`;
  return "mem";
}

export function collectRuntimeAccesses(
  trace: ValidatedTrace,
  clocks: ReadonlyMap<string, EventClock>,
  syncObjectRanges: readonly SyncObjectRange[],
  prefixCutoffNs: ProcessTimestampNs | null,
): NativeAccess[] {
  const heapByPage = buildHeapIndex(trace, clocks);
  const directHeapAllocByAccess = new Map<string, { readonly address: string; readonly widthBytes: number; readonly allocationId: string }>();
  for (const event of trace.orderedEvents) {
    if (event.kind === "heapaccess" && event.heap && "widthBytes" in event.heap && event.heap.allocationId) {
      const nextSeq = (BigInt(event.sequence) + 1n).toString();
      directHeapAllocByAccess.set(`${event.threadId}:${nextSeq}`, {
        address: event.heap.address,
        widthBytes: event.heap.widthBytes,
        allocationId: event.heap.allocationId,
      });
    }
  }

  const accesses: NativeAccess[] = [];
  for (const event of trace.orderedEvents) {
    if (!event.memory || !event.siteId) continue;
    if (event.kind !== "valueread" && event.kind !== "valuewrite" &&
        event.kind !== "atomicrmw" && event.kind !== "atomiccompareexchange") continue;
    const accessClock = clocks.get(event.id);
    if (!accessClock) continue;
    if (prefixCutoffNs !== null && asProcessTimestampNs(event.timestampNs) > prefixCutoffNs) continue;
    const start = BigInt(event.memory.address);
    const width = event.memory.widthBytes;
    if (start === 0n || width <= 0) continue;
    const end = start + BigInt(width);
    if (overlapsActiveSyncObject(start, end, accessClock, syncObjectRanges, clocks)) continue;
    const directHeap = directHeapAllocByAccess.get(`${event.threadId}:${event.sequence}`);
    const storage = directHeap && directHeap.address === event.memory.address && directHeap.widthBytes === width
      ? `heap:${directHeap.allocationId}`
      : resolveStorage(start, end, accessClock, heapByPage);
    const mode: NativeAccess["mode"] = event.kind === "valueread" ? "read"
      : event.kind === "valuewrite" ? "write"
      : event.kind === "atomiccompareexchange" && event.atomic && !event.atomic.success ? "read"
      : "read-write";
    const atomicity: NativeAccess["atomicity"] = event.memory.atomicity === "atomic" ? "atomic" : "non-atomic";
    accesses.push({
      kind: "access",
      id: event.id,
      thread: event.threadId,
      sequence: event.sequence,
      address: event.memory.address,
      width,
      storage,
      mode,
      atomicity,
      order: event.memory.order ?? null,
      readFrom: null,
      site: event.siteId,
    });
  }
  return accesses;
}
