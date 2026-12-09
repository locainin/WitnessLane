// Builds the per-thread ordered node graph, DAG vector clocks, and truncated-log timestamp cutoff
// Keeps per-thread observationOrder private to this module so cross-thread counter comparisons cannot happen

import type { NativeObservation } from "../../../journal/records";
import { HB_MAX_THREADS } from "../../../limits";
import type { EventClock } from "../../native/coherence";
import type { ValidatedTrace } from "../../../trace";

const MAX_THREADS = HB_MAX_THREADS;

// Branded scalar domains prevent confusing thread-local observation counts with process-wide CLOCK_MONOTONIC timestamps
type ThreadLocalOrder = bigint & { readonly __brand: "ThreadLocalOrder" };
export type ProcessTimestampNs = bigint & { readonly __brand: "ProcessTimestampNs" };

const asThreadLocalOrder = (value: bigint): ThreadLocalOrder => value as ThreadLocalOrder;
export const asProcessTimestampNs = (value: string): ProcessTimestampNs => BigInt(value) as ProcessTimestampNs;

export interface GraphNode {
  readonly id: string;
  readonly thread: string;
  readonly localOrder: ThreadLocalOrder;
}

export interface RuntimeGraph {
  readonly pid: string;
  readonly threadByNative: ReadonlyMap<string, string>;
  readonly nodes: ReadonlyMap<string, GraphNode>;
  readonly threadNodes: ReadonlyMap<string, readonly GraphNode[]>;
  readonly threadIndex: ReadonlyMap<string, number>;
  readonly threadLastNode: ReadonlyMap<string, string>;
  readonly journalNodeIds: ReadonlyMap<number, string>;
  readonly edges: Map<string, Set<string>>;
}

export function pushMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

export function addEdge(edges: Map<string, Set<string>>, from: string, to: string): void {
  if (from === to) return;
  let set = edges.get(from);
  if (!set) {
    set = new Set<string>();
    edges.set(from, set);
  }
  set.add(to);
}

export function buildRuntimeGraph(
  trace: ValidatedTrace,
  journalRecords: readonly NativeObservation[],
  observationOrders: ReadonlyMap<string, bigint>,
): RuntimeGraph | null {
  const pid = trace.bundle.process.nativeId;
  const threadByNative = new Map<string, string>(trace.bundle.threads.map((t) => [t.nativeId, t.id]));
  const threadNodes = new Map<string, GraphNode[]>();
  const nodes = new Map<string, GraphNode>();

  const registerNode = (node: GraphNode): void => {
    nodes.set(node.id, node);
    pushMap(threadNodes, node.thread, node);
  };

  for (const event of trace.orderedEvents) {
    if (event.kind === "provenance") continue;
    const order = observationOrders.get(event.id);
    if (order === undefined) return null;
    registerNode({ id: event.id, thread: event.threadId, localOrder: asThreadLocalOrder(order) });
  }

  const journalNodeIds = new Map<number, string>();
  const journalSeqs = new Map<string, bigint[]>();
  for (const [idx, record] of journalRecords.entries()) {
    if (record.pid !== pid) continue;
    if (!record.observationOrder) return null;
    pushMap(journalSeqs, record.tid, BigInt(record.seq));
    const thread = threadByNative.get(record.tid) ?? `native:${record.tid}`;
    const id = `j:${idx}`;
    journalNodeIds.set(idx, id);
    registerNode({ id, thread, localOrder: asThreadLocalOrder(BigInt(record.observationOrder)) });
  }
  for (const seqs of journalSeqs.values()) {
    seqs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (let i = 0; i < seqs.length; i++) {
      if (seqs[i] !== BigInt(i + 1)) return null;
    }
  }

  if (threadNodes.size < 2 || threadNodes.size > MAX_THREADS) return null;

  const threadIndex = new Map<string, number>();
  for (const thread of [...threadNodes.keys()].sort()) {
    threadIndex.set(thread, threadIndex.size);
  }

  const edges = new Map<string, Set<string>>();
  const threadLastNode = new Map<string, string>();
  for (const [thread, list] of threadNodes) {
    // ThreadLocalOrder is strictly per-thread and is never compared outside this loop
    list.sort((a, b) => (a.localOrder < b.localOrder ? -1 : a.localOrder > b.localOrder ? 1 : a.id < b.id ? -1 : 1));
    for (let i = 1; i < list.length; i++) {
      if (list[i]!.localOrder === list[i - 1]!.localOrder) return null;
      addEdge(edges, list[i - 1]!.id, list[i]!.id);
    }
    if (list.length > 0) threadLastNode.set(thread, list[list.length - 1]!.id);
  }

  return { pid, threadByNative, nodes, threadNodes, threadIndex, threadLastNode, journalNodeIds, edges };
}

export function computeClocks(
  nodes: ReadonlyMap<string, { readonly thread: string }>,
  threadIndex: ReadonlyMap<string, number>,
  edges: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, EventClock> | null {
  const incoming = new Map<string, number>();
  const predecessors = new Map<string, string[]>();
  for (const id of nodes.keys()) incoming.set(id, 0);
  for (const [src, targets] of edges) {
    for (const dst of targets) {
      if (!incoming.has(dst)) continue;
      incoming.set(dst, incoming.get(dst)! + 1);
      pushMap(predecessors, dst, src);
    }
  }
  const queue: string[] = [];
  for (const [id, deg] of incoming) {
    if (deg === 0) queue.push(id);
  }
  const threadCount = threadIndex.size;
  const ticks = new Uint32Array(threadCount);
  const clocks = new Map<string, EventClock>();
  let visited = 0;
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]!;
    visited++;
    const node = nodes.get(id)!;
    const tIdx = threadIndex.get(node.thread)!;
    const counters = new Uint32Array(threadCount);
    const preds = predecessors.get(id);
    if (preds) {
      for (const pred of preds) {
        const predClock = clocks.get(pred);
        if (!predClock) continue;
        const pc = predClock.counters;
        for (let i = 0; i < threadCount; i++) {
          if (pc[i]! > counters[i]!) counters[i] = pc[i]!;
        }
      }
    }
    ticks[tIdx] = ticks[tIdx]! + 1;
    if (ticks[tIdx]! > counters[tIdx]!) counters[tIdx] = ticks[tIdx]!;
    clocks.set(id, { thread: tIdx, counters });
    const outs = edges.get(id);
    if (outs) {
      for (const next of outs) {
        const deg = incoming.get(next)! - 1;
        incoming.set(next, deg);
        if (deg === 0) queue.push(next);
      }
    }
  }
  return visited === nodes.size ? clocks : null;
}

// When the events channel truncated at the replay byte limit, restrict findings to the
// process-wide CLOCK_MONOTONIC prefix before the earliest incomplete thread's last observed event
export function computePrefixCutoffNs(
  trace: ValidatedTrace,
  threadNodes: ReadonlyMap<string, readonly GraphNode[]>,
): ProcessTimestampNs | null | undefined {
  // If any journal-only thread never even recorded a timeline event, truncated thread evidence is missing
  for (const thread of threadNodes.keys()) {
    if (thread.startsWith("native:")) return undefined;
  }
  const endedThreads = new Set<string>();
  const maxTsByThread = new Map<string, ProcessTimestampNs>();
  for (const event of trace.orderedEvents) {
    if (event.kind === "threadend") endedThreads.add(event.threadId);
    const ts = asProcessTimestampNs(event.timestampNs);
    const prev = maxTsByThread.get(event.threadId);
    if (prev === undefined || ts > prev) maxTsByThread.set(event.threadId, ts);
  }
  let prefixCutoffNs: ProcessTimestampNs | null = null;
  for (const thread of trace.bundle.threads) {
    if (endedThreads.has(thread.id)) continue;
    const maxTs = maxTsByThread.get(thread.id);
    if (maxTs === undefined) return undefined;
    if (prefixCutoffNs === null || maxTs < prefixCutoffNs) prefixCutoffNs = maxTs;
  }
  return prefixCutoffNs;
}
