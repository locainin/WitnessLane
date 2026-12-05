// Selects bounded recorded mutex ranges without reconstructing wait ownership

import type { NativeJournal } from "../../../../src/core/journal/records";

interface MutexRange { readonly start: bigint; readonly end: bigint; readonly lockId: string }
const maxMutexes = 4096;
const maxBytes = BigInt(maxMutexes * 40);
const maxFileOffset = 1n << 63n;

function position(ranges: readonly MutexRange[], start: bigint): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle]!.start < start) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function waitSnapshotRanges(journal: NativeJournal, pid: number): readonly { start: bigint; end: bigint }[] | null {
  if (journal.status !== "valid") return null;
  const active = new Map<string, MutexRange>();
  const seen = new Set<string>();
  const ranges: MutexRange[] = [];
  let bytes = 0n;
  for (const record of journal.records) {
    // Only records from the supervised process can name its memory
    if (record.pid !== String(pid)) return null;
    if (record.kind === "lock-created") {
      const start = BigInt(record.address);
      const size = BigInt(record.size);
      const end = start + size;
      const supportedSize = record.mode === "rust-std-mutex" ? size === 4n : size === 40n;
      if (record.status !== "0" || !supportedSize || start % 4n !== 0n || end > maxFileOffset ||
          seen.has(record.lockId) || active.size >= maxMutexes || bytes + size > maxBytes ||
          (record.handoff && record.mode !== "pthread-default" && record.mode !== "pthread-normal")) return null;
      const index = position(ranges, start);
      // A current mutex lifetime may not overlap another current lifetime
      if ((index > 0 && ranges[index - 1]!.end > start) || (index < ranges.length && ranges[index]!.start < end)) return null;
      const range = { start, end, lockId: record.lockId };
      ranges.splice(index, 0, range);
      active.set(record.lockId, range);
      seen.add(record.lockId);
      bytes += size;
    } else if (record.kind === "lock-destroyed" || record.kind === "lock-observation-end") {
      const range = active.get(record.lockId);
      if (!range || record.status !== "0" || BigInt(record.address) !== range.start ||
          BigInt(record.size) !== range.end - range.start) return null;
      active.delete(record.lockId);
      bytes -= range.end - range.start;
      ranges.splice(position(ranges, range.start), 1);
    }
  }
  // An empty range inventory cannot justify a target memory read
  return ranges.length ? ranges.map(({ start, end }) => ({ start, end })) : null;
}
