// Builds only observed same-thread and qualified synchronization edges
// Searches the bounded relation graph without using presentation order
// Retains source-linked ordering paths for analysis witnesses

import type { NativeMutexHandoff } from "../mutex/native/handoffs";
import type { NativeThreadJournalAnchor } from "../thread/native/order";
import type { NativeThreadHandoff } from "../thread/native/handoffs";
import type { NativeRecordingBundle, RawCaptureChannels, ValidatedNativeTrace } from "../recording/native";
import type { ValidatedTrace } from "../trace";
import { assessLocalWitnessAuthority, processBoundaryCoverageGap, supervisedLaunchClosed } from "../coverage/process-boundary";
import { candidateOrderingGraph, localOrderingGraph, type CandidateOrderingOptions } from "./candidates";

export type OrderingEndpoint = { readonly kind: "event"; readonly eventId: string } |
  { readonly kind: "native-journal"; readonly anchor: NativeThreadJournalAnchor };
export interface OrderingStep { readonly kind: "thread" | "barrier" | "join" | "mutex-handoff" | "thread-create" | "thread-join" | "atomic-sync";
  readonly before: OrderingEndpoint; readonly after: OrderingEndpoint;
  readonly handoff?: NativeMutexHandoff; readonly threadHandoff?: NativeThreadHandoff }
export interface OrderingEdge { readonly to: string; readonly kind: OrderingStep["kind"]; readonly handoff?: NativeMutexHandoff;
  readonly threadHandoff?: NativeThreadHandoff }
export interface OrderingGraph { readonly edges: ReadonlyMap<string, readonly OrderingEdge[]>;
  readonly anchors: ReadonlyMap<string, NativeThreadJournalAnchor> }

const orderingGraphCache = new WeakMap<ValidatedTrace, {
  readonly channels: RawCaptureChannels | undefined;
  readonly bound: NativeRecordingBundle | undefined;
  readonly graph: OrderingGraph;
}>();

// A partial local graph never establishes the absence of synchronization
export function orderingGraph(trace: ValidatedTrace, channels?: RawCaptureChannels, evidence?: NativeRecordingBundle,
  options?: CandidateOrderingOptions): OrderingGraph {
  const attached = "envelope" in trace ? (trace as ValidatedNativeTrace).envelope : undefined;
  const bound = evidence ?? attached;
  const hasOptions = !!options?.includePrivateJoins || !!options?.includeBarriers || !!options?.includeAtomics;
  const cacheable = !hasOptions && Object.isFrozen(trace) && Object.isFrozen(trace.bundle) &&
    (!channels || Object.isFrozen(channels)) && (!bound || Object.isFrozen(bound));
  if (cacheable) {
    const cached = orderingGraphCache.get(trace);
    if (cached && cached.channels === channels && cached.bound === bound) return cached.graph;
  }
  const signaledHeap = !!options?.includePrivateJoins &&
    trace.bundle.supervisor.termination === "signaled" &&
    !!bound?.rawChannels && !bound.rawChannels.events.truncated && !bound.rawChannels.native.truncated &&
    assessLocalWitnessAuthority(bound, trace).qualified;
  const graph = processBoundaryCoverageGap(bound, trace) && !supervisedLaunchClosed(bound, trace) && !signaledHeap
    ? localOrderingGraph(trace) : candidateOrderingGraph(trace, channels, evidence, options);
  if (cacheable) orderingGraphCache.set(trace, { channels, bound, graph });
  return graph;
}

export function orderingPath(graph: OrderingGraph, start: string, end: string, budget: { remaining: number }): OrderingStep[] | null {
  const pending = [start];
  const parents = new Map<string, { before: string; edge: OrderingEdge }>();
  const visited = new Set<string>([start]);
  let cursor = 0;
  while (cursor < pending.length && !visited.has(end)) {
    if (--budget.remaining < 0) return null;
    const current = pending[cursor++]!;
    for (const edge of graph.edges.get(current) ?? []) {
      if (--budget.remaining < 0) return null;
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      parents.set(edge.to, { before: current, edge });
      pending.push(edge.to);
      if (edge.to === end) break;
    }
  }
  if (!visited.has(end)) return null;
  const reversed: Array<{ before: string; after: string; edge: OrderingEdge }> = [];
  for (let current = end; current !== start;) {
    const parent = parents.get(current)!;
    reversed.push({ before: parent.before, after: current, edge: parent.edge });
    current = parent.before;
  }
  const compact: typeof reversed = [];
  for (const step of reversed.reverse()) {
    const last = compact.at(-1);
    if (step.edge.kind === "thread" && last?.edge.kind === "thread" && last.after === step.before) {
      compact[compact.length - 1] = { ...last, after: step.after };
    } else compact.push(step);
  }
  const endpoint = (id: string): OrderingEndpoint => {
    const anchor = graph.anchors.get(id);
    return anchor ? { kind: "native-journal", anchor } : { kind: "event", eventId: id };
  };
  return compact.map(({ before: beforeId, after: afterId, edge }) => {
    const before = endpoint(beforeId);
    const after = endpoint(afterId);
    return { kind: edge.kind, before, after, ...(edge.handoff ? { handoff: edge.handoff } : {}),
      ...(edge.threadHandoff ? { threadHandoff: edge.threadHandoff } : {}) };
  });
}
