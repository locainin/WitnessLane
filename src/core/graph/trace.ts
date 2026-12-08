// Builds graph facts from a validated execution trace
// Links recorded sites, callables and resources
// Preserves source evidence for graph selection

import type { ValidatedTrace } from "../trace";
import type { GraphEdge, GraphNode } from "./index";

function traceNodes(trace: ValidatedTrace): { nodes: GraphNode[]; callables: Map<string, GraphNode>; resources: Map<string, GraphNode> } {
  const nodes: GraphNode[] = [];
  const callables = new Map<string, GraphNode>();
  const resources = new Map<string, GraphNode>();
  for (const callable of trace.bundle.callables) {
    const node: GraphNode = { id: `trace-callable:${callable.id}`, kind: "callable", label: callable.name,
      detail: `Callable · line ${callable.range.startLine}`, language: callable.language,
      evidence: [{ id: callable.id, sourceId: callable.sourceId, range: callable.range }], rows: [] };
    nodes.push(node); callables.set(callable.id, node);
  }
  for (const resource of trace.bundle.resources) {
    const node: GraphNode = { id: `trace-resource:${resource.id}`, kind: "resource", label: resource.name,
      detail: `Resource · line ${resource.range.startLine}`, language: null,
      evidence: [{ id: resource.id, sourceId: resource.sourceId, range: resource.range }], rows: [] };
    nodes.push(node); resources.set(resource.id, node);
  }
  return { nodes, callables, resources };
}

function addSite(site: ValidatedTrace["bundle"]["siteMap"][number], nodes: ReturnType<typeof traceNodes>, edges: GraphEdge[]): void {
  const callable = site.callableId ? nodes.callables.get(site.callableId) : undefined;
  const resource = site.resourceId ? nodes.resources.get(site.resourceId) : undefined;
  const evidence = { id: site.id, sourceId: site.sourceId, range: site.range };
  if (callable && resource) {
    const id = `trace-site:${site.id}`;
    // Site associations do not assert a call, alias, or execution by themselves
    edges.push({ id, kind: "site", status: "source", label: site.label, contextId: null, evidence: [evidence],
      from: { nodeId: callable.id, rowId: `${id}:from` }, to: { nodeId: resource.id, rowId: `${id}:to` } });
  } else {
    const node = callable ?? resource;
    if (node) node.rows.push({ id: `trace-site-row:${site.id}`, label: site.label, evidence: [evidence] });
  }
}

export function traceGraphFacts(trace: ValidatedTrace): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes = traceNodes(trace);
  const edges: GraphEdge[] = [];
  for (const site of trace.bundle.siteMap) addSite(site, nodes, edges);
  return { nodes: nodes.nodes, edges };
}
