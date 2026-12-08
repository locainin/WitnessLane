// Builds reference vector clocks from qualified synchronization observations
// Requires complete thread lifetimes and verified mutex handoff tokens
// Leaves unsupported atomic and barrier histories explicitly incomplete

import type { NativeRaceEvent, NativeRaceInput } from "./model";
import { atomicCoherence, type EventClock } from "./coherence";

export { clockPrecedes } from "./coherence";

type PreparedOrder =
  | { readonly status: "ready"; readonly clocks: ReadonlyMap<string, EventClock>; readonly edges: ReadonlyMap<string, ReadonlySet<string>> }
  | { readonly status: "incomplete" | "invalid"; readonly reason: string };

type Acquire = Extract<NativeRaceEvent, { kind: "mutex-acquire" }>;
type Release = Extract<NativeRaceEvent, { kind: "mutex-release" }>;
type Arrival = Extract<NativeRaceEvent, { kind: "barrier-arrive" }>;
type Departure = Extract<NativeRaceEvent, { kind: "barrier-leave" }>;

interface LockHistory { acquisitions: Acquire[]; releases: Release[] }
interface BarrierHistory { arrivals: Arrival[]; departures: Departure[] }

export function nativeRaceOrder(input: NativeRaceInput): PreparedOrder {
  const incomplete = (reason: string): PreparedOrder => ({ status: "incomplete", reason });
  const invalid = (reason: string): PreparedOrder => ({ status: "invalid", reason });
  const byId = new Map<string, NativeRaceEvent>();
  const threads = new Map<string, NativeRaceEvent[]>();
  const edges = new Map<string, Set<string>>();
  const incoming = new Map<string, number>();
  const add = (before: string, after: string): void => {
    const targets = edges.get(before) ?? new Set<string>();
    if (!targets.has(after)) {
      targets.add(after);
      edges.set(before, targets);
      incoming.set(after, (incoming.get(after) ?? 0) + 1);
    }
  };

  for (const event of input.events) {
    if (byId.has(event.id)) return invalid("Event identities are duplicated.");
    byId.set(event.id, event);
    incoming.set(event.id, 0);
    const events = threads.get(event.thread) ?? [];
    events.push(event);
    threads.set(event.thread, events);
  }
  if (!threads.has(input.rootThread) || threads.size > 64) return incomplete("Thread instances are unavailable or exceed the analysis bound.");

  const locks = new Map<string, LockHistory>();
  const barriers = new Map<string, BarrierHistory>();
  const creates = new Map<string, string>();
  const joins = new Map<string, string>();
  const starts = new Map<string, string>();
  const ends = new Map<string, string>();
  for (const [thread, events] of threads) {
    events.sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : BigInt(a.sequence) > BigInt(b.sequence) ? 1 : 0);
    if (events[0]?.kind !== "thread-start" || events.at(-1)?.kind !== "thread-end" ||
      events.filter((event) => event.kind === "thread-start").length !== 1 ||
      events.filter((event) => event.kind === "thread-end").length !== 1) return incomplete("A thread lifetime is incomplete or reused.");
    starts.set(thread, events[0]!.id);
    ends.set(thread, events.at(-1)!.id);
    const held = new Set<string>();
    for (const [position, event] of events.entries()) {
      const previous = events[position - 1];
      if (previous) {
        const delta = BigInt(event.sequence) - BigInt(previous.sequence);
        if (delta === 0n) return invalid("Thread sequence numbers are duplicated.");
        if (delta !== 1n) return incomplete("A thread sequence has missing events.");
        add(previous.id, event.id);
      }
      if (event.kind === "thread-create" && event.success) {
        if (event.target === thread || creates.has(event.target)) return incomplete("A thread creation is ambiguous.");
        creates.set(event.target, event.id);
      } else if (event.kind === "thread-join" && event.success) {
        if (event.target === thread || joins.has(event.target)) return incomplete("A thread join is ambiguous.");
        joins.set(event.target, event.id);
      } else if (event.kind === "mutex-acquire" || event.kind === "mutex-release") {
        const lock = locks.get(event.mutex) ?? { acquisitions: [], releases: [] };
        locks.set(event.mutex, lock);
        if (event.kind === "mutex-acquire") {
          if (!event.success) {
            if (event.predecessor !== null) return invalid("A failed lock has a handoff token.");
          } else {
            if (held.has(event.mutex)) return incomplete("Recursive lock ownership is unsupported.");
            held.add(event.mutex);
            lock.acquisitions.push(event);
          }
        } else {
          if (!event.success) return incomplete("A mutex release failed.");
          if (!held.delete(event.mutex)) return incomplete("A mutex release has no observed owner.");
          lock.releases.push(event);
        }
      } else if (event.kind === "barrier-arrive" || event.kind === "barrier-leave") {
        const key = JSON.stringify([event.barrier, event.generation]);
        const barrier = barriers.get(key) ?? { arrivals: [], departures: [] };
        barriers.set(key, barrier);
        if (event.kind === "barrier-arrive") barrier.arrivals.push(event);
        else barrier.departures.push(event);
      }
    }
    if (held.size) return incomplete("A thread ended with a held mutex.");
  }

  for (const [thread, start] of starts) {
    if (thread === input.rootThread) {
      if (creates.has(thread)) return incomplete("The root thread has a conflicting creation.");
      continue;
    }
    const create = creates.get(thread);
    if (!create) return incomplete("A thread creation was not recorded.");
    add(create, start);
  }
  for (const [thread] of creates) if (!starts.has(thread)) return incomplete("A created thread did not have a recorded lifetime.");
  for (const [thread, join] of joins) {
    const end = ends.get(thread);
    if (!end) return incomplete("A joined thread has no recorded end.");
    add(end, join);
  }

  for (const lock of locks.values()) {
    if (!lock.acquisitions.length && !lock.releases.length) continue;
    const releases = new Map<string, Release>();
    for (const release of lock.releases) {
      if (releases.has(release.token)) return invalid("Mutex release tokens are duplicated.");
      releases.set(release.token, release);
    }
    if (lock.acquisitions.filter((event) => event.predecessor === null).length !== 1) {
      return incomplete("The first mutex owner cannot be qualified.");
    }
    const consumed = new Set<string>();
    for (const acquire of lock.acquisitions) {
      if (acquire.predecessor === null) continue;
      const release = releases.get(acquire.predecessor);
      if (!release || consumed.has(acquire.predecessor)) return incomplete("A mutex handoff is missing or ambiguous.");
      consumed.add(acquire.predecessor);
      add(release.id, acquire.id);
    }
  }

  let barrierIndex = 0;
  for (const barrier of barriers.values()) {
    const participants = barrier.arrivals[0]?.participants;
    if (!participants || barrier.arrivals.length !== participants || barrier.departures.length !== participants ||
      barrier.arrivals.some((arrival) => arrival.participants !== participants) ||
      new Set(barrier.arrivals.map((arrival) => arrival.thread)).size !== participants ||
      new Set(barrier.departures.map((leave) => leave.thread)).size !== participants ||
      barrier.departures.some((leave) => !leave.success)) return incomplete("A barrier generation is incomplete.");
    const departures = new Map(barrier.departures.map((event) => [event.thread, event]));
    // All arrivals meet at one graph node. The arrivals remain unordered with one another
    let gate: string;
    do { gate = `barrier-gate-${barrierIndex++}`; } while (incoming.has(gate));
    incoming.set(gate, 0);
    for (const arrival of barrier.arrivals) {
      const leave = departures.get(arrival.thread);
      if (!leave || BigInt(leave.sequence) !== BigInt(arrival.sequence) + 1n) return incomplete("A barrier participant has an incomplete wait.");
      add(arrival.id, gate);
      add(gate, leave.id);
    }
  }

  for (const event of input.events) {
    if (event.kind !== "access") continue;
    if (BigInt(event.address) + BigInt(event.width) > 18446744073709551616n) return invalid("A memory range exceeds the address space.");
    if (event.storage === null) return incomplete("A memory access has no qualified storage lifetime.");
    if (event.atomicity === "unknown") return incomplete("An access has unknown atomicity.");
    if (event.atomicity === "non-atomic") {
      if (event.order !== null || event.readFrom !== null) return invalid("A non-atomic access has atomic metadata.");
      if (event.mode === "read-write") return incomplete("A non-atomic update must retain its separate accesses.");
      continue;
    }
    if (event.order === null || event.order === "unknown" || event.order === "consume") return incomplete("An atomic order is unsupported or unknown.");
    if ((event.mode === "read" && (event.order === "release" || event.order === "acq-rel")) ||
      (event.mode === "write" && (event.order === "acquire" || event.order === "acq-rel")) ||
      (event.mode === "write" && event.readFrom !== null)) return invalid("An atomic operation has incompatible metadata.");
    const source = event.readFrom && event.readFrom !== "initial" ? byId.get(event.readFrom) : undefined;
    if (event.readFrom && event.readFrom !== "initial" && (!source || source.kind !== "access" ||
      source.atomicity !== "atomic" || source.mode === "read" || source.storage !== event.storage ||
      source.address !== event.address || source.width !== event.width ||
      (source.thread === event.thread && BigInt(source.sequence) >= BigInt(event.sequence)))) {
      return incomplete("An atomic read-from identity is unavailable or ambiguous.");
    }
    if (event.mode === "write" || event.order === "relaxed" || event.order === "release") continue;
    if (event.readFrom === null) return incomplete("An acquiring atomic has no qualified read-from identity.");
    if (event.readFrom === "initial") continue;
    if (!source || source.kind !== "access") return incomplete("An atomic read-from identity is unavailable.");
    // Direct reads from release/seq-cst writes or release/acq-rel/seq-cst RMWs synchronize without unmodeled release sequences
    const validRelease = source.order === "release" || source.order === "seq-cst" ||
      (source.mode === "read-write" && source.order === "acq-rel");
    if (!validRelease) {
      return incomplete("The atomic release sequence is unsupported.");
    }
    add(source.id, event.id);
  }

  const clocks = new Map<string, EventClock>();
  const threadNumbers = new Map([...threads.keys()].map((id, index) => [id, index]));
  // All rows share one allocation. A tick fits within the recording's event limit
  const counters = new Uint32Array(incoming.size * threads.size);
  const rows = new Map<string, Uint32Array>();
  for (const id of incoming.keys()) {
    const offset = rows.size * threads.size;
    rows.set(id, counters.subarray(offset, offset + threads.size));
  }
  const queue = [...incoming].filter(([, count]) => count === 0).map(([id]) => id).sort();
  let next = 0;
  while (next < queue.length) {
    const current = queue[next++]!;
    const row = rows.get(current)!;
    const event = byId.get(current);
    // A barrier gate carries order without advancing any participant's clock
    if (event) {
      const thread = threadNumbers.get(event.thread)!;
      row[thread] = row[thread]! + 1;
      clocks.set(current, { thread, counters: row });
    }
    for (const successor of edges.get(current) ?? []) {
      const inherited = rows.get(successor)!;
      for (let thread = 0; thread < row.length; thread++) inherited[thread] = Math.max(inherited[thread]!, row[thread]!);
      const remaining = incoming.get(successor)! - 1;
      incoming.set(successor, remaining);
      if (remaining === 0) queue.push(successor);
    }
  }
  if (next !== incoming.size) return invalid("Recorded ordering relationships form a cycle.");
  const atomicIssue = atomicCoherence(input, clocks);
  if (atomicIssue !== null) return incomplete(atomicIssue);
  return { status: "ready", clocks, edges };
}
