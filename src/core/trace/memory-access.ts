// Classifies recorded events that access a memory range
// Includes scalar reads, writes and compare-exchanges
// Shared by focus, indexing and evidence views

import type { TraceEvent } from "../trace";

export function isMemoryAccess(event: Pick<TraceEvent, "kind">): boolean {
  return event.kind === "valueread" || event.kind === "valuewrite" || event.kind === "atomiccompareexchange" || event.kind === "atomicrmw";
}

// The exclusive end can be one byte beyond the largest native address
export function nativeRangeFits(address: string, width: string | number): boolean {
  return BigInt(address) + BigInt(width) <= 1n << 64n;
}
