// Orders recorded events for a consistent replay
// Honors the supported thread and synchronization relations
// Rejects ordering evidence that cannot form a valid sequence

import type { TraceBundle, TraceEvent } from "../trace";
import { TraceError } from "./primitives";

interface Node {
  event: TraceEvent;
  time: bigint;
  sequence: bigint;
  successors: Set<Node>;
  incoming: number;
}

function compare(a: Node, b: Node): number {
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  // A thread's sequence chain leaves at most one of its events ready
  return a.event.threadId < b.event.threadId ? -1 : a.event.threadId > b.event.threadId ? 1 : 0;
}

class ReadyQueue {
  private readonly items: Node[] = [];

  // The heap picks the earliest timestamp only among events ready to display
  push(node: Node): void {
    let position = this.items.length;
    this.items.push(node);
    while (position > 0) {
      const parent = (position - 1) >>> 1;
      if (compare(this.items[parent]!, node) <= 0) break;
      this.items[position] = this.items[parent]!;
      position = parent;
    }
    this.items[position] = node;
  }

  pop(): Node | undefined {
    const first = this.items[0];
    const last = this.items.pop();
    if (!first || !last || this.items.length === 0) return first;
    let position = 0;
    while (position * 2 + 1 < this.items.length) {
      const left = position * 2 + 1;
      const right = left + 1;
      const child = right < this.items.length && compare(this.items[right]!, this.items[left]!) < 0 ? right : left;
      if (compare(last, this.items[child]!) <= 0) break;
      this.items[position] = this.items[child]!;
      position = child;
    }
    this.items[position] = last;
    return first;
  }
}

function link(before: Node, after: Node): void {
  // Repeated constraints need only one graph edge
  if (before.successors.has(after)) return;
  before.successors.add(after);
  after.incoming++;
}

function buildNodes(bundle: TraceBundle): { nodes: Map<string, Node>; threads: Map<string, Node[]> } {
  const nodes = new Map<string, Node>();
  const threads = new Map<string, Node[]>();
  for (const event of bundle.events) {
    const node = { event, time: BigInt(event.timestampNs), sequence: BigInt(event.sequence), successors: new Set<Node>(), incoming: 0 };
    nodes.set(event.id, node);
    const list = threads.get(event.threadId) ?? [];
    list.push(node);
    threads.set(event.threadId, list);
  }
  return { nodes, threads };
}

function linkThreads(threads: Map<string, Node[]>): void {
  for (const list of threads.values()) {
    list.sort((a, b) => a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0);
    for (let i = 1; i < list.length; i++) link(list[i - 1]!, list[i]!);
  }
}

function drainNodes(nodes: Map<string, Node>): TraceEvent[] {
  const ready = new ReadyQueue();
  for (const node of nodes.values()) if (node.incoming === 0) ready.push(node);
  const result: TraceEvent[] = [];
  let current: Node | undefined;
  while ((current = ready.pop()) !== undefined) {
    result.push(current.event);
    for (const next of current.successors) if (--next.incoming === 0) ready.push(next);
  }
  // Events left over have no valid presentation order
  if (result.length !== nodes.size) throw new TraceError("Ordering relations contain a cycle");
  return result;
}

export function orderEvents(bundle: TraceBundle): TraceEvent[] {
  const { nodes, threads } = buildNodes(bundle);
  // Native sequence and explicit relations are the only mandatory edges
  linkThreads(threads);
  for (const relation of bundle.relations) link(nodes.get(relation.beforeId)!, nodes.get(relation.afterId)!);
  return drainNodes(nodes);
}
