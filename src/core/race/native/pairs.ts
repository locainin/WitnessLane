// Enumerates potentially conflicting byte ranges with bounded work
// Separates thread and access categories before scanning overlapping ranges
// Bounds both candidate comparisons and the total range-search work

import type { NativeAccess } from "./model";

type Bucket = "atomic-read" | "atomic-write" | "plain-read" | "plain-write";
interface Range { readonly access: NativeAccess; readonly start: bigint; readonly end: bigint }
interface RangeBucket { readonly kind: Bucket; readonly ranges: readonly Range[]; readonly start: bigint; readonly end: bigint }
type Buckets = Map<Bucket, Range[]>;

const maxCandidates = 1_000_000;
const maxWork = 12_000_000;

function bucket(access: NativeAccess): Bucket {
  const kind = access.atomicity === "atomic" ? "atomic" : "plain";
  return `${kind}-${access.mode === "read" ? "read" : "write"}`;
}

function canConflict(first: Bucket, second: Bucket): boolean {
  return !(first.startsWith("atomic") && second.startsWith("atomic")) &&
    !(first.endsWith("read") && second.endsWith("read"));
}

// A named witness must meet the same storage and access rules as the pair scan
export function racePairOverlap(first: NativeAccess, second: NativeAccess): { start: bigint; end: bigint } | null {
  if (first.id === second.id || first.thread === second.thread || first.storage === null || first.storage !== second.storage ||
      !canConflict(bucket(first), bucket(second))) return null;
  const firstStart = BigInt(first.address);
  const secondStart = BigInt(second.address);
  const start = firstStart > secondStart ? firstStart : secondStart;
  const firstEnd = firstStart + BigInt(first.width);
  const secondEnd = secondStart + BigInt(second.width);
  const end = firstEnd < secondEnd ? firstEnd : secondEnd;
  return start < end ? { start, end } : null;
}

function compareRanges(first: Range, second: Range): number {
  return first.start < second.start ? -1 : first.start > second.start ? 1 :
    first.access.id < second.access.id ? -1 : first.access.id > second.access.id ? 1 : 0;
}

// A false result means the caller or a documented work limit stopped the scan
function scanPairs(accesses: readonly NativeAccess[], visit: (first: NativeAccess, second: NativeAccess) => boolean,
    group: (access: NativeAccess) => string | null): boolean {
  const stores = new Map<string, Map<string, Buckets>>();
  for (const access of accesses) {
    const identity = group(access);
    if (identity === null) return false;
    const threads = stores.get(identity) ?? new Map<string, Buckets>();
    stores.set(identity, threads);
    const buckets = threads.get(access.thread) ?? new Map<Bucket, Range[]>();
    threads.set(access.thread, buckets);
    const kind = bucket(access);
    const ranges = buckets.get(kind) ?? [];
    const start = BigInt(access.address);
    ranges.push({ access, start, end: start + BigInt(access.width) });
    buckets.set(kind, ranges);
  }
  let candidates = 0;
  let work = 0;
  const sortedStores = [...stores.entries()].sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0);
  for (const [, threads] of sortedStores) {
    const sortedThreads = [...threads.entries()].sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0)
      .map(([, buckets]) => [...buckets.entries()].sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0)
        .map(([kind, ranges]): RangeBucket => {
          ranges.sort(compareRanges);
          let end = ranges[0]!.end;
          for (const range of ranges) if (range.end > end) end = range.end;
          return { kind, ranges, start: ranges[0]!.start, end };
        }));
    for (let index = 0; index < sortedThreads.length; index++) for (let other = index + 1; other < sortedThreads.length; other++) {
      const left = sortedThreads[index]!;
      const right = sortedThreads[other]!;
      for (const first of left) for (const second of right) {
        if (++work > maxWork) return false;
        // Disjoint envelopes cannot contain an overlapping pair
        if (!canConflict(first.kind, second.kind) || first.end <= second.start || second.end <= first.start) continue;
        let cursor = 0;
        let active: Range[] = [];
        for (const current of first.ranges) {
          if (++work > maxWork) return false;
          while (cursor < second.ranges.length && second.ranges[cursor]!.start < current.end) {
            if (++work > maxWork) return false;
            active.push(second.ranges[cursor++]!);
          }
          const retained: Range[] = [];
          for (const candidate of active) {
            if (++work > maxWork) return false;
            if (candidate.end <= current.start) continue;
            retained.push(candidate);
            if (candidate.start >= current.end) continue;
            if (++candidates > maxCandidates || !visit(current.access, candidate.access)) return false;
          }
          active = retained;
        }
      }
    }
  }
  return true;
}

// Race witnesses require a qualified common storage lifetime
export function forEachRacePair(accesses: readonly NativeAccess[], visit: (first: NativeAccess, second: NativeAccess) => boolean): boolean {
  return scanPairs(accesses, visit, (access) => access.storage);
}

// Ordered numerical overlaps do not assert that the accesses share an object
export function forEachAddressOverlap(accesses: readonly NativeAccess[], visit: (first: NativeAccess, second: NativeAccess) => boolean): boolean {
  return scanPairs(accesses, visit, () => "observed-addresses");
}
