// Resolves the call context of a recorded event
// Finds its executing callable and observed parent
// Uses the validated trace and current replay state

import type { ReplayState } from "../../core/replay";
import type { TraceBundle, TraceEvent } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";

type Callable = TraceBundle["callables"][number];

export function recordedCallContext(state: Pick<ReplayState, "trace">, event: TraceEvent): { id: string; executing: Callable | undefined; parent: Callable | undefined; parentUnknown: boolean } | null {
  const index = traceIndex(state.trace);
  const call = event.callId ? index.callsById.get(event.callId) : undefined;
  if (!call) return null;
  const parentId = index.observedParents.get(call.id);
  const parent = parentId ? index.callsById.get(parentId) : undefined;
  return { id: call.id, executing: index.callablesById.get(call.callableId),
    parent: parent ? index.callablesById.get(parent.callableId) : undefined,
    parentUnknown: call.parentKnown === false || (call.parentId !== null && !parent) };
}
