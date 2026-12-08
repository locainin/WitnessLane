// Defines persistent subjects followed during replay
// Finds events for an object, callable or call instance
// Moves between matching accesses using the full trace index

import type { TraceEvent } from "../trace";
import type { TraceIndex } from "../trace/indexing";
import { isMemoryAccess } from "../trace/memory-access";

export type Focus = Readonly<
  | { kind: "resource"; resourceId: string; instanceId: string | null }
  | { kind: "instance"; instanceId: string }
  | { kind: "pointer"; siteId: string }
  | { kind: "callable"; callableId: string; callId: string | null }
  | { kind: "call"; callId: string }
>;

export interface FocusDestination { readonly cursor: number; readonly event: TraceEvent }

function resourceInstance(index: TraceIndex, resourceId: string, selected: string | null): string | null {
  // An address can be reused, so the chosen instance ID must match exactly
  if (selected !== null) {
    if (index.instancesById.get(selected)?.resourceId !== resourceId) throw new RangeError("Instance does not belong to resource");
    return selected;
  }
  const instances = index.instancesByResource.get(resourceId) ?? [];
  if (instances.length > 1) throw new RangeError("Choose a recorded resource instance");
  return instances[0]?.id ?? null;
}

function callableFocus(index: TraceIndex, focus: Extract<Focus, { kind: "callable" }>): Focus {
  if (!index.callablesById.has(focus.callableId)) throw new RangeError("Unknown callable");
  if (focus.callId !== null && index.callsById.get(focus.callId)?.callableId !== focus.callableId) throw new RangeError("Call does not belong to callable");
  return { ...focus };
}

export function createFocus(index: TraceIndex, focus: Focus): Focus {
  if (focus.kind === "resource") {
    if (!index.resourcesById.has(focus.resourceId)) throw new RangeError("Unknown resource");
    return { ...focus, instanceId: resourceInstance(index, focus.resourceId, focus.instanceId) };
  }
  if (focus.kind === "instance" && !index.instancesById.has(focus.instanceId)) throw new RangeError("Unknown resource instance");
  if (focus.kind === "pointer" && !index.pointerValuesBySite.has(focus.siteId)) throw new RangeError("Unknown pointer observation site");
  if (focus.kind === "call" && !index.callsById.has(focus.callId)) throw new RangeError("Unknown call");
  if (focus.kind === "callable") return callableFocus(index, focus);
  return { ...focus };
}

function inCallTree(index: TraceIndex, rootId: string, callId: string | null): boolean {
  if (callId === null) return false;
  const root = index.callSpans.get(rootId);
  const candidate = index.callSpans.get(callId);
  return !!root && !!candidate && root.start <= candidate.start && candidate.end <= root.end;
}

function matchesCallable(index: TraceIndex, focus: Extract<Focus, { kind: "callable" }>, event: Readonly<TraceEvent>): boolean {
  if (event.callId === null) return false;
  if (focus.callId !== null) return focus.callId === event.callId;
  return index.callsById.get(event.callId)?.callableId === focus.callableId;
}

export function matchesFocus(index: TraceIndex, focus: Focus, event: Readonly<TraceEvent>): boolean {
  if (focus.kind === "pointer") return event.kind === "pointervalue" && event.siteId === focus.siteId;
  if (focus.kind === "call") return inCallTree(index, focus.callId, event.callId);
  if (focus.kind === "callable") return matchesCallable(index, focus, event);
  if (focus.kind === "instance") return event.resourceInstanceId === focus.instanceId;
  if (focus.instanceId !== null) return event.resourceInstanceId === focus.instanceId;
  // A source site can name a pointer without identifying its target
  return event.siteId !== null && index.sitesById.get(event.siteId)?.resourceId === focus.resourceId;
}

function validateCursor(index: TraceIndex, cursor: number): void {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > index.trace.orderedEvents.length) throw new RangeError("Replay cursor is outside the recording");
}

function resourceEvents(focus: Focus, byInstance: ReadonlyMap<string, readonly TraceEvent[]>, bySite: ReadonlyMap<string, readonly TraceEvent[]>): readonly TraceEvent[] {
  if (focus.kind === "instance") return byInstance.get(focus.instanceId) ?? [];
  if (focus.kind === "resource") {
    return focus.instanceId === null ? bySite.get(focus.resourceId) ?? [] : byInstance.get(focus.instanceId) ?? [];
  }
  return [];
}

// Find the first recorded event strictly after the cursor
function after(index: TraceIndex, events: readonly TraceEvent[], cursor: number): number {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (index.eventPositions.get(events[middle]!.id)! <= cursor) low = middle + 1;
    else high = middle;
  }
  return low;
}

function destination(index: TraceIndex, event: TraceEvent | undefined): FocusDestination | null {
  return event ? { cursor: index.eventPositions.get(event.id)!, event } : null;
}

export function focusHistory(index: TraceIndex, focus: Focus, cursor: number): TraceEvent[] {
  validateCursor(index, cursor);
  if (focus.kind === "pointer") {
    const events = index.pointerValuesBySite.get(focus.siteId) ?? [];
    return events.slice(0, after(index, events, cursor));
  }
  const events = focus.kind === "resource" || focus.kind === "instance"
    ? resourceEvents(focus, index.observationsByInstance, index.observationsBySiteResource) : index.observations;
  const prefix = events.slice(0, after(index, events, cursor));
  // Checks stay in history, even though access navigation skips them
  return focus.kind === "resource" || focus.kind === "instance" ? prefix : prefix.filter((event) => matchesFocus(index, focus, event));
}

function accessEvents(index: TraceIndex, focus: Focus): readonly TraceEvent[] {
  return focus.kind === "pointer" ? index.pointerValuesBySite.get(focus.siteId) ?? []
    : focus.kind === "callable" || focus.kind === "call" ? index.observations.filter(event =>
      isMemoryAccess(event) && matchesFocus(index, focus, event))
    : resourceEvents(focus, index.accessesByInstance, index.accessesBySiteResource);
}

export function nextAccess(index: TraceIndex, focus: Focus, cursor: number): FocusDestination | null {
  validateCursor(index, cursor);
  const events = accessEvents(index, focus);
  return destination(index, events[after(index, events, cursor)]);
}

export function previousAccess(index: TraceIndex, focus: Focus, cursor: number): FocusDestination | null {
  validateCursor(index, cursor);
  const events = accessEvents(index, focus);
  return destination(index, events[after(index, events, cursor - 1) - 1]);
}

export function nextInvocation(index: TraceIndex, focus: Focus, cursor: number): FocusDestination | null {
  validateCursor(index, cursor);
  if (focus.kind !== "callable") return null;
  // A selected call may have no recorded entry to navigate to
  if (focus.callId !== null) {
    const event = index.invocationsByCall.get(focus.callId);
    return event && index.eventPositions.get(event.id)! > cursor ? destination(index, event) : null;
  }
  const events = index.invocationsByCallable.get(focus.callableId) ?? [];
  return destination(index, events[after(index, events, cursor)]);
}
