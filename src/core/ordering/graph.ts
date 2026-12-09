// Builds only observed same-thread and qualified synchronization edges
// Searches the bounded relation graph without using presentation order
// Retains source-linked ordering paths for analysis witnesses

import type { NativeMutexHandoff } from "../mutex/native/handoffs";
import type { NativeThreadJournalAnchor } from "../thread/native/order";
import type { NativeThreadHandoff } from "../thread/native/handoffs";
import type { NativeRecordingBundle, RawCaptureChannels } from "../recording/native";
import type { ValidatedTrace } from "../trace";
import { attachedEnvelope, evidenceAuthority } from "../authority";
import { candidateOrderingGraph, localOrderingGraph, type CandidateOrderingOptions } from "./candidates";
import type { OrderingOmission, Reach } from "./omissions";

export type OrderingEndpoint = { readonly kind: "event"; readonly eventId: string } |
  { readonly kind: "native-journal"; readonly anchor: NativeThreadJournalAnchor };
export interface OrderingStep { readonly kind: "thread" | "barrier" | "join" | "mutex-handoff" | "thread-create" | "thread-join" | "atomic-sync";
  readonly before: OrderingEndpoint; readonly after: OrderingEndpoint;
  readonly handoff?: NativeMutexHandoff; readonly threadHandoff?: NativeThreadHandoff }
export interface OrderingEdge { readonly to: string; readonly kind: OrderingStep["kind"]; readonly handoff?: NativeMutexHandoff;
  readonly threadHandoff?: NativeThreadHandoff }
export interface OrderingGraph { readonly edges: ReadonlyMap<string, readonly OrderingEdge[]>;
  readonly anchors: ReadonlyMap<string, NativeThreadJournalAnchor>;
  readonly omissions?: readonly OrderingOmission[] }

const orderingGraphCache = new WeakMap<ValidatedTrace, Map<string, {
  readonly channels: RawCaptureChannels | undefined;
  readonly bound: NativeRecordingBundle | undefined;
  readonly graph: OrderingGraph;
}>>();

// A partial local graph never establishes the absence of synchronization
export function orderingGraph(trace: ValidatedTrace, channels?: RawCaptureChannels, evidence?: NativeRecordingBundle,
  options?: CandidateOrderingOptions): OrderingGraph {
  const bound = evidence ?? attachedEnvelope(trace);
  const key = `${Number(!!options?.includePrivateJoins)}:${Number(!!options?.includeBarriers)}:${Number(!!options?.includeAtomics)}`;
  const cacheable = Object.isFrozen(trace) && Object.isFrozen(trace.bundle) &&
    (!channels || Object.isFrozen(channels)) && (!bound || Object.isFrozen(bound));
  if (cacheable) {
    const cached = orderingGraphCache.get(trace)?.get(key);
    if (cached && cached.channels === channels && cached.bound === bound) return cached.graph;
  }
  const authority = evidenceAuthority(trace, bound);
  // I2: For finding/heap graphs (includePrivateJoins), build candidate edges whenever channels are bound & complete;
  // authority decides admission, not edge visibility. Qualification-only ordering requires closed launch authority.
  const useCandidate = options?.includePrivateJoins
    ? authority.tier !== "withheld" && authority.channels === "complete"
    : authority.tier === "closed";
  const graph = useCandidate
    ? candidateOrderingGraph(trace, channels, evidence, options)
    : localOrderingGraph(trace);
  if (cacheable) {
    let entries = orderingGraphCache.get(trace);
    if (!entries) { entries = new Map(); orderingGraphCache.set(trace, entries); }
    entries.set(key, { channels, bound, graph });
  }
  return graph;
}

export function orderingReach(graph: OrderingGraph, start: string, end: string, budget: { remaining: number }): Reach<OrderingStep[]> {
  const initialBudget = budget.remaining;
  const pending = [start];
  const parents = new Map<string, { before: string; edge: OrderingEdge }>();
  const visited = new Set<string>([start]);
  let cursor = 0;
  while (cursor < pending.length && !visited.has(end)) {
    if (--budget.remaining < 0) return { kind: "unknown", omission: { kind: "budget-exhausted", budget: initialBudget, subsystem: "ordering-bfs" } };
    const current = pending[cursor++]!;
    for (const edge of graph.edges.get(current) ?? []) {
      if (--budget.remaining < 0) return { kind: "unknown", omission: { kind: "budget-exhausted", budget: initialBudget, subsystem: "ordering-bfs" } };
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      parents.set(edge.to, { before: current, edge });
      pending.push(edge.to);
      if (edge.to === end) break;
    }
  }
  if (!visited.has(end)) return { kind: "unordered" };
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
  return {
    kind: "ordered",
    path: compact.map(({ before: beforeId, after: afterId, edge }) => {
      const before = endpoint(beforeId);
      const after = endpoint(afterId);
      return { kind: edge.kind, before, after, ...(edge.handoff ? { handoff: edge.handoff } : {}),
        ...(edge.threadHandoff ? { threadHandoff: edge.threadHandoff } : {}) };
    }),
  };
}

export function orderingPath(graph: OrderingGraph, start: string, end: string, budget: { remaining: number }): OrderingStep[] | null {
  const result = orderingReach(graph, start, end, budget);
  return result.kind === "ordered" ? result.path : null;
}
