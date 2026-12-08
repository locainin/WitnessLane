// Builds lookup indexes for a validated execution trace
// Groups events, calls, sites and resources by identity
// Caches the indexes used by replay and focus navigation

import { observedCallEvidence, type Crossing } from "../replay/prefix";
import type { TraceBundle, TraceEvent, ValidatedTrace } from "../trace";
import { isMemoryAccess } from "./memory-access";

type Site = TraceBundle["siteMap"][number];
type Callable = TraceBundle["callables"][number];
type Resource = TraceBundle["resources"][number];
type Instance = TraceBundle["resourceInstances"][number];
type Call = TraceBundle["calls"][number];
type Span = { start: number; end: number };

export interface TraceIndex {
  readonly trace: ValidatedTrace;
  readonly eventsById: ReadonlyMap<string, TraceEvent>;
  readonly sitesById: ReadonlyMap<string, Site>;
  readonly callablesById: ReadonlyMap<string, Callable>;
  readonly resourcesById: ReadonlyMap<string, Resource>;
  readonly instancesById: ReadonlyMap<string, Instance>;
  readonly callsById: ReadonlyMap<string, Call>;
  readonly eventPositions: ReadonlyMap<string, number>;
  readonly eventsByThread: ReadonlyMap<string, readonly TraceEvent[]>;
  readonly instancesByResource: ReadonlyMap<string, readonly Instance[]>;
  readonly callsByCallable: ReadonlyMap<string, readonly Call[]>;
  readonly observedParents: ReadonlyMap<string, string>;
  readonly observedReturns: ReadonlySet<string>;
  readonly observedChildren: ReadonlyMap<string, readonly string[]>;
  readonly crossings: ReadonlyMap<string, Crossing>;
  readonly callSpans: ReadonlyMap<string, Readonly<Span>>;
  readonly observations: readonly TraceEvent[];
  readonly observationsByInstance: ReadonlyMap<string, readonly TraceEvent[]>;
  readonly observationsBySiteResource: ReadonlyMap<string, readonly TraceEvent[]>;
  readonly accessesByInstance: ReadonlyMap<string, readonly TraceEvent[]>;
  readonly accessesBySiteResource: ReadonlyMap<string, readonly TraceEvent[]>;
  readonly pointerValuesBySite: ReadonlyMap<string, readonly TraceEvent[]>;
  readonly invocationsByCallable: ReadonlyMap<string, readonly TraceEvent[]>;
  readonly invocationsByCall: ReadonlyMap<string, TraceEvent>;
}

const cache = new WeakMap<ValidatedTrace, TraceIndex>();

function byId<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map((item) => [item.id, item]));
}

function group<T>(items: readonly T[], key: (item: T) => string | null): Map<string, readonly T[]> {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    if (id === null) continue;
    const values = result.get(id) ?? [];
    values.push(item);
    result.set(id, values);
  }
  for (const values of result.values()) Object.freeze(values);
  return result;
}

function spans(calls: readonly Call[], parents: ReadonlyMap<string, string>, children: ReadonlyMap<string, readonly string[]>): Map<string, Readonly<Span>> {
  // Nested intervals allow constant-time checks of recorded ancestry
  const result = new Map<string, Span>();
  let position = 0;
  for (const call of calls) {
    if (parents.has(call.id)) continue;
    const pending: Array<{ id: string; exiting: boolean }> = [{ id: call.id, exiting: false }];
    while (pending.length > 0) {
      const item = pending.pop()!;
      if (item.exiting) {
        const span = result.get(item.id)!;
        span.end = position++;
        Object.freeze(span);
        continue;
      }
      result.set(item.id, { start: position++, end: 0 });
      pending.push({ id: item.id, exiting: true });
      for (const child of children.get(item.id) ?? []) pending.push({ id: child, exiting: false });
    }
  }
  return result;
}

function buildIndex(trace: ValidatedTrace): TraceIndex {
  const { bundle, orderedEvents } = trace;
  const sitesById = byId(bundle.siteMap);
  const callsById = byId(bundle.calls);
  const { parents: observedParents, returns: observedReturns, crossings: callCrossings } = observedCallEvidence(trace);
  const crossings = new Map(callCrossings.map((crossing) => [crossing.eventId, crossing]));
  const observedChildren = group([...observedParents.keys()], (child) => observedParents.get(child)!);
  const observations = Object.freeze(orderedEvents.filter((event) => isMemoryAccess(event) || event.kind === "pointervalue" || event.kind === "check"));
  // Keep checks in history while indexing only actual reads and writes as access
  const accesses = observations.filter(isMemoryAccess);
  const invocations = orderedEvents.filter((event) => event.kind === "scopeenter" && event.callId !== null);
  return Object.freeze({
    trace, sitesById, callsById, observedParents, observedReturns, observedChildren, crossings,
    eventsById: byId(orderedEvents), callablesById: byId(bundle.callables), resourcesById: byId(bundle.resources),
    instancesById: byId(bundle.resourceInstances),
    // A position is a replay cursor: the count of events already processed
    eventPositions: new Map(orderedEvents.map((event, index) => [event.id, index + 1])),
    eventsByThread: group(orderedEvents, (event) => event.threadId),
    instancesByResource: group(bundle.resourceInstances, (instance) => instance.resourceId),
    callsByCallable: group(bundle.calls, (call) => call.callableId),
    callSpans: spans(bundle.calls, observedParents, observedChildren), observations,
    observationsByInstance: group(observations, (event) => event.resourceInstanceId),
    observationsBySiteResource: group(observations, (event) => event.siteId === null ? null : sitesById.get(event.siteId)!.resourceId),
    accessesByInstance: group(accesses, (event) => event.resourceInstanceId),
    accessesBySiteResource: group(accesses, (event) => event.siteId === null ? null : sitesById.get(event.siteId)!.resourceId),
    pointerValuesBySite: group(observations.filter((event) => event.kind === "pointervalue"), (event) => event.siteId),
    invocationsByCallable: group(invocations, (event) => callsById.get(event.callId!)!.callableId),
    invocationsByCall: new Map(invocations.map((event) => [event.callId!, event])),
  });
}

// A validated trace is immutable, so each snapshot needs only one index
export function traceIndex(trace: ValidatedTrace): TraceIndex {
  const existing = cache.get(trace);
  if (existing) return existing;
  const index = buildIndex(trace);
  cache.set(trace, index);
  return index;
}
