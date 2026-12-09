// Builds ordering only from qualified thread segments and synchronization edges
// Rejects duplicate identities and contradictory causal histories
// Bounds each search and returns its concrete evidence path

import { HB_BFS_BUDGET, HEAP_MAX_VECTOR_CLOCK_CHAINS } from "../limits";
import type { HeapEvidence, HeapEvent } from "./evidence";
import { nativeRangeFits } from "../trace/memory-access";

interface Edge { readonly to: string; readonly evidence: readonly string[] }
export const maximumHeapOrderingWork = HB_BFS_BUDGET;
interface HeapClocks {
  readonly width: number;
  readonly nodeIndex: ReadonlyMap<string, number>;
  readonly coord: ReadonlyMap<string, { readonly chain: number; readonly tick: number }>;
  readonly clocks: Uint32Array;
}
const maxHeapVectorClockChains = HEAP_MAX_VECTOR_CLOCK_CHAINS;

export interface HeapOrder {
  readonly events: ReadonlyMap<string, HeapEvent>;
  readonly allocations: ReadonlyMap<string, Extract<HeapEvent, { kind: "heapallocate" }>>;
  readonly edges: ReadonlyMap<string, readonly Edge[]>;
  readonly ranks: ReadonlyMap<string, number>;
  readonly nextInSegment: ReadonlyMap<string, string>;
  readonly clocks: HeapClocks | null;
  readonly validationGap: { readonly generations: ReadonlySet<string>; readonly firstEventId: string; readonly lastEventId: string } | null;
}
type Prepared = { readonly status: "ready"; readonly order: HeapOrder; readonly topological: readonly string[] } |
  { readonly status: "invalid"; readonly reason: string };

export function prepareHeapOrder(input: HeapEvidence): Prepared {
  const events = new Map<string, HeapEvent>();
  const allocations = new Map<string, Extract<HeapEvent, { kind: "heapallocate" }>>();
  const threads = new Map<string, HeapEvent[]>();
  const edges = new Map<string, Edge[]>();
  const predecessors = new Map<string, string[]>();
  const destinations = new Map<string, Set<string>>();
  const incoming = new Map<string, number>();
  const add = (before: string, after: string, evidence: readonly string[]): void => {
    const entries = edges.get(before) ?? [];
    const seen = destinations.get(before) ?? new Set<string>();
    if (!seen.has(after)) {
      seen.add(after);
      destinations.set(before, seen);
      entries.push({ to: after, evidence });
      edges.set(before, entries);
      const parents = predecessors.get(after) ?? [];
      parents.push(before);
      predecessors.set(after, parents);
      incoming.set(after, (incoming.get(after) ?? 0) + 1);
    }
  };
  for (const event of input.events) {
    if (events.has(event.id)) return { status: "invalid", reason: "Heap event identities are duplicated." };
    events.set(event.id, event);
    incoming.set(event.id, 0);
    if ((event.kind === "heapallocate" || event.kind === "heapfreeattempt") &&
        event.heap.allocator === "rust-global" && event.heap.layout) {
      const size = BigInt(event.heap.layout.size);
      const alignment = BigInt(event.heap.layout.alignment);
      // Rust requires the rounded layout size to fit a signed pointer-sized integer
      if (((size + alignment - 1n) / alignment) * alignment > 9223372036854775807n) {
        return { status: "invalid", reason: "A Rust allocation layout exceeds the supported size." };
      }
    }
    if (event.kind === "heapallocate") {
      if (event.heap.address === "0" || allocations.has(event.heap.allocationId) ||
          !nativeRangeFits(event.heap.address, event.heap.size) ||
          (event.heap.layout && (event.heap.layout.size !== event.heap.size ||
            BigInt(event.heap.address) % BigInt(event.heap.layout.alignment) !== 0n))) {
        return { status: "invalid", reason: "Allocation identity, range, or layout is contradictory." };
      }
      allocations.set(event.heap.allocationId, event);
    }
    if (event.kind === "heapaccess" && !nativeRangeFits(event.heap.address, event.heap.widthBytes)) {
      return { status: "invalid", reason: "An access range exceeds the address space." };
    }
    if (event.kind === "heapfreeattempt" && event.heap.provenance &&
        (event.heap.allocationId !== null || event.heap.address === "0")) {
      return { status: "invalid", reason: "Pointer provenance is contradictory." };
    }
    if (event.kind === "heapfreeattempt" && event.heap.reason &&
        (event.heap.operation !== "realloc" || event.heap.allocationId !== null || event.heap.allocator !== null ||
         event.heap.provenance !== undefined || event.heap.layout)) {
      return { status: "invalid", reason: "An unqualified reallocation has contradictory provenance." };
    }
    const entries = threads.get(event.threadId) ?? [];
    entries.push(event);
    threads.set(event.threadId, entries);
  }
  // A known generation cannot be observed before its allocation in the same intact segment
  for (const event of input.events) {
    if ((event.kind !== "heapaccess" && event.kind !== "heapfreeattempt") || !event.heap.allocationId) continue;
    const allocation = allocations.get(event.heap.allocationId);
    if (allocation && allocation.threadId === event.threadId && allocation.segment === event.segment &&
        BigInt(event.sequence) < BigInt(allocation.sequence)) {
      return { status: "invalid", reason: "A heap operation precedes its allocation in the same thread segment." };
    }
  }
  const nextInSegment = new Map<string, string>();
  const chains = new Map<string, number>();
  const coord = new Map<string, { readonly chain: number; readonly tick: number }>();
  for (const entries of threads.values()) {
    entries.sort((a, b) => a.sequence.length !== b.sequence.length ? a.sequence.length - b.sequence.length
      : a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0);
    const retired = new Set<string>();
    const chainTicks = new Map<number, number>();
    for (let index = 0; index < entries.length; index++) {
      const current = entries[index]!;
      const chainKey = `${current.threadId}\0${current.segment}`;
      let chain = chains.get(chainKey);
      if (chain === undefined) {
        chain = chains.size;
        chains.set(chainKey, chain);
      }
      const tick = (chainTicks.get(chain) ?? 0) + 1;
      chainTicks.set(chain, tick);
      coord.set(current.id, { chain, tick });
      if (index === 0) continue;
      const previous = entries[index - 1]!;
      if (previous.sequence === current.sequence) return { status: "invalid", reason: "Thread sequence numbers are duplicated." };
      if (previous.segment === current.segment) {
        add(previous.id, current.id, [previous.id, current.id]);
        nextInSegment.set(previous.id, current.id);
      } else {
        retired.add(previous.segment);
        if (retired.has(current.segment)) return { status: "invalid", reason: "A thread segment was reused." };
      }
    }
  }
  for (const edge of input.edges) {
    if (!events.has(edge.beforeId) || !events.has(edge.afterId) || edge.beforeId === edge.afterId) {
      return { status: "invalid", reason: "An ordering relation has an invalid endpoint." };
    }
    add(edge.beforeId, edge.afterId, edge.evidence);
  }
  const queue = [...incoming].flatMap(([id, count]) => count === 0 ? [id] : []);
  const ranks = new Map<string, number>();
  let cursor = 0;
  while (cursor < queue.length) {
    const current = queue[cursor++]!;
    ranks.set(current, cursor);
    for (const edge of edges.get(current) ?? []) {
      const count = incoming.get(edge.to)! - 1;
      incoming.set(edge.to, count);
      if (count === 0) queue.push(edge.to);
    }
  }
  if (queue.length !== events.size) return { status: "invalid", reason: "Heap ordering relations contain a cycle." };
  let heapClocks: HeapClocks | null = null;
  if (chains.size > 0 && chains.size <= maxHeapVectorClockChains) {
    const width = chains.size;
    const nodeIndex = new Map<string, number>();
    for (let i = 0; i < queue.length; i++) nodeIndex.set(queue[i]!, i);
    const clocks = new Uint32Array(queue.length * width);
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i]!;
      const c = coord.get(id)!;
      const offset = i * width;
      if (c.tick > clocks[offset + c.chain]!) clocks[offset + c.chain] = c.tick;
      const out = edges.get(id);
      if (!out) continue;
      for (let j = 0; j < out.length; j++) {
        const toOffset = nodeIndex.get(out[j]!.to)! * width;
        for (let k = 0; k < width; k++) {
          const val = clocks[offset + k]!;
          if (val > clocks[toOffset + k]!) clocks[toOffset + k] = val;
        }
      }
    }
    heapClocks = { width, nodeIndex, coord, clocks };
  }
  // Only a topologically earlier operation can possibly be an ancestor of its allocation
  const candidates = new Map<string, Set<string>>();
  for (const event of input.events) {
    if ((event.kind !== "heapaccess" && event.kind !== "heapfreeattempt") || !event.heap.allocationId) continue;
    const allocation = allocations.get(event.heap.allocationId);
    if (!allocation) continue;
    // A direct relation is conclusive even when longer searches reach their budget
    if (destinations.get(event.id)?.has(allocation.id)) {
      return { status: "invalid", reason: "A heap operation precedes its allocation in the observed order." };
    }
    if (ranks.get(event.id)! >= ranks.get(allocation.id)!) continue;
    if (heapClocks) {
      const from = heapClocks.coord.get(event.id)!;
      const toIdx = heapClocks.nodeIndex.get(allocation.id)!;
      if (heapClocks.clocks[toIdx * heapClocks.width + from.chain]! >= from.tick) {
        return { status: "invalid", reason: "A heap operation precedes its allocation in the observed order." };
      }
      continue;
    }
    const entries = candidates.get(event.heap.allocationId) ?? new Set<string>();
    entries.add(event.id);
    candidates.set(event.heap.allocationId, entries);
  }
  const unverified = new Set<string>();
  let firstEventId: string | null = null;
  let lastEventId: string | null = null;
  let work = maximumHeapOrderingWork;
  for (const [id, operations] of candidates) {
    const allocation = allocations.get(id)!;
    let minOpRank = Infinity;
    for (const opId of operations) {
      const r = ranks.get(opId)!;
      if (r < minOpRank) minOpRank = r;
    }
    const pending = [allocation.id];
    const seen = new Set(pending);
    let position = 0;
    while (position < pending.length && work >= 0) {
      if (--work < 0) break;
      for (const before of predecessors.get(pending[position++]!) ?? []) {
        if (--work < 0) break;
        if (operations.has(before)) return { status: "invalid", reason: "A heap operation precedes its allocation in the observed order." };
        if (!seen.has(before) && ranks.get(before)! >= minOpRank) { seen.add(before); pending.push(before); }
      }
    }
    if (work < 0) {
      unverified.add(id);
      for (const eventId of operations) { firstEventId ??= eventId; lastEventId = eventId; }
    }
  }
  const validationGap = firstEventId && lastEventId ? { generations: unverified, firstEventId, lastEventId } : null;
  return { status: "ready", order: { events, allocations, edges, ranks, nextInSegment, clocks: heapClocks, validationGap }, topological: queue };
}

// False means the same segment proves the reverse order; null needs a graph search
export function heapThreadPath(order: HeapOrder, before: string, after: string): readonly string[] | false | null {
  const first = order.events.get(before);
  const last = order.events.get(after);
  // One validated thread segment is a continuous ordering path without a graph search
  if (first && last && first.threadId === last.threadId && first.segment === last.segment) {
    if (BigInt(first.sequence) > BigInt(last.sequence)) return false;
    return before === after ? [before] : [before, after];
  }
  return null;
}

export function heapReaches(order: HeapOrder, before: string, after: string, budget: { remaining: number }): boolean {
  if (--budget.remaining < 0) return false;
  const local = heapThreadPath(order, before, after);
  if (local !== null) return local !== false;
  const startRank = order.ranks.get(before);
  const targetRank = order.ranks.get(after);
  if (startRank === undefined || targetRank === undefined || startRank > targetRank) return false;
  if (order.clocks) {
    const from = order.clocks.coord.get(before);
    const toIdx = order.clocks.nodeIndex.get(after);
    return !!from && toIdx !== undefined && order.clocks.clocks[toIdx * order.clocks.width + from.chain]! >= from.tick;
  }
  return heapPath(order, before, after, budget) !== null;
}

export function heapPath(order: HeapOrder, before: string, after: string, budget: { remaining: number }): readonly string[] | null {
  if (--budget.remaining < 0) return null;
  const local = heapThreadPath(order, before, after);
  if (local !== null) return local === false ? null : local;
  const startRank = order.ranks.get(before);
  const targetRank = order.ranks.get(after);
  if (startRank === undefined || targetRank === undefined || startRank > targetRank) return null;
  if (order.clocks) {
    const from = order.clocks.coord.get(before);
    const toIdx = order.clocks.nodeIndex.get(after);
    if (!from || toIdx === undefined || order.clocks.clocks[toIdx * order.clocks.width + from.chain]! < from.tick) {
      return null;
    }
  }
  const queue = [before];
  const seen = new Set(queue);
  const parents = new Map<string, { readonly from: string; readonly evidence: readonly string[] }>();
  let cursor = 0;
  while (cursor < queue.length && !seen.has(after)) {
    if (--budget.remaining < 0) return null;
    for (const edge of order.edges.get(queue[cursor]!) ?? []) {
      if (--budget.remaining < 0) return null;
      if (seen.has(edge.to)) continue;
      const edgeRank = order.ranks.get(edge.to);
      if (edgeRank === undefined || edgeRank > targetRank) continue;
      seen.add(edge.to);
      parents.set(edge.to, { from: queue[cursor]!, evidence: edge.evidence });
      queue.push(edge.to);
    }
    cursor++;
  }
  if (!seen.has(after)) return null;
  const path: string[] = [after];
  for (let current = after; current !== before;) {
    const previous = parents.get(current);
    if (!previous) return null;
    path.push(...[...previous.evidence].reverse());
    current = previous.from;
  }
  path.push(before);
  return [...new Set(path.reverse())];
}
