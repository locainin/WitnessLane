// Counts numerical access overlaps with a proven synchronization path
// Missing ordering evidence leaves the remaining pairs unassessed

import { HB_MAX_EDGES, HB_MAX_THREADS } from "../../limits";
import { orderingReach, type OrderingGraph } from "../../ordering/graph";
import type { NativeAccess } from "../native/model";
import { forEachAddressOverlap } from "../native/pairs";
import type { ValidatedTrace } from "../../trace";

interface DagClocks {
  readonly width: number;
  readonly nodeIndex: ReadonlyMap<string, number>;
  readonly eventCoord: ReadonlyMap<string, { readonly thread: number; readonly tick: number }>;
  readonly clocks: Uint32Array;
}

const maxVectorClockThreads = HB_MAX_THREADS;

// Computes O(1) reachability vector clocks across a DAG of thread + handoff edges
function buildDagClocks(trace: ValidatedTrace, edges: ReadonlyMap<string, readonly { readonly to: string; readonly kind: string }[]>,
  includeMutex: boolean): DagClocks | null {
  const threadIds = new Map<string, number>();
  for (const thread of trace.bundle.threads) {
    if (!threadIds.has(thread.id)) threadIds.set(thread.id, threadIds.size);
  }
  const width = threadIds.size;
  if (width === 0 || width > maxVectorClockThreads) return null;

  const nodeIndex = new Map<string, number>();
  const nodeIds: string[] = [];
  const ensureNode = (id: string): number => {
    let idx = nodeIndex.get(id);
    if (idx === undefined) {
      idx = nodeIds.length;
      nodeIndex.set(id, idx);
      nodeIds.push(id);
    }
    return idx;
  };
  const threadTicks = new Uint32Array(width);
  const eventCoord = new Map<string, { readonly thread: number; readonly tick: number }>();
  for (const event of trace.orderedEvents) {
    ensureNode(event.id);
    const thread = threadIds.get(event.threadId);
    if (thread !== undefined) {
      const tick = ++threadTicks[thread]!;
      eventCoord.set(event.id, { thread, tick });
    }
  }
  let totalEdges = 0;
  for (const [from, links] of edges) {
    ensureNode(from);
    for (const link of links) {
      if (!includeMutex && link.kind === "mutex-handoff") continue;
      if (++totalEdges >= HB_MAX_EDGES) return null;
      ensureNode(link.to);
    }
  }
  const count = nodeIds.length;
  const incoming = new Int32Array(count);
  for (const [from, links] of edges) {
    if (!nodeIndex.has(from)) continue;
    for (const link of links) {
      if (!includeMutex && link.kind === "mutex-handoff") continue;
      const toIdx = nodeIndex.get(link.to)!;
      incoming[toIdx] = incoming[toIdx]! + 1;
    }
  }
  const queue = new Int32Array(count);
  let tail = 0;
  for (let i = 0; i < count; i++) {
    if (incoming[i] === 0) queue[tail++] = i;
  }
  const clocks = new Uint32Array(count * width);
  for (const [id, coord] of eventCoord) {
    const idx = nodeIndex.get(id)!;
    clocks[idx * width + coord.thread] = coord.tick;
  }
  let head = 0;
  while (head < tail) {
    const fromIdx = queue[head++]!;
    const fromOffset = fromIdx * width;
    const links = edges.get(nodeIds[fromIdx]!);
    if (!links) continue;
    for (let i = 0; i < links.length; i++) {
      const link = links[i]!;
      if (!includeMutex && link.kind === "mutex-handoff") continue;
      const toIdx = nodeIndex.get(link.to)!;
      const toOffset = toIdx * width;
      for (let t = 0; t < width; t++) {
        const val = clocks[fromOffset + t]!;
        if (val > clocks[toOffset + t]!) clocks[toOffset + t] = val;
      }
      const nextIncoming = incoming[toIdx]! - 1;
      incoming[toIdx] = nextIncoming;
      if (nextIncoming === 0) queue[tail++] = toIdx;
    }
  }
  if (tail !== count) return null;
  return { width, nodeIndex, eventCoord, clocks };
}

function dagReaches(vc: DagClocks, fromId: string, toId: string): boolean {
  const from = vc.eventCoord.get(fromId);
  const toIdx = vc.nodeIndex.get(toId);
  if (!from || toIdx === undefined) return false;
  return vc.clocks[toIdx * vc.width + from.thread]! >= from.tick;
}

export function orderedAddressPairs(trace: ValidatedTrace, graph: OrderingGraph):
    { count: number; exhausted: boolean; mutexOrdered: boolean } {
  let count = 0;
  let hasHandoff = false;
  let hasMutexHandoff = false;
  let mutexOrdered = false;
  // Other relation kinds need their own proof and cannot support this count
  const edges = new Map([...graph.edges].map(([from, links]) => [from, links.filter((link) => {
    if (link.kind === "thread-create" || link.kind === "thread-join" || link.kind === "mutex-handoff" ||
        link.kind === "atomic-sync") {
      hasHandoff = true;
      if (link.kind === "mutex-handoff") hasMutexHandoff = true;
      return true;
    }
    return link.kind === "thread";
  })]));
  if (!hasHandoff) return { count, exhausted: false, mutexOrdered };
  const qualifiedGraph = { anchors: graph.anchors, edges };
  const accesses: NativeAccess[] = [];
  for (const event of trace.orderedEvents) {
    const memory = event.memory;
    if (!event.siteId || !memory || memory.atomicity !== "non-atomic" ||
        (event.kind !== "valueread" && event.kind !== "valuewrite")) continue;
    accesses.push({ kind: "access", id: event.id, thread: event.threadId, sequence: event.sequence,
      address: memory.address, width: memory.widthBytes, storage: null,
      mode: event.kind === "valueread" ? "read" : "write", atomicity: "non-atomic",
      order: null, readFrom: null, site: event.siteId });
  }
  const fullClocks = buildDagClocks(trace, edges, true);
  if (fullClocks) {
    const withoutMutex = hasMutexHandoff ? buildDagClocks(trace, edges, false) : null;
    const budget = { remaining: 250_000 };
    const complete = forEachAddressOverlap(accesses, (first, second) => {
      if (--budget.remaining < 0) return false;
      const forward = dagReaches(fullClocks, first.id, second.id);
      const backward = !forward && dagReaches(fullClocks, second.id, first.id);
      if (!forward && !backward) return true;
      count++;
      if (hasMutexHandoff && !mutexOrdered) {
        const from = forward ? first.id : second.id;
        const to = forward ? second.id : first.id;
        if (withoutMutex) {
          if (!dagReaches(withoutMutex, from, to)) mutexOrdered = true;
        } else if (budget.remaining > 0) {
          const reach = orderingReach(qualifiedGraph, from, to, budget);
          if (reach.kind === "unknown") return false;
          if (reach.kind === "ordered" && reach.path.some((step) => step.kind === "mutex-handoff")) mutexOrdered = true;
        }
      }
      return true;
    });
    return { count, exhausted: !complete, mutexOrdered };
  }
  const budget = { remaining: 250_000 };
  const complete = forEachAddressOverlap(accesses, (first, second) => {
    if (--budget.remaining < 0) return false;
    const forward = orderingReach(qualifiedGraph, first.id, second.id, budget);
    if (forward.kind === "unknown") return false;
    let steps = forward.kind === "ordered" ? forward.path : null;
    if (!steps) {
      const backward = orderingReach(qualifiedGraph, second.id, first.id, budget);
      if (backward.kind === "unknown") return false;
      if (backward.kind === "ordered") steps = backward.path;
    }
    if (steps?.some((step) => step.kind === "thread-create" || step.kind === "thread-join" || step.kind === "mutex-handoff")) {
      count++;
      if (steps.some((step) => step.kind === "mutex-handoff")) mutexOrdered = true;
    }
    return true;
  });
  return { count, exhausted: !complete, mutexOrdered };
}
