// Checks whether recorded atomic sources admit a consistent modification order
// Uses happens-before constraints and keeps atomic read-modify-writes adjacent
// Returns incomplete when coherence cannot be established within the work bound

import type { NativeAccess, NativeRaceInput } from "./model";

export interface EventClock { readonly thread: number; readonly counters: Uint32Array }
interface ObjectHistory { readonly writes: NativeAccess[]; readonly reads: NativeAccess[] }
interface Position { readonly chain: string; readonly offset: number }
const maxChecks = 1_000_000;
const maxSequentialEvents = 16;
const maxSequentialWork = 100_000;

export function clockPrecedes(first: EventClock, second: EventClock): boolean {
  // The second event must have observed at least the first event's own thread tick
  return first.counters[first.thread]! <= second.counters[first.thread]!;
}

function objectKey(event: NativeAccess): string {
  return JSON.stringify([event.storage, event.address, event.width]);
}

function sequentialConsistency(atomic: readonly NativeAccess[], clocks: ReadonlyMap<string, EventClock>, objectCount: number): string | null {
  if (!atomic.some((event) => event.order === "seq-cst")) return null;
  if (atomic.some((event) => event.order !== "seq-cst")) return "Mixed sequential and weaker atomic orders are unsupported.";
  if (atomic.some((event) => event.mode !== "write" && event.readFrom === null)) {
    return "A sequentially consistent read has no qualified source.";
  }
  // Single-object SC is equivalent to per-object modification-order coherence checked in polynomial time
  if (objectCount <= 1) return null;
  if (atomic.length > maxSequentialEvents) return "Sequentially consistent order exceeds the event bound.";
  const predecessors = atomic.map((target) => atomic.reduce((mask, source, index) =>
    source.id !== target.id && clockPrecedes(clocks.get(source.id)!, clocks.get(target.id)!) ? mask | (1 << index) : mask, 0));
  const objectIds = new Map<string, number>();
  const eventObject = atomic.map((event) => {
    const key = objectKey(event);
    let id = objectIds.get(key);
    if (id === undefined) { id = objectIds.size; objectIds.set(key, id); }
    return id;
  });
  const remaining = { work: maxSequentialWork, exhausted: false };
  const lastWrite: (string | undefined)[] = Array.from({ length: objectIds.size }, () => undefined);
  const full = (1 << atomic.length) - 1;
  const search = (done: number): boolean => {
    if (--remaining.work < 0) { remaining.exhausted = true; return false; }
    if (done === full) return true;
    for (let index = 0; index < atomic.length; index++) {
      const bit = 1 << index;
      if ((done & bit) !== 0 || (predecessors[index]! & done) !== predecessors[index]) continue;
      const event = atomic[index]!;
      const obj = eventObject[index]!;
      const previous = lastWrite[obj];
      if (event.mode !== "write" && event.readFrom !== (previous ?? "initial")) continue;
      if (event.mode !== "read") lastWrite[obj] = event.id;
      if (search(done | bit)) return true;
      if (event.mode !== "read") lastWrite[obj] = previous;
      if (remaining.exhausted) return false;
    }
    return false;
  };
  if (search(0)) return null;
  return remaining.exhausted ? "Sequentially consistent order reached its search bound."
    : "The atomic observations have no sequentially consistent order.";
}

function compareSequence(first: NativeAccess, second: NativeAccess): number {
  return first.sequence.length !== second.sequence.length
    ? first.sequence.length - second.sequence.length
    : first.sequence < second.sequence ? -1 : first.sequence > second.sequence ? 1 : 0;
}

// Finds the last element in a same-thread sorted group that happens-before `target`
function latestPreceding(group: readonly NativeAccess[], groupClocks: readonly EventClock[], groupThread: number, target: EventClock): number {
  const limit = target.counters[groupThread]!;
  let low = 0;
  let high = group.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (groupClocks[mid]!.counters[groupThread]! <= limit) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

// Finds the first element in a same-thread sorted group that happens-after `source`
function earliestFollowing(group: readonly NativeAccess[], groupClocks: readonly EventClock[], source: EventClock): number {
  const threshold = source.counters[source.thread]!;
  let low = 0;
  let high = group.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (groupClocks[mid]!.counters[source.thread]! < threshold) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function atomicCoherence(input: NativeRaceInput, clocks: ReadonlyMap<string, EventClock>): string | null {
  const atomic = input.events.filter((event): event is NativeAccess => event.kind === "access" && event.atomicity === "atomic");
  const objects = new Map<string, ObjectHistory>();
  const occupied = new Map<string | null, Set<bigint>>();
  for (const event of atomic) {
    const key = objectKey(event);
    let object = objects.get(key);
    if (!object) {
      const start = BigInt(event.address);
      const width = BigInt(event.width);
      if (![1, 2, 4, 8].includes(event.width) || start % width !== 0n) return "Atomic access width or alignment is unsupported.";
      const bytes = occupied.get(event.storage) ?? new Set<bigint>();
      // Equal ranges share one object history; a second object may not claim its bytes
      for (let offset = 0n; offset < width; offset++) {
        const address = start + offset;
        if (bytes.has(address)) return "Overlapping atomic objects with different byte ranges are unsupported.";
        bytes.add(address);
      }
      occupied.set(event.storage, bytes);
      object = { writes: [], reads: [] };
      objects.set(key, object);
    }
    if (event.mode !== "read") object.writes.push(event);
    if (event.mode !== "write" && event.readFrom !== null) object.reads.push(event);
  }
  const sequentialIssue = sequentialConsistency(atomic, clocks, objects.size);
  if (sequentialIssue !== null) return sequentialIssue;
  let checks = 0;
  const check = (): boolean => ++checks <= maxChecks;
  for (const object of objects.values()) {
    if (!object.reads.length) continue;
    const next = new Map<string, string>();
    const previous = new Map<string, string>();
    for (const read of object.reads) if (read.mode === "read-write") {
      const source = read.readFrom!;
      if (next.has(source) || previous.has(read.id)) return "Atomic read-modify-writes have incompatible predecessors.";
      next.set(source, read.id);
      previous.set(read.id, source);
    }

    const ids = ["initial", ...object.writes.map((write) => write.id)];
    const positions = new Map<string, Position>();
    for (const root of ids) {
      if (previous.has(root)) continue;
      let current: string | undefined = root;
      let offset = 0;
      while (current !== undefined) {
        if (!check()) return "Atomic coherence checking reached its work bound.";
        if (positions.has(current)) return "Atomic read-modify-writes form a cycle.";
        positions.set(current, { chain: root, offset: offset++ });
        current = next.get(current);
      }
    }
    if (positions.size !== ids.length) return "Atomic read-modify-writes form a cycle.";
    const edges = new Map<string, Set<string>>();
    const incoming = new Map<string, number>();
    for (const { chain } of positions.values()) incoming.set(chain, 0);
    const requireBefore = (first: string, second: string): boolean => {
      if (first === second) return true;
      const before = positions.get(first);
      const after = positions.get(second);
      if (!before || !after) return false;
      if (before.chain === after.chain) return before.offset < after.offset;
      const successors = edges.get(before.chain) ?? new Set<string>();
      if (!successors.has(after.chain)) {
        successors.add(after.chain);
        edges.set(before.chain, successors);
        incoming.set(after.chain, incoming.get(after.chain)! + 1);
      }
      return true;
    };
    for (const write of object.writes) if (!requireBefore("initial", write.id)) {
      return "An atomic modification precedes the initial value.";
    }

    // Adjacent writes in one thread imply all earlier same-thread write ordering
    const threads = new Map<string, NativeAccess[]>();
    for (const write of object.writes) {
      const members = threads.get(write.thread) ?? [];
      members.push(write);
      threads.set(write.thread, members);
    }
    const writeGroups = [...threads.values()].map((group) => {
      group.sort(compareSequence);
      const groupClocks = group.map((item) => clocks.get(item.id)!);
      return { events: group, clocks: groupClocks, thread: groupClocks[0]!.thread };
    });
    for (const { events: group } of writeGroups) {
      for (let index = 1; index < group.length; index++) {
        if (!check()) return "Atomic coherence checking reached its work bound.";
        if (!requireBefore(group[index - 1]!.id, group[index]!.id)) return "Atomic writes contradict thread order.";
      }
    }
    for (let first = 0; first < writeGroups.length; first++) {
      const leftGroup = writeGroups[first]!;
      for (let second = 0; second < writeGroups.length; second++) {
        if (first === second) continue;
        const rightGroup = writeGroups[second]!;
        for (let i = 0; i < leftGroup.events.length; i++) {
          if (!check()) return "Atomic coherence checking reached its work bound.";
          const idx = earliestFollowing(rightGroup.events, rightGroup.clocks, leftGroup.clocks[i]!);
          if (idx < rightGroup.events.length && !requireBefore(leftGroup.events[i]!.id, rightGroup.events[idx]!.id)) {
            return "Atomic writes contradict happens-before.";
          }
        }
      }
    }

    for (const read of object.reads) {
      const source = read.readFrom!;
      const readClock = clocks.get(read.id)!;
      if (source !== "initial" && clockPrecedes(readClock, clocks.get(source)!)) {
        return "An atomic read-from source follows the load in the recorded order.";
      }
      for (const { events: group, clocks: groupClocks, thread } of writeGroups) {
        if (!check()) return "Atomic coherence checking reached its work bound.";
        let beforeIdx = latestPreceding(group, groupClocks, thread, readClock);
        while (beforeIdx >= 0 && (group[beforeIdx]!.id === source || group[beforeIdx]!.id === read.id)) beforeIdx--;
        if (beforeIdx >= 0 && !requireBefore(group[beforeIdx]!.id, source)) {
          return "An atomic read observes a source overwritten before the read.";
        }
        let afterIdx = earliestFollowing(group, groupClocks, readClock);
        while (afterIdx < group.length && (group[afterIdx]!.id === source || group[afterIdx]!.id === read.id)) afterIdx++;
        if (afterIdx < group.length && !requireBefore(source, group[afterIdx]!.id)) {
          return "An atomic read contradicts a later modification.";
        }
      }
    }
    const readThreads = new Map<string, NativeAccess[]>();
    for (const read of object.reads) {
      const members = readThreads.get(read.thread) ?? [];
      members.push(read);
      readThreads.set(read.thread, members);
    }
    const readGroups = [...readThreads.values()].map((group) => {
      group.sort(compareSequence);
      const groupClocks = group.map((item) => clocks.get(item.id)!);
      return { events: group, clocks: groupClocks, thread: groupClocks[0]!.thread };
    });
    for (const { events: group } of readGroups) {
      for (let index = 1; index < group.length; index++) {
        if (!check()) return "Atomic coherence checking reached its work bound.";
        if (!requireBefore(group[index - 1]!.readFrom!, group[index]!.readFrom!)) {
          return "Atomic reads contradict their source order.";
        }
      }
    }
    for (let first = 0; first < readGroups.length; first++) {
      const leftGroup = readGroups[first]!;
      for (let second = 0; second < readGroups.length; second++) {
        if (first === second) continue;
        const rightGroup = readGroups[second]!;
        for (let i = 0; i < leftGroup.events.length; i++) {
          if (!check()) return "Atomic coherence checking reached its work bound.";
          const idx = earliestFollowing(rightGroup.events, rightGroup.clocks, leftGroup.clocks[i]!);
          if (idx < rightGroup.events.length && !requireBefore(leftGroup.events[i]!.readFrom!, rightGroup.events[idx]!.readFrom!)) {
            return "Atomic reads contradict their source order.";
          }
        }
      }
    }
    const ready = [...incoming].filter(([, count]) => count === 0).map(([chain]) => chain);
    let visited = 0;
    while (ready.length) {
      const chain = ready.pop()!;
      visited++;
      for (const successor of edges.get(chain) ?? []) {
        const remaining = incoming.get(successor)! - 1;
        incoming.set(successor, remaining);
        if (remaining === 0) ready.push(successor);
      }
    }
    if (visited !== incoming.size) return "Atomic observations require an impossible modification order.";
  }
  return null;
}
