// Reconstructs observed execution state at a cursor and filters displayed rows
// Re-exports prefix reconstruction and call-crossing helpers as the replay module

import type { TraceBundle, TraceEvent } from "../trace";
import { traceIndex } from "../trace/indexing";
import { memorySpanMatcher, type AddressSpan } from "./evidence-query";
import { recordedHeapGeneration } from "../heap/evidence";
import { observedCallEvidence, type Crossing, type ReplayState } from "./prefix";

export {
  replay,
  replayEvidenceQualified,
  type ReplayState,
  type ReplayThread,
} from "./prefix";

export interface ReplayFilter {
  threadId?: string;
  resourceInstanceId?: string;
  resourceId?: string;
  callId?: string;
  callTreeId?: string;
  siteId?: string;
  memorySpan?: AddressSpan;
  allocationId?: string;
}

interface ResourceIndexes {
  instances: ReadonlyMap<string, TraceBundle["resourceInstances"][number]>;
  sites: ReadonlyMap<string, TraceBundle["siteMap"][number]>;
}

function matchesResource(indexes: ResourceIndexes, event: TraceEvent, resourceId: string): boolean {
  const instance = event.resourceInstanceId === null ? undefined : indexes.instances.get(event.resourceInstanceId);
  const site = event.siteId === null ? undefined : indexes.sites.get(event.siteId);
  return instance?.resourceId === resourceId || site?.resourceId === resourceId;
}

function matchesEvent(indexes: ResourceIndexes, event: TraceEvent, filter: ReplayFilter, tree: Set<string> | null): boolean {
  for (const key of ["threadId", "callId", "siteId", "resourceInstanceId"] as const) {
    if (filter[key] !== undefined && event[key] !== filter[key]) return false;
  }
  if (tree !== null && (event.callId === null || !tree.has(event.callId))) return false;
  return filter.resourceId === undefined || matchesResource(indexes, event, filter.resourceId);
}

function observedCallTree(state: ReplayState, rootId: string): Set<string> {
  const included = new Set([rootId]);
  const evidence = observedCallEvidence(state.trace);
  for (const [child, parent] of evidence.parents) {
    // Future call relationships cannot add rows to the current prefix
    if (evidence.entries.get(child)! <= state.cursor && included.has(parent)) included.add(child);
  }
  return included;
}

export function visibleEvents(state: ReplayState, filter: ReplayFilter): TraceEvent[] {
  const index = traceIndex(state.trace);
  const indexes = { instances: index.instancesById, sites: index.sitesById };
  const tree = filter.callTreeId === undefined ? null : observedCallTree(state, filter.callTreeId);
  const matchesSpan = filter.memorySpan ? memorySpanMatcher(filter.memorySpan) : null;
  const heapEvents = filter.allocationId === undefined ? null : new Map(state.events.map((event) => [event.id, event]));
  // Filtering only changes rows after the full prefix has been replayed
  return state.events.filter((event) => (!matchesSpan || matchesSpan(event)) &&
    (!heapEvents || recordedHeapGeneration(event, heapEvents) === filter.allocationId) && matchesEvent(indexes, event, filter, tree));
}

export function nextCrossing(state: ReplayState): Crossing | null {
  const crossings = observedCallEvidence(state.trace).crossings;
  let low = 0;
  let high = crossings.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (crossings[middle]!.cursor <= state.cursor) low = middle + 1;
    else high = middle;
  }
  return crossings[low] ?? null;
}
