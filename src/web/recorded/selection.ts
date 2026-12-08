// Relates selected source evidence to recorded events
// Finds sites at a source offset and related graph items
// Includes observed resource instances in highlighting

import type { TraceBundle, TraceEvent, ValidatedTrace } from "../../core/trace";
import type { GraphSelection } from "../../core/graph";
import { traceIndex } from "../../core/trace/indexing";

export function eventMatchesEvidence(trace: ValidatedTrace, event: TraceEvent, id: string): boolean {
  const index = traceIndex(trace);
  const site = event.siteId ? index.sitesById.get(event.siteId) : undefined;
  const call = event.callId ? index.callsById.get(event.callId) : undefined;
  const instance = event.resourceInstanceId ? index.instancesById.get(event.resourceInstanceId) : undefined;
  return [event.siteId, site?.callableId, call?.callableId, site?.resourceId, instance?.resourceId].includes(id);
}

export function siteAtOffset(trace: { readonly bundle: { readonly siteMap: readonly TraceBundle["siteMap"][number][] } },
  sourceId: string, offset: number, original: boolean): TraceBundle["siteMap"][number] | undefined {
  const matches = trace.bundle.siteMap.flatMap((site) => {
    const location = original ? site.original : { sourceId: site.sourceId, range: site.range };
    return location && location.sourceId === sourceId && location.range.start <= offset && offset < location.range.end
      ? [{ site, size: location.range.end - location.range.start }] : [];
  }).sort((left, right) => left.size - right.size);
  // Equally specific sites leave the source selection unresolved
  if (matches[0] && matches[1]?.size === matches[0].size) return undefined;
  return matches[0]?.site;
}

export function relatedEvidence(trace: ValidatedTrace, event: TraceEvent | undefined): GraphSelection[] {
  if (!event) return [];
  const index = traceIndex(trace);
  const site = index.sitesById.get(event.siteId ?? "");
  const instance = index.instancesById.get(event.resourceInstanceId ?? "");
  const sources = [...new Set([site?.callableId, site?.resourceId, instance?.resourceId].filter((id): id is string => !!id))];
  const entry = event.callId ? index.invocationsByCall.get(event.callId) : undefined;
  // Runtime identifiers are separate namespaces, including on imported traces.
  const events = new Set([event.id, ...(entry ? [entry.id] : [])]);
  return [
    ...sources.map((id): GraphSelection => ({ kind: "source", id })),
    ...[...events].map((id): GraphSelection => ({ kind: "event", id })),
  ];
}
