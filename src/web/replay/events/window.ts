// Calculates windows for event list navigation
// Finds the nearest window containing a matching event
// Keeps pagination within the available event positions

import { matchingPrefixLength } from "../../recorded/filters";
import { EVENT_WINDOW_SIZE } from "../../visual-encoding";

export function previousWindowStart(start: number): number {
  return Math.max(1, Math.floor((start - 2) / EVENT_WINDOW_SIZE) * EVENT_WINDOW_SIZE + 1);
}

export function nearestMatchingWindowStart(events: readonly { id: string }[], positions: ReadonlyMap<string, number>,
  range: { start: number; end: number }): number | null {
  if (!events.length) return null;
  const low = matchingPrefixLength(events, positions, range.start - 1);
  let nearest: number | null = null;
  let distance = Infinity;
  for (const index of [low - 1, low]) {
    if (index < 0 || index >= events.length) continue;
    const position = positions.get(events[index]!.id);
    if (position === undefined) continue;
    const gap = position < range.start ? range.start - position : Math.max(0, position - range.end);
    if (gap < distance) { nearest = position; distance = gap; }
  }
  return nearest === null ? null : Math.floor((nearest - 1) / EVENT_WINDOW_SIZE) * EVENT_WINDOW_SIZE + 1;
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
