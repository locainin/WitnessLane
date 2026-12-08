// Builds thread lanes for the focused interaction scene
// Formats recent operations and their source locations
// Reports events and threads hidden from this view

import type { ReplayState } from "../../core/replay";
import type { TraceEvent } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import { formatHexAddress, language } from "../display";
import { eventName } from "../event-display";
import { threadToken } from "../visual-encoding";
import type { Picture } from "./picture";
import { isMemoryAccess } from "../../core/trace/memory-access";
import { atomicRmwLabel, compareExchangeLabel } from "../atomic-display";

export function laneOmissions(events: readonly TraceEvent[], lanes: Picture["lanes"]): string {
  const hiddenEvents = events.length - lanes.reduce((total, lane) => total + lane.operations.length, 0);
  const hiddenThreads = new Set(events.map(event => event.threadId)).size - lanes.length;
  return hiddenEvents > 0 ? `${hiddenEvents} events hidden from this view${hiddenThreads > 0 ? ` · ${hiddenThreads} threads hidden from this view` : ""}` : "";
}

export function eventLanes(state: ReplayState, events: readonly TraceEvent[], select: (event: TraceEvent) => void,
  linked: (event: TraceEvent) => boolean, showResource = false, maxOperations = 5): Picture["lanes"] {
  const index = traceIndex(state.trace);
  const last = state.events.at(-1);
  const lanes = new Map<string, TraceEvent[]>();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    const lane = lanes.get(event.threadId);
    if (lane) { if (lane.length < maxOperations) lane.unshift(event); }
    else if (lanes.size < 4) lanes.set(event.threadId, [event]);
  }
  return [...lanes].sort(([a], [b]) => a.localeCompare(b)).map(([tid, items]): Picture["lanes"][number] => {
    // Only the selected access links to the object; nearby events do not identify its source
    const memory = items.find(op => op.id === last?.id && linked(op) && isMemoryAccess(op));
    const t = threadToken(state.trace, tid);
    return { thread: t.label, color: t.className, source: `Native thread ${index.trace.bundle.threads.find(t => t.id === tid)?.nativeId ?? "unknown"}`,
      operations: items.map(op => {
        const site = index.sitesById.get(op.siteId ?? "");
        let label = op.kind === "atomiccompareexchange" ? compareExchangeLabel(op) : op.kind === "atomicrmw" ? atomicRmwLabel(op) : op.kind === "valueread" || op.kind === "valuewrite"
          ? `${op.kind === "valueread" ? "READ" : "WRITE"} ${op.value ?? "?"}`
          : op.kind === "pointervalue" ? `PTR ${op.value === null ? "?" : formatHexAddress(op.value)}` : eventName(op);
        if (showResource && isMemoryAccess(op)) {
          const instance = index.instancesById.get(op.resourceInstanceId ?? "");
          const resource = index.resourcesById.get(instance?.resourceId ?? "");
          label += ` · ${resource?.name || resource?.id || "Object unknown"}`;
        }
        const where = site ? `${language(site.language)} · ${site.label} · line ${(site.original ?? site).range.startLine}` : t.label;
        const source = site ? language(site.language) : "";
        const context = site && op.atomic ? `line ${(site.original ?? site).range.startLine}`
          : site ? index.callablesById.get(site.callableId ?? "")?.name ?? site.label : "";
        return { eventId: op.id, label, functionName: source ? `${source} · ${context}` : "", location: where,
          current: op.id === last?.id, select: () => select(op) };
      }),
      ...(memory && (memory.kind === "valueread" || memory.kind === "valuewrite") && memory === last && memory.value !== null ? { transfer: memory.value } : {}),
      active: !!last && items.some(item => item.id === last.id),
      direction: memory?.kind === "atomicrmw" ? "atomic" : memory?.kind === "atomiccompareexchange" ? memory.atomic?.success ? "atomic" : "read"
        : memory?.kind === "valueread" ? "read" : memory?.kind === "valuewrite" ? "write" : "context" };
  });
}
