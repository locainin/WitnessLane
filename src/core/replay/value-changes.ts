// Finds changes between recorded reads on one logical thread
// A changed byte range is an investigation cue, not a race or causal finding
// No collector order is used to choose the writer or infer object lifetime

import type { TraceEvent, ValidatedTrace } from "../trace";

export interface ObservedValueChange {
  readonly threadId: string;
  readonly beforeEventId: string;
  readonly afterEventId: string;
  readonly beforeValue: string;
  readonly afterValue: string;
  readonly address: string;
  readonly widthBytes: 1 | 2 | 4 | 8;
  readonly afterCursor: number;
  readonly localSequenceGap: boolean;
  readonly identity: "same-recorded-instance" | "different-recorded-instances" | "unresolved";
}

export interface ObservedValueChanges {
  readonly changes: readonly ObservedValueChange[];
  readonly total: number;
  readonly totalInRecording: number;
  readonly limited: boolean;
  readonly captureIncomplete: boolean;
}

interface PreviousRead { event: TraceEvent; gap: number }
interface ThreadReads { sequence: bigint | null; gap: number; reads: Map<string, PreviousRead> }
const cache = new WeakMap<ValidatedTrace, readonly ObservedValueChange[]>();

function identity(before: TraceEvent, after: TraceEvent): ObservedValueChange["identity"] {
  if (before.resourceInstanceId === null || after.resourceInstanceId === null) return "unresolved";
  return before.resourceInstanceId === after.resourceInstanceId ? "same-recorded-instance" : "different-recorded-instances";
}

function buildChanges(trace: ValidatedTrace): readonly ObservedValueChange[] {
  const threads = new Map<string, ThreadReads>();
  const changes: ObservedValueChange[] = [];
  for (const [index, event] of trace.orderedEvents.entries()) {
    const thread = threads.get(event.threadId) ?? { sequence: null, gap: 0, reads: new Map<string, PreviousRead>() };
    threads.set(event.threadId, thread);
    const sequence = BigInt(event.sequence);
    if (thread.sequence !== null && sequence !== thread.sequence + 1n) thread.gap++;
    thread.sequence = sequence;
    const memory = event.memory;
    if ((event.kind !== "valueread" && event.kind !== "atomiccompareexchange" && event.kind !== "atomicrmw") || !memory) continue;
    const key = `${memory.address}:${memory.widthBytes}`;
    // Do not skip an intervening read and present non-successive observations
    // as an adjacent known-value pair for this range.
    if (event.value === null) { thread.reads.delete(key); continue; }
    const before = thread.reads.get(key);
    thread.reads.set(key, { event, gap: thread.gap });
    if (!before || before.event.value === null) continue;
    const bits = memory.widthBytes * 8;
    if (BigInt.asUintN(bits, BigInt(before.event.value)) === BigInt.asUintN(bits, BigInt(event.value))) continue;
    changes.push(Object.freeze({ threadId: event.threadId, beforeEventId: before.event.id, afterEventId: event.id,
      beforeValue: before.event.value, afterValue: event.value, address: memory.address, widthBytes: memory.widthBytes,
      afterCursor: index + 1, localSequenceGap: before.gap !== thread.gap, identity: identity(before.event, event) }));
  }
  return Object.freeze(changes);
}

function changesAtCursor(trace: ValidatedTrace, cursor: number): { all: readonly ObservedValueChange[]; count: number } {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > trace.orderedEvents.length) throw new RangeError("Replay cursor is outside the recording");
  let all = cache.get(trace);
  if (!all) { all = buildChanges(trace); cache.set(trace, all); }
  let low = 0;
  let high = all.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (all[middle]!.afterCursor <= cursor) low = middle + 1;
    else high = middle;
  }
  return { all, count: low };
}

export function observedValueChanges(trace: ValidatedTrace, cursor: number, limit = 32): ObservedValueChanges {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new RangeError("Value-change limit is outside 1–256");
  const { all, count } = changesAtCursor(trace, cursor);
  return Object.freeze({ changes: Object.freeze(all.slice(Math.max(0, count - limit), count)),
    total: count, totalInRecording: all.length, limited: count > limit, captureIncomplete: trace.hasRepresentedEvidenceLoss });
}

export function nextObservedValueChange(trace: ValidatedTrace, cursor: number): ObservedValueChange | null {
  const { all, count } = changesAtCursor(trace, cursor);
  return all[count] ?? null;
}
