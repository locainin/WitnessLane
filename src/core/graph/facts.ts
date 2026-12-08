// Projects inspected source facts into graph nodes and edges
// Connects calls, parameters and resource access evidence
// Keeps build participation and unresolved relationships visible

import type { Language, SourceFacts, SourceRange, SourceRelationship } from "../source/protocol";
import type { GraphEdge, GraphEvidence, GraphNode } from "./index";

type GraphFacts = { nodes: GraphNode[]; edges: GraphEdge[] };
type Builder = { nodes: Map<string, GraphNode>; edges: GraphEdge[] };

function evidence(fact: { id: string; range: SourceRange }): GraphEvidence {
  return { id: fact.id, range: fact.range };
}

function addEdge(graph: Builder, edge: Omit<GraphEdge, "from" | "to">, from: string, to: string): void {
  graph.edges.push({ ...edge, from: { nodeId: from, rowId: `${edge.id}:from` },
    to: { nodeId: to, rowId: `${edge.id}:to` } });
}

// Graph IDs identify cards while evidence IDs remain the original source facts
const functionId = (id: string) => `function:${id}`;
const resourceId = (id: string) => `resource:${id}`;

function buildUnconfirmed(facts: SourceFacts, fact: { language: Language; range: SourceRange }): boolean {
  // The innermost region owns the fact, including code detected inside a comment
  const region = facts.regions.filter((item) => item.language === fact.language && item.range.start <= fact.range.start &&
    item.range.end >= fact.range.end).sort((a, b) => (a.range.end - a.range.start) - (b.range.end - b.range.start))[0];
  return !region || region.status !== "resolved" || region.buildParticipation !== "source";
}

function context(fact: { conditional: boolean }, unconfirmed: boolean): string {
  const notes = [unconfirmed ? "build participation unconfirmed" : "",
    fact.conditional ? "conditional compilation unresolved" : ""].filter(Boolean);
  return notes.length ? ` · ${notes.join(" · ")}` : "";
}

function addNodes(facts: SourceFacts, nodes: Map<string, GraphNode>): void {
  for (const fn of facts.functions) {
    const signature = `${fn.kind === "declaration" ? "declaration · " : ""}${fn.signature}`;
    const unconfirmed = buildUnconfirmed(facts, fn);
    nodes.set(functionId(fn.id), { id: functionId(fn.id), kind: "callable", label: fn.name,
      detail: `${signature}${context(fn, unconfirmed)}`, displayDetail: `${signature}${context(fn, false)}`,
      ...(unconfirmed ? { buildUnconfirmed: true } : {}),
      language: fn.language, declaration: fn.kind === "declaration", evidence: [evidence(fn)], rows: [] });
  }
  for (const resource of facts.resources) {
    const declaration = `${resource.declaredType} · ${resource.storage}`;
    const unconfirmed = buildUnconfirmed(facts, resource);
    nodes.set(resourceId(resource.id), { id: resourceId(resource.id), kind: "resource", label: resource.name,
      detail: `${declaration}${context(resource, unconfirmed)}`, displayDetail: `${declaration}${context(resource, false)}`,
      ...(unconfirmed ? { buildUnconfirmed: true } : {}),
      language: resource.language, evidence: [evidence(resource)], rows: [] });
  }
}

function addClosures(facts: SourceFacts, graph: Builder): void {
  // A closure's parent and a parameter's owner describe source structure, not execution
  for (const fn of facts.functions) {
    if (!fn.parentId || !graph.nodes.has(functionId(fn.parentId))) continue;
    const unconfirmed = buildUnconfirmed(facts, fn);
    addEdge(graph, { id: `encloses:${fn.id}`, kind: "encloses", status: fn.conditional || unconfirmed ? "candidate" : "source",
      ...(unconfirmed ? { buildUnconfirmed: true } : {}),
      label: "contains closure", contextId: null, evidence: [evidence(fn)] }, functionId(fn.parentId), functionId(fn.id));
  }
}

function addParameters(facts: SourceFacts, graph: Builder): void {
  for (const resource of facts.resources) {
    if (resource.kind !== "pointer-parameter" || !resource.ownerId || !graph.nodes.has(functionId(resource.ownerId))) continue;
    const unconfirmed = buildUnconfirmed(facts, resource);
    addEdge(graph, { id: `parameter:${resource.id}`, kind: "parameter", status: resource.conditional || unconfirmed ? "candidate" : "source",
      ...(unconfirmed ? { buildUnconfirmed: true } : {}),
      label: "pointer parameter", contextId: null, evidence: [evidence(resource)] }, functionId(resource.ownerId), resourceId(resource.id));
  }
}

function relationshipTarget(graph: Builder, relationship: SourceRelationship): string {
  if (relationship.toId) return functionId(relationship.toId);
  if (relationship.kind !== "direct-call" && relationship.kind !== "unresolved-indirect") return "";
  const id = `target:${relationship.id}`;
  graph.nodes.set(id, { id, kind: relationship.resolution === "external" ? "external" : "unresolved",
    label: relationship.symbol, detail: relationship.reason, language: null, evidence: [evidence(relationship)], rows: [] });
  return id;
}

function addRelationship(facts: SourceFacts, graph: Builder, relationship: SourceRelationship): void {
  const from = functionId(relationship.fromId);
  const node = graph.nodes.get(from);
  if (!node) return;
  if (relationship.kind === "declares") {
    node.evidence.push(evidence(relationship));
    return;
  }
  const to = relationshipTarget(graph, relationship);
  if (!graph.nodes.has(to)) return;
  const kind = relationship.kind === "callback-argument" ? "callback" :
    relationship.kind === "symbol-match" ? "symbol" : "call";
  const label = kind === "callback" ? "callback supplied" : kind === "symbol" ? "symbol candidate" : "source call";
  const unconfirmed = buildUnconfirmed(facts, { language: relationship.fromLanguage, range: relationship.range });
  addEdge(graph, { id: `relationship:${relationship.id}`, kind, status: relationship.status,
    label, contextId: null, evidence: [evidence(relationship)], ...(unconfirmed ? { buildUnconfirmed: true } : {}) }, from, to);
}

function addAccesses(facts: SourceFacts, graph: Builder): void {
  for (const access of facts.accesses) {
    const from = functionId(access.callerId);
    const to = resourceId(access.resourceId);
    if (!graph.nodes.has(from) || !graph.nodes.has(to)) continue;
    const unconfirmed = buildUnconfirmed(facts, access);
    addEdge(graph, { id: `access:${access.id}`, kind: "access", status: access.conditional || unconfirmed ? "candidate" : "source",
      ...(unconfirmed ? { buildUnconfirmed: true } : {}),
      label: access.kind.replaceAll("-", " "), contextId: null, evidence: [evidence(access)] }, from, to);
  }
}

function addBindings(facts: SourceFacts, graph: Builder): void {
  const relationships = new Map(facts.relationships.map((item) => [item.id, item]));
  for (const binding of facts.bindings) {
    const from = resourceId(binding.resourceId);
    const to = resourceId(binding.parameterId);
    const call = relationships.get(binding.callId);
    if (!graph.nodes.has(from) || !graph.nodes.has(to) || !call) continue;
    const unconfirmed = buildUnconfirmed(facts, { language: call.fromLanguage, range: binding.range });
    addEdge(graph, { id: `binding:${binding.id}`, kind: "binding", status: binding.status === "candidate" || call.status !== "source" ||
      unconfirmed ? "candidate" : "source", ...(unconfirmed ? { buildUnconfirmed: true } : {}),
      label: `argument ${binding.argumentIndex + 1} address`, contextId: binding.callId,
      evidence: [evidence(binding), evidence(call)] }, from, to);
  }
}

export function graphFacts(facts: SourceFacts): GraphFacts {
  const graph: Builder = { nodes: new Map(), edges: [] };
  addNodes(facts, graph.nodes);
  addClosures(facts, graph);
  addParameters(facts, graph);
  for (const relationship of facts.relationships) addRelationship(facts, graph, relationship);
  addAccesses(facts, graph);
  addBindings(facts, graph);
  return { nodes: [...graph.nodes.values()], edges: graph.edges };
}
