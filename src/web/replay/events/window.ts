// Calculates windows for event list navigation
// Finds the nearest window containing a matching event
// Keeps pagination within the available event positions

import { matchingPrefixLength } from "../../recorded/filters";
import { EVENT_WINDOW_SIZE } from "../../visual-encoding";

export function previousWindowStart(start: number): number {
  return Math.max(1, Math.floor((start - 2) / EVENT_WINDOW_SIZE) * EVENT_WINDOW_SIZE + 1);
}

// An empty window with known matches can only be closest to one of its two neighbors
export function nearestMatchingWindowStart(events: readonly { id: string }[], positions: ReadonlyMap<string, number>,
  range: { start: number; end: number }, first: number, visibleCount: number): number {
  const before = first > 0 ? positions.get(events[first - 1]!.id)! : null;
  const after = first < visibleCount ? positions.get(events[first]!.id)! : null;
  const nearest = before === null ? after! : after === null || range.start - before <= after - range.end ? before : after;
  return Math.floor((nearest - 1) / EVENT_WINDOW_SIZE) * EVENT_WINDOW_SIZE + 1;
}

export function windowJumpTarget<T extends { id: string }>(events: readonly T[], matching: readonly T[],
  positions: ReadonlyMap<string, number>, range: { start: number; end: number }, cursor: number): { event: T; matching: boolean } | null {
  const minPos = Math.max(range.start, cursor + 1);
  if (minPos > range.end) return null;
  const match = matching[matchingPrefixLength(matching, positions, minPos - 1)];
  if (match && positions.get(match.id)! <= range.end) return { event: match, matching: true };
  // The unfiltered trace contains every event in one-based recording order
  const event = events[minPos - 1];
  return event ? { event, matching: false } : null;
}
