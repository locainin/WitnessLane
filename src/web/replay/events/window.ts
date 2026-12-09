// Calculates windows for event list navigation
// Finds the nearest window containing a matching event
// Keeps pagination within the available event positions

import { EVENT_WINDOW_SIZE } from "../../visual-encoding";

export function previousWindowStart(start: number): number {
  return Math.max(1, Math.floor((start - 2) / EVENT_WINDOW_SIZE) * EVENT_WINDOW_SIZE + 1);
}

export function nearestMatchingWindowStart(events: readonly { id: string }[], positions: ReadonlyMap<string, number>,
  range: { start: number; end: number }): number | null {
  if (!events.length) return null;
  let low = 0;
  let high = events.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const pos = positions.get(events[mid]!.id);
    if (pos === undefined || pos < range.start) low = mid + 1;
    else high = mid;
  }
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
  let low = 0;
  let high = matching.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const pos = positions.get(matching[mid]!.id) ?? 0;
    if (pos < minPos) low = mid + 1;
    else high = mid;
  }
  const match = matching[low];
  if (match) {
    const pos = positions.get(match.id);
    if (pos !== undefined && pos >= minPos && pos <= range.end) return { event: match, matching: true };
  }
  const direct = events[minPos - 1];
  if (direct && positions.get(direct.id) === minPos) return { event: direct, matching: false };
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    const pos = positions.get(event.id);
    if (pos !== undefined && pos >= minPos && pos <= range.end) return { event, matching: false };
  }
  return null;
}
