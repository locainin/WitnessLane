// Defines shared graph nodes, edges and selection identities
// Builds projections from inspected and recorded facts
// Bounds graph size while preserving evidence references

import type { Language, SourceFacts, SourceRange, SourceRelationship } from "../source/protocol";
import type { ValidatedTrace } from "../trace";
import { graphFacts } from "./facts";
import { MAX_GRAPH_EDGES, MAX_GRAPH_NODES, RESERVED_RECORDED_CALLS } from "./limits";
import { traceGraphFacts } from "./trace";
export { projectObservedCalls, type ObservedCall } from "./observed";

export type GraphSelection = { kind: "event" | "lock" | "source"; id: string };
export type GraphSelectionInput = string | GraphSelection;

export function matchesGraphSelection(target: GraphSelection, selection: GraphSelectionInput | null): boolean {
  return typeof selection === "string" ? target.id === selection : selection !== null && target.kind === selection.kind && target.id === selection.id;
}

export type GraphEvidence = { id: string; range: SourceRange; sourceId?: string };
export type GraphRow = { id: string; label: string; evidence: GraphEvidence[] };
export type GraphNode = {
  id: string;
  kind: "callable" | "resource" | "external" | "unresolved";
  label: string;
  detail: string;
  displayDetail?: string;
  buildUnconfirmed?: boolean;
  selection?: GraphSelection;
  pinnable?: boolean;
  language: Language | null;
  declaration?: boolean;
  evidence: GraphEvidence[];
  rows: GraphRow[];
};
export type GraphEdge = {
  id: string;
  kind: "call" | "callback" | "binding" | "access" | "symbol" | "encloses" | "parameter" | "site";
  status: "source" | "candidate" | "unresolved" | "recorded";
  from: { nodeId: string; rowId: string };
  to: { nodeId: string; rowId: string };
  label: string;
  contextId: string | null;
  buildUnconfirmed?: boolean;
  evidence: GraphEvidence[];
  selection?: GraphSelection;
};
export type GraphProjection = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  focusId: string | null;
  omittedNodes: number;
  omittedEdges: number;
  omittedSites: number;
};
export type GraphOptions = {
  focusId?: string;
  mode?: "focus" | "expanded" | "all";
  showExternal?: boolean;
};

const MAX_SITE_ROWS = 80;
type FullGraph = { nodes: GraphNode[]; edges: GraphEdge[] };

function matchesNode(node: GraphNode, id: string | null): boolean {
  return node.id === id || node.evidence.some((item) => item.id === id) ||
    node.rows.some((row) => row.evidence.some((item) => item.id === id));
}

function matchesEdge(edge: GraphEdge, id: string | null): boolean {
  return edge.id === id || edge.evidence[0]?.id === id;
}

function hasFocus(full: FullGraph, id: string): boolean {
  return full.nodes.some((node) => matchesNode(node, id)) || full.edges.some((edge) => matchesEdge(edge, id));
}

function isCrossing(item: SourceRelationship, edges: GraphEdge[]): boolean {
  return item.kind === "direct-call" && item.toId !== null && item.toLanguage !== null &&
    item.fromLanguage !== item.toLanguage && edges.some((edge) => edge.evidence[0]?.id === item.id);
}

function initialFocus(facts: SourceFacts, full: FullGraph, requested?: string): string | null {
  if (requested && hasFocus(full, requested)) return requested;
  const crossing = facts.relationships.find((item) => isCrossing(item, full.edges));
  return crossing?.id ?? facts.resources[0]?.id ?? facts.functions[0]?.id ?? null;
}

function expandNodes(selected: Set<string>, edges: GraphEdge[], edge: GraphEdge | undefined, options: GraphOptions): void {
  const hops = options.mode === "expanded" ? 2 : 1;
  for (let hop = 0; hop < hops; hop++) {
    const previous = new Set(selected);
    for (const item of edges) {
      if (item.kind === "symbol" && options.mode !== "expanded" && item !== edge) continue;
      if (!previous.has(item.from.nodeId) && !previous.has(item.to.nodeId)) continue;
      selected.add(item.from.nodeId);
      selected.add(item.to.nodeId);
    }
  }
}

function includeCallBindings(selected: Set<string>, edges: GraphEdge[]): void {
  const calls = new Set(edges.filter((edge) => edge.kind === "call" && selected.has(edge.from.nodeId) &&
    selected.has(edge.to.nodeId)).map((edge) => edge.evidence[0]?.id));
  for (const edge of edges) {
    if (edge.kind !== "binding" || !edge.contextId || !calls.has(edge.contextId)) continue;
    selected.add(edge.from.nodeId);
    selected.add(edge.to.nodeId);
  }
}

function includeResources(selected: Set<string>, edges: GraphEdge[]): void {
  // Resource sites belong to the callable neighborhood, not only to the two focus endpoints
  for (const edge of edges) {
    if ((edge.kind === "access" || edge.kind === "parameter") && selected.has(edge.from.nodeId)) selected.add(edge.to.nodeId);
  }
  includeCallBindings(selected, edges);
}

function includeFocusedBindings(selected: Set<string>, edges: GraphEdge[], focusId: string | null): void {
  // Address binding is scoped to a call site, even when neither resource is a call endpoint
  for (const edge of edges) {
    if (edge.kind !== "binding" || edge.contextId !== focusId) continue;
    selected.add(edge.from.nodeId);
    selected.add(edge.to.nodeId);
  }
}

function selectNodes(nodes: GraphNode[], edges: GraphEdge[], focusId: string | null, options: GraphOptions): Set<string> {
  if (options.mode === "all") return new Set(nodes.map((node) => node.id));
  const selected = new Set<string>();
  // Prefer an entity over structural edges that cite that same entity as evidence
  const node = nodes.find((item) => item.kind !== "external" && item.kind !== "unresolved" && matchesNode(item, focusId));
  const edge = node ? undefined : edges.find((item) => matchesEdge(item, focusId));
  if (node) selected.add(node.id);
  if (edge) { selected.add(edge.from.nodeId); selected.add(edge.to.nodeId); }
  expandNodes(selected, edges, edge, options);
  includeResources(selected, edges);
  includeFocusedBindings(selected, edges, focusId);
  return selected;
}

function collapsed(node: GraphNode): boolean {
  return node.kind === "external" || node.kind === "unresolved" || !!node.declaration;
}

function showNode(node: GraphNode, focusId: string | null, options: GraphOptions, focusedEdge?: GraphEdge): boolean {
  if (options.showExternal ?? options.mode === "all") return true;
  if (matchesNode(node, focusId)) return true;
  if (options.focusId && focusedEdge && (node.id === focusedEdge.from.nodeId || node.id === focusedEdge.to.nodeId)) return true;
  return !collapsed(node);
}

function visibleCandidates(full: FullGraph, focusId: string | null, options: GraphOptions, focusedEdge?: GraphEdge): GraphNode[] {
  const selected = selectNodes(full.nodes, full.edges, focusId, options);
  const candidates = full.nodes.filter((node) => selected.has(node.id) && showNode(node, focusId, options, focusedEdge));
  // Keep selected entities and focused edge endpoints when the neighborhood reaches the cap
  const priority = new Set(focusedEdge ? [focusedEdge.from.nodeId, focusedEdge.to.nodeId] :
    candidates.filter((node) => matchesNode(node, focusId)).map((node) => node.id));
  return [...candidates.filter((node) => priority.has(node.id)), ...candidates.filter((node) => !priority.has(node.id))].slice(0, MAX_GRAPH_NODES);
}

function withSiteRows(visibleNodes: GraphNode[], focusId: string | null): { nodes: GraphNode[]; count: number } {
  const siteRows = visibleNodes.flatMap((node) => node.rows);
  const focusedRows = siteRows.filter((row) => row.evidence.some((item) => item.id === focusId));
  const visibleRows = [...focusedRows, ...siteRows.filter((row) => !focusedRows.includes(row))].slice(0, MAX_SITE_ROWS);
  const visibleRowIds = new Set(visibleRows.map((row) => row.id));
  const nodes = visibleNodes.map((node) => {
    const rows = node.rows.filter((row) => visibleRowIds.has(row.id));
    return { ...node, evidence: [...node.evidence, ...rows.flatMap((row) => row.evidence)], rows };
  });
  return { nodes, count: visibleRows.length };
}

function visibleEdges(full: FullGraph, byId: Map<string, GraphNode>, options: GraphOptions, limit: number, focusedEdge?: GraphEdge): GraphEdge[] {
  const eligible = full.edges.filter((edge) => byId.has(edge.from.nodeId) && byId.has(edge.to.nodeId) &&
    (edge.kind !== "symbol" || options.mode === "expanded" || options.mode === "all" || edge === focusedEdge));
  return [...eligible.filter((edge) => edge === focusedEdge), ...eligible.filter((edge) => edge !== focusedEdge)].slice(0, limit);
}

function attachPorts(edges: GraphEdge[], byId: Map<string, GraphNode>): void {
  for (const edge of edges) {
    byId.get(edge.from.nodeId)!.rows.push({ id: edge.from.rowId, label: edge.label, evidence: edge.evidence });
    byId.get(edge.to.nodeId)!.rows.push({ id: edge.to.rowId, label: edge.label, evidence: edge.evidence });
  }
}

function projectView(full: FullGraph, focusId: string | null, options: GraphOptions, edgeLimit = MAX_GRAPH_EDGES): GraphProjection {
  const focusedEdge = full.edges.find((edge) => matchesEdge(edge, focusId));
  const visible = withSiteRows(visibleCandidates(full, focusId, options, focusedEdge), focusId);
  const nodes = visible.nodes;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const edges = visibleEdges(full, byId, options, edgeLimit, focusedEdge);
  attachPorts(edges, byId);
  const omittedSites = full.nodes.reduce((count, node) => count + node.rows.length, 0) - visible.count;
  return { nodes, edges, focusId, omittedNodes: full.nodes.length - nodes.length, omittedEdges: full.edges.length - edges.length, omittedSites };
}

export function projectGraph(facts: SourceFacts, options: GraphOptions = {}): GraphProjection {
  const full = graphFacts(facts);
  return projectView(full, initialFocus(facts, full, options.focusId), options);
}

export function projectTraceGraph(trace: ValidatedTrace, options: GraphOptions = {}): GraphProjection {
  const full = traceGraphFacts(trace);
  const requested = options.focusId;
  const exists = requested && hasFocus(full, requested);
  const focusId = exists ? requested : full.nodes.find((node) => node.kind === "resource")?.evidence[0]?.id ??
    full.nodes[0]?.evidence[0]?.id ?? null;
  // Reserve space for recorded call links without moving source cards during replay
  return projectView(full, focusId, options, MAX_GRAPH_EDGES - RESERVED_RECORDED_CALLS);
}
