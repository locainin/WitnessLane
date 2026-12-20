// Defines shared timeline and event display encodings
// Assigns thread labels, event marks and window positions
// Selects supported transfer cues for replay

import type { Focus } from "../core/replay/focus";
import { matchesFocus } from "../core/replay/focus";
import type { GraphProjection } from "../core/graph";
import type { TraceEvent, ValidatedTrace } from "../core/trace";
import type { TraceIndex } from "../core/trace/indexing";
import type { GraphLayout } from "./graph/layout";

export const EVENT_WINDOW_SIZE = 16;
export const MAX_VISIBLE_THREADS = 40;
type ThreadToken = { label: string; className: string; nativeId: string };
const threadTokens = new WeakMap<ValidatedTrace, Map<string, ThreadToken>>();

type WindowRange = { start: number; end: number; before: number; after: number; future: number };
type Endpoint = { nodeId: string; x: number; y: number };

export function threadToken(trace: ValidatedTrace, id: string | null | undefined): ThreadToken {
  // Thread numbers follow the recording order, not the current language
  let tokens = threadTokens.get(trace);
  if (!tokens) {
    tokens = new Map(trace.bundle.threads.map((thread, index) => [thread.id, { nativeId: thread.nativeId, label: `T${index + 1}`, className: `thread-${index % 6}` }]));
    threadTokens.set(trace, tokens);
  }
  return (id == null ? undefined : tokens.get(id)) ?? { label: "T?", className: "thread-unknown", nativeId: id ?? "" };
}

export function eventMark(event: TraceEvent, evidenceQualified: boolean): { symbol: string; label: string; className: string } {
  // Shapes and letters remain distinct when color is unavailable
  if (event.kind === "valueread") return { symbol: "●", label: "R", className: "access-read" };
  if (event.kind === "valuewrite") return { symbol: "■", label: "W", className: "access-write" };
  if (event.kind === "atomiccompareexchange") return { symbol: "◇", label: "CAS", className: "event-neutral" };
  if (event.kind === "atomicfence") return { symbol: "◇", label: "Fence", className: "event-neutral" };
  if (event.kind === "atomicrmw") return { symbol: "◇", label: "RMW", className: "event-neutral" };
  if (event.kind === "check" && event.passed === false) return { symbol: "✕",
    label: evidenceQualified ? "Failed check" : "Recorded failed check · process-unproved", className: "event-failed" };
  if (event.kind === "check" && !evidenceQualified) return { symbol: "—", label: "Check unverified", className: "event-unknown" };
  if (event.kind === "check" && event.passed === null) return { symbol: "—", label: "Check unknown", className: "event-unknown" };
  return { symbol: "·", label: "", className: "event-neutral" };
}

// Positions refer to the validated presentation order, not elapsed time
export function eventWindow(total: number, cursor: number, requestedStart?: number): WindowRange {
  if (total === 0) return { start: 0, end: 0, before: 0, after: 0, future: 0 };
  const lastStart = Math.max(1, total - EVENT_WINDOW_SIZE + 1);
  const automatic = Math.floor(Math.max(0, cursor - 1) / EVENT_WINDOW_SIZE) * EVENT_WINDOW_SIZE + 1;
  const start = Math.max(1, Math.min(requestedStart ?? automatic, lastStart));
  const end = Math.min(total, start + EVENT_WINDOW_SIZE - 1);
  return { start, end, before: start - 1, after: total - end, future: Math.max(0, end - Math.max(start - 1, cursor)) };
}

export function laneColumn(index: number, start: number, end: number): number | null {
  return index >= start && index <= end ? index - start + 1 : null;
}

function endpoint(node: GraphLayout["nodes"][number], other: GraphLayout["nodes"][number]): Endpoint {
  return { nodeId: node.id, x: node.x + (other.x >= node.x ? node.width : 0), y: node.y + 18 };
}

function nodeForEvidence(graph: GraphProjection, layout: GraphLayout, kind: "resource" | "callable", id: string) {
  const node = graph.nodes.find((entry) => entry.kind === kind && entry.evidence.some((evidence) => evidence.id === id));
  return node ? layout.nodes.find((box) => box.id === node.id) : undefined;
}

type ResourceFocus = Extract<Focus, { kind: "resource" | "instance" }>;
type ResourceAccess = TraceEvent & { resourceInstanceId: string };

function isResourceFocus(focus: Focus | null): focus is ResourceFocus {
  return focus !== null && (focus.kind === "resource" || focus.kind === "instance");
}

function isResourceAccess(event: TraceEvent | undefined): event is ResourceAccess {
  return !!event && (event.kind === "valueread" || event.kind === "valuewrite") && event.resourceInstanceId !== null;
}

function executingCallable(index: TraceIndex, event: ResourceAccess): string | null {
  const call = event.callId ? index.callsById.get(event.callId) : undefined;
  const site = event.siteId ? index.sitesById.get(event.siteId) : undefined;
  return call?.callableId ?? site?.callableId ?? null;
}

function accessNodes(index: TraceIndex, event: ResourceAccess, graph: GraphProjection, layout: GraphLayout):
  { resource: GraphLayout["nodes"][number]; callable: GraphLayout["nodes"][number] } | null {
  // A source spelling alone cannot identify the observed object
  const instance = index.instancesById.get(event.resourceInstanceId);
  const callableId = executingCallable(index, event);
  if (!instance || !callableId) return null;
  const resource = nodeForEvidence(graph, layout, "resource", instance.resourceId);
  const callable = nodeForEvidence(graph, layout, "callable", callableId);
  return resource && callable ? { resource, callable } : null;
}

export function transferForEvent(index: TraceIndex, focus: Focus | null, event: TraceEvent | undefined,
  graph: GraphProjection, layout: GraphLayout): { from: Endpoint; to: Endpoint } | null {
  if (!isResourceFocus(focus) || !isResourceAccess(event) || !matchesFocus(index, focus, event)) return null;
  const nodes = accessNodes(index, event, graph, layout);
  if (!nodes) return null;
  const from = event.kind === "valueread" ? nodes.resource : nodes.callable;
  const to = event.kind === "valueread" ? nodes.callable : nodes.resource;
  return { from: endpoint(from, to), to: endpoint(to, from) };
}

export function knownCallEdge(index: TraceIndex, event: TraceEvent): boolean {
  if (event.kind === "scopeexit") return index.observedReturns.has(event.id);
  return event.kind === "scopeenter" && event.callId !== null && index.observedParents.has(event.callId);
}
