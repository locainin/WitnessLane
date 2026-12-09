// Projects observed calls into the relationship graph
// Uses the selected replay prefix and existing graph nodes
// Keeps omitted calls separate from displayed evidence

import type { SourceRange } from "../source/protocol";
import type { TraceEvent, ValidatedTrace } from "../trace";
import type { GraphProjection } from "./index";
import { MAX_GRAPH_EDGES } from "./limits";
import { traceIndex, type TraceIndex } from "../trace/indexing";

export type ObservedCall = {
  id: string;
  callId: string;
  parentCallId: string;
  fromNodeId: string;
  toNodeId: string;
  eventId: string;
  siteId: string;
  sourceId: string;
  range: SourceRange;
};

function observedEntry(index: TraceIndex, event: TraceEvent): ObservedCall | null {
  if (event.kind !== "scopeenter" || event.callId === null) return null;
  const parentId = index.observedParents.get(event.callId);
  if (!parentId) return null;
  const child = index.callsById.get(event.callId)!;
  const parent = index.callsById.get(parentId)!;
  const site = index.sitesById.get(event.siteId!)!;
  // The parent was observed active when this scope began
  return { id: `recorded-call:${child.id}`, callId: child.id, parentCallId: parent.id,
    fromNodeId: `trace-callable:${parent.callableId}`, toNodeId: `trace-callable:${child.callableId}`,
    eventId: event.id, siteId: site.id, sourceId: site.sourceId, range: site.range };
}

function observedGroupKey(fromNodeId: string, toNodeId: string): string {
  return `${fromNodeId.length}:${fromNodeId}:${toNodeId}`;
}

export function groupObservedCalls(calls: readonly ObservedCall[]): Map<string, ObservedCall[]> {
  const groups = new Map<string, ObservedCall[]>();
  for (const call of calls) {
    const key = observedGroupKey(call.fromNodeId, call.toNodeId);
    const group = groups.get(key) ?? [];
    group.push(call);
    // Keep groups ordered by their most recent invocation
    groups.delete(key); groups.set(key, group);
  }
  return groups;
}

function visibleCalls(observed: readonly ObservedCall[], graph: GraphProjection, selectedCallId?: string): ObservedCall[] {
  const capacity = Math.max(0, MAX_GRAPH_EDGES - graph.edges.length);
  if (!capacity) return [];
  const visible = new Set(graph.nodes.map((node) => node.id));
  const eligible = observed.filter((call) => visible.has(call.fromNodeId) && visible.has(call.toNodeId));
  const groups = groupObservedCalls(eligible);
  const selected = [...groups].find(([, group]) => group.some((call) => call.callId === selectedCallId));
  const remaining = capacity - (selected ? 1 : 0);
  const recent = remaining ? [...groups.keys()].filter((key) => key !== selected?.[0]).slice(-remaining) : [];
  const shownGroups = new Set(selected ? [...recent, selected[0]] : recent);
  return eligible.filter((call) => shownGroups.has(observedGroupKey(call.fromNodeId, call.toNodeId)));
}

const observedByTrace = new WeakMap<ValidatedTrace, { readonly cursors: readonly number[]; readonly calls: readonly ObservedCall[] }>();

function allObservedCalls(trace: ValidatedTrace): { readonly cursors: readonly number[]; readonly calls: readonly ObservedCall[] } {
  const cached = observedByTrace.get(trace);
  if (cached) return cached;
  const index = traceIndex(trace);
  const cursors: number[] = [];
  const calls: ObservedCall[] = [];
  for (let cursor = 0; cursor < trace.orderedEvents.length; cursor++) {
    const call = observedEntry(index, trace.orderedEvents[cursor]!);
    if (call) {
      cursors.push(cursor + 1);
      calls.push(call);
    }
  }
  const entry = { cursors, calls };
  observedByTrace.set(trace, entry);
  return entry;
}

export function projectObservedCalls(trace: ValidatedTrace, prefixLength: number, graph: GraphProjection,
  selectedCallId?: string): { calls: ObservedCall[]; omittedCalls: number } {
  const length = Number.isFinite(prefixLength) ? Math.max(0, Math.min(trace.orderedEvents.length, Math.trunc(prefixLength))) : 0;
  const { cursors, calls: allCalls } = allObservedCalls(trace);
  let low = 0;
  let high = cursors.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cursors[mid]! <= length) low = mid + 1;
    else high = mid;
  }
  const observed = low === allCalls.length ? allCalls : allCalls.slice(0, low);
  const calls = visibleCalls(observed, graph, selectedCallId);
  return { calls, omittedCalls: observed.length - calls.length };
}
