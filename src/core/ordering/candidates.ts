// Builds ordering candidates before process authority is applied
// The guarded orderingGraph is the production entry point

import { nativeBarrierCandidates } from "./barriers";
import { nativeMutexLinks } from "../mutex/native/order";
import { nativeThreadOrdering } from "../thread/native/order";
import type { NativeMutexHandoff } from "../mutex/native/handoffs";
import type { NativeThreadHandoff } from "../thread/native/handoffs";
import type { NativeRecordingBundle, RawCaptureChannels, ValidatedNativeTrace } from "../recording/native";
import type { OrderingEdge, OrderingGraph, OrderingStep } from "./graph";
import type { ValidatedTrace } from "../trace";

function addEdge(edges: Map<string, OrderingEdge[]>, before: string, after: string,
  kind: OrderingStep["kind"], handoff?: NativeMutexHandoff, threadHandoff?: NativeThreadHandoff): void {
  const successors = edges.get(before) ?? [];
  successors.push({ to: after, kind, ...(handoff ? { handoff } : {}), ...(threadHandoff ? { threadHandoff } : {}) });
  edges.set(before, successors);
}

export function localOrderingGraph(trace: ValidatedTrace): OrderingGraph {
  const edges = new Map<string, OrderingEdge[]>();
  const previous = new Map<string, string>();
  for (const event of trace.orderedEvents) {
    const before = previous.get(event.threadId);
    if (before) addEdge(edges, before, event.id, "thread");
    previous.set(event.threadId, event.id);
  }
  return { edges, anchors: new Map() };
}

export interface CandidateOrderingOptions {
  readonly includePrivateJoins?: boolean;
  readonly includeBarriers?: boolean;
}

// These edges are candidates until the caller proves process coverage
export function candidateOrderingGraph(trace: ValidatedTrace, channels?: RawCaptureChannels,
  evidence?: NativeRecordingBundle, options?: CandidateOrderingOptions): OrderingGraph {
  const graph = new Map([...localOrderingGraph(trace).edges].map(([id, edges]) => [id, [...edges]]));
  for (const relation of trace.bundle.relations) {
    if (relation.kind === "barrier" || relation.kind === "join") addEdge(graph, relation.beforeId, relation.afterId, relation.kind);
  }
  const fallback: OrderingGraph = { edges: graph, anchors: new Map() };
  const attached = "envelope" in trace && "reports" in trace && "additionalFailedChecks" in trace
    ? (trace as ValidatedNativeTrace).envelope : undefined;
  const raw = channels ?? attached?.rawChannels;
  const handoffs = nativeMutexLinks(trace, raw, evidence);
  const threads = nativeThreadOrdering(trace, raw, evidence,
    options?.includePrivateJoins ? { includePrivateJoins: true } : undefined);
  const barriers = options?.includeBarriers ? nativeBarrierCandidates(trace, raw) : undefined;
  const barrierRounds = barriers?.historyValid ? barriers.candidates : [];
  if (!handoffs.length && !threads.handoffs.length && !barrierRounds.length) return fallback;
  const extended = new Map([...graph].map(([id, edges]) => [id, [...edges]]));
  for (const handoff of handoffs) addEdge(extended, handoff.beforeEventId, handoff.afterEventId, "mutex-handoff", handoff.handoff);
  for (const link of threads.threadLinks) addEdge(extended, link.beforeId, link.afterId, "thread");
  for (const link of threads.handoffs) addEdge(extended, link.beforeId, link.afterId,
    link.handoff.kind === "create" ? "thread-create" : "thread-join", undefined, link.handoff);
  if (barrierRounds.length) {
    const threadOf = new Map(trace.orderedEvents.map((event) => [event.id, event.threadId]));
    for (const round of barrierRounds) {
      for (const arrival of round.arrivals) {
        const arrivalThread = threadOf.get(arrival);
        for (const departure of round.departures) {
          if (arrivalThread && arrivalThread !== threadOf.get(departure)) {
            addEdge(extended, arrival, departure, "barrier");
          }
        }
      }
    }
  }
  const anchors = new Map(threads.anchors.map((anchor) => [anchor.id, anchor]));
  const result = { edges: extended, anchors };
  return acyclicOrdering(result, [...trace.orderedEvents.map((event) => event.id), ...anchors.keys()]) ? result : fallback;
}

function acyclicOrdering(graph: OrderingGraph, events: readonly string[]): boolean {
  const incoming = new Map(events.map((id) => [id, 0]));
  for (const edges of graph.edges.values()) for (const edge of edges) {
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }
  const pending = [...incoming].filter(([, count]) => count === 0).map(([id]) => id);
  let checked = 0;
  while (pending.length) {
    const current = pending.pop()!;
    checked++;
    for (const edge of graph.edges.get(current) ?? []) {
      const count = incoming.get(edge.to)! - 1;
      incoming.set(edge.to, count);
      if (count === 0) pending.push(edge.to);
    }
  }
  return checked === incoming.size;
}
