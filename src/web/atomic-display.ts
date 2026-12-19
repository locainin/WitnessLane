// Formats recorded compare-exchange observations
// Shows success, failure and observed bit values
// Supplies compact labels for the interaction flow

import type { TraceEvent } from "../core/trace";

export function compareExchangeLabel(event: TraceEvent): string {
  const atomic = event.atomic;
  if (!atomic) return "Compare-exchange";
  return atomic.success ? `CAS succeeded · observed ${atomic.observedOld} · wrote ${atomic.desired} · expected ${atomic.expectedBefore}`
    : `CAS failed · saw ${atomic.observedOld} · expected ${atomic.expectedBefore} · desired ${atomic.desired} · no write`;
}

export function atomicRmwLabel(event: TraceEvent): string {
  const operation = event.rmw;
  if (!operation) return "Atomic update";
  const name = operation.operation === "exchange" ? "Exchange" : operation.operation === "fetch-or" ? "Fetch-or" : "Fetch-add";
  return `${name} · observed ${event.value ?? "unknown"} · operand ${operation.operand} · wrote ${operation.result}`;
}

export function accessSummary(event: TraceEvent): string {
  if (event.atomic) return `Last observed CAS · ${event.atomic.success ? `wrote ${event.atomic.desired}` : "no write"} · observed ${event.atomic.observedOld}`;
  if (event.rmw) return atomicRmwLabel(event);
  return `Last observed ${event.kind === "valueread" ? "read" : "write"} · ${event.value ?? "unknown"}`;
}
