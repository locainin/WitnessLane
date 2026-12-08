// Displays recorded context around an application check
// Uses the current replay prefix for nearby accesses
// Labels surrounding observations without asserting causation

import type { ReplayState } from "../../core/replay";
import type { TraceBundle, TraceEvent } from "../../core/trace";
import { traceIndex, type TraceIndex } from "../../core/trace/indexing";
import { isMemoryAccess } from "../../core/trace/memory-access";
import { atomicRmwLabel, compareExchangeLabel } from "../atomic-display";
import { boundedText, element } from "../display";
import { action, eventName } from "../event-display";
import { threadToken } from "../visual-encoding";

type Site = TraceBundle["siteMap"][number];

export function isPredicateCheck(trace: TraceBundle, site: Site | undefined): boolean {
  if (site?.checkKind) return site.checkKind === "predicate";
  // Older captures tagged predicate results through their probe labels
  return trace.instrumentation.name === "syntax-native-probes" && trace.instrumentation.version === "1"
    && ((site?.language === "c" && site.label === "success check")
      || (site?.language === "rust" && site.label === "equality check"));
}

export function predicateValue(value: string): string {
  return value === "0" ? "0 (false)" : value === "1" ? "1 (true)" : value;
}

function sourceExcerpt(trace: TraceBundle, site: Site | undefined): HTMLElement | undefined {
  if (!site) return;
  const mapping = site.original ?? { sourceId: site.sourceId, range: site.range };
  const source = trace.sources.find((item) => item.id === mapping.sourceId);
  if (!source) return;
  const text = source.text.slice(mapping.range.start, mapping.range.end);
  if (!text.trim()) return;
  const excerpt = element("div"); excerpt.className = "check-source";
  excerpt.append(element("span", "Recorded check source"), element("code", boundedText(text, 512)));
  return excerpt;
}

function accessRow(index: TraceIndex, event: TraceEvent, select: (event: TraceEvent) => void): HTMLButtonElement {
  const site = index.sitesById.get(event.siteId ?? "");
  const sourceResource = index.resourcesById.get(site?.resourceId ?? "");
  const instance = index.instancesById.get(event.resourceInstanceId ?? "");
  const observedResource = index.resourcesById.get(instance?.resourceId ?? "");
  const resource = sourceResource ?? observedResource;
  const token = threadToken(index.trace, event.threadId);
  const row = action("", () => select(event));
  row.className = `check-history-event ${token.className}`;
  row.dataset["eventId"] = event.id;
  const operation = element("span"); operation.className = "check-history-operation";
  operation.append(element("strong", `${eventName(event)} · ${boundedText(resource?.name || resource?.id || "Resource unknown", 80)}`),
    element("small", boundedText(site?.label ?? "Source site unknown", 80)));
  if (sourceResource && observedResource && sourceResource.id !== observedResource.id) {
    operation.append(element("small", `Observed object: ${boundedText(observedResource.name || observedResource.id, 80)}`));
  }
  const thread = element("span", token.label); thread.className = "check-history-thread";
  const value = element("code", event.atomic ? compareExchangeLabel(event) : event.rmw ? atomicRmwLabel(event) : event.value ?? "unknown"); value.className = "check-history-value";
  row.append(thread, operation, value);
  return row;
}

export function recentMemoryAccesses(state: ReplayState, check: TraceEvent): TraceEvent[] {
  const index = traceIndex(state.trace);
  const accesses: TraceEvent[] = [];
  // Stop at the selected check, even when the replay cursor is farther ahead
  const position = index.eventPositions.get(check.id) ?? 0;
  for (let i = Math.min(position - 2, state.events.length - 1); i >= 0 && accesses.length < 8; i--) {
    const event = state.events[i]!;
    if (isMemoryAccess(event)) accesses.push(event);
  }
  return accesses.reverse();
}

export function renderCheckHistory(state: ReplayState, check: TraceEvent, select: (event: TraceEvent) => void): HTMLElement {
  const index = traceIndex(state.trace);
  const site = index.sitesById.get(check.siteId ?? "");
  const section = element("section"); section.className = "check-history";
  section.setAttribute("aria-label", "Recent memory accesses before check");
  const status = check.passed === null ? "Unknown" : check.passed ? "Passed" : "Failed";
  section.append(element("h3", `Recent recorded accesses · ${status}`));
  const excerpt = sourceExcerpt(state.trace.bundle, site);
  if (excerpt) section.append(excerpt);
  const accesses = recentMemoryAccesses(state, check);
  if (accesses.length) {
    const list = element("div"); list.className = "check-history-list";
    for (const event of accesses) list.append(accessRow(index, event, select));
    section.append(list);
  } else section.append(element("p", "No memory accesses in this recorded prefix."));
  section.append(element("p", "Presentation order only; nearby records do not establish cause, memory order, or which write a read observed."));
  return section;
}
