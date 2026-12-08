// Selects replay ranges around supported findings
// Uses recorded call entries or witness event identities
// Keeps loops within the finding context already available

import type { ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import type { PlaybackRange } from "../replay/playback";

// An invocation is included only when its identity is present in the trace
export function timelineFindingLoop(trace: ValidatedTrace, cursor: number): PlaybackRange | null {
  const event = trace.orderedEvents[cursor - 1];
  if (!event || event.kind !== "check" || event.passed !== false) return null;
  const entry = event.callId === null ? -1 : trace.orderedEvents.findIndex((item) =>
    item.callId === event.callId && item.kind === "scopeenter");
  return { start: entry >= 0 && entry < cursor ? entry : cursor - 1, end: cursor };
}

// A native witness loops only when all of its event identities are retained
export function nativeFindingLoop(trace: ValidatedTrace, ids: readonly string[]): PlaybackRange | null {
  if (!ids.length) return null;
  const positions = traceIndex(trace).eventPositions;
  let first = trace.orderedEvents.length;
  let last = 0;
  for (const id of new Set(ids)) {
    const position = positions.get(id);
    if (position === undefined) return null;
    first = Math.min(first, position);
    last = Math.max(last, position);
  }
  return { start: first - 1, end: last };
}
