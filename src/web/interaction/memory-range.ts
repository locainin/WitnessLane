// Builds a focused scene for one recorded address range
// Shows matching accesses from the current replay prefix
// Keeps address matches distinct from object lifetime

import { memorySpanMatcher, type AddressSpan } from "../../core/replay/evidence-query";
import type { ReplayState } from "../../core/replay";
import type { TraceEvent } from "../../core/trace";
import { eventLanes, laneOmissions } from "./lanes";
import type { Picture } from "./picture";
import { isMemoryAccess } from "../../core/trace/memory-access";
import { accessSummary } from "../atomic-display";

// A matched address does not establish the lifetime of an object at that address
export function memoryRangePicture(state: ReplayState, select: (event: TraceEvent) => void, range: AddressSpan): Picture {
  const matches = memorySpanMatcher(range);
  const events = state.events.filter((event) =>
    (event.kind === "pointervalue" || isMemoryAccess(event)) && matches(event));
  const access = events.findLast(isMemoryAccess);
  const bytes = BigInt(range.endExclusive) - BigInt(range.start);
  // Keep the selected transition in view during runs with many repeated CAS operations
  const lanes = eventLanes(state, events, select, matches, false, access?.atomic ? 3 : 5);
  return {
    title: "Following recorded address",
    lanes,
    object: bytes === 1n ? "Byte address" : `${bytes}-byte range`,
    address: range.start,
    value: access
      ? accessSummary(access)
      : events.length ? "No access value recorded" : "No observation yet",
    note: ["Matched address · lifetime unresolved", "Replay order does not identify which write a read observed",
      laneOmissions(events, lanes)].filter(Boolean).join(" · "),
  };
}
