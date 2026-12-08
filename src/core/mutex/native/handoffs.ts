// Qualifies native mutex handoffs from completed per-lifetime token records
// Matches each successor against its predecessor without using file order
// Exposes observation references while retaining unsupported histories as unknown

import { decodeNativeChannel, decodeNativeJournal, isLockAttempt, type NativeJournalChannel, type NativeObservation } from "../../journal/records";
import { freezeSnapshot } from "../../trace/snapshot";

type LockRecord = Extract<NativeObservation, { lockId: string }>;
type Created = Extract<LockRecord, { kind: "lock-created" }>;
type Acquired = Extract<LockRecord, { kind: "lock-acquired" }>;
type ReleaseStart = Extract<LockRecord, { kind: "lock-release-start" }>;
type ReleaseEnd = Extract<LockRecord, { kind: "lock-released" | "lock-release-failed" }>;
const maxLifetimeComparisons = 65_536;

interface ObservationRef {
  readonly tid: string;
  readonly seq: string;
  readonly observationOrder: string;
  readonly site: string;
}

export interface NativeMutexHandoff {
  readonly pid: string;
  readonly lockId: string;
  readonly token: string;
  readonly owner: ObservationRef;
  readonly release: ObservationRef;
  readonly completion: ObservationRef;
  readonly acquire: ObservationRef;
  readonly successorRelease: ObservationRef;
}

export type NativeMutexHandoffs =
  | { readonly status: "qualified"; readonly edges: readonly NativeMutexHandoff[]; readonly reason: null }
  | { readonly status: "partial"; readonly edges: readonly NativeMutexHandoff[]; readonly reason: string }
  | { readonly status: "incomplete"; readonly edges: readonly []; readonly reason: string };

interface LockState { creation: Created | null; acquisitions: Acquired[]; releases: Map<string, { start: ReleaseStart; end: ReleaseEnd; owner: Acquired }>;
  operations: number; destruction: LockRecord | null }
interface ThreadLock { pending: string | null; owner: Acquired | null; depth: number;
  release: { start: ReleaseStart; owner: Acquired } | null }

function reference(item: LockRecord): ObservationRef {
  return { tid: item.tid, seq: item.seq, observationOrder: item.observationOrder!, site: item.site };
}

// The caller must pass the actual raw channel and its truncation state
export function nativeMutexHandoffs(raw: string | NativeJournalChannel, sites: ReadonlySet<string>, truncated: boolean): NativeMutexHandoffs {
  const finish = (result: NativeMutexHandoffs): NativeMutexHandoffs => { freezeSnapshot(result); return result; };
  const incomplete = (reason: string): NativeMutexHandoffs => finish({ status: "incomplete", edges: [], reason });
  const journal = typeof raw === "string" ? decodeNativeJournal(raw, sites, truncated) : decodeNativeChannel(raw, sites, truncated);
  if (journal.status !== "valid" || journal.records.length === 0) return incomplete(journal.reason ?? "The native journal is unavailable.");
  const threads = new Map<string, NativeObservation[]>();
  const locks = new Map<string, LockState>();
  for (const item of journal.records) {
    if (!item.observationOrder) return incomplete("A native journal record is unqualified.");
    const threadKey = `${item.pid}:${item.tid}`;
    const thread = threads.get(threadKey) ?? [];
    thread.push(item);
    threads.set(threadKey, thread);
    if (!("lockId" in item)) continue;
    const lockKey = `${item.pid}:${item.lockId}`;
    const lock: LockState = locks.get(lockKey) ?? { creation: null, acquisitions: [], releases: new Map(), operations: 0, destruction: null };
    if (item.kind === "lock-created") {
      if (lock.creation) return incomplete("A mutex lifetime is duplicated.");
      lock.creation = item;
    } else {
      lock.operations++;
      if (item.kind === "lock-destroyed") {
        if (lock.destruction) return incomplete("A mutex was destroyed more than once.");
        lock.destruction = item;
      }
    }
    locks.set(lockKey, lock);
  }

  let partial = false;
  let partialRecursive = false;
  for (const lock of locks.values()) {
    if (!lock.creation || lock.creation.status !== "0") return incomplete("A mutex creation is unqualified.");
    const normal = lock.creation.mode === "pthread-default" || lock.creation.mode === "pthread-normal";
    if (!normal && lock.creation.handoff !== undefined) return incomplete("A mutex handoff has an incompatible mode.");
    // An unused mutex needs no handoff token; its identity and lifetime are checked below
    const idle = lock.operations === 0 || (lock.operations === 1 && lock.destruction !== null);
    if (!idle && lock.creation.mode === "pthread-recursive") {
      partial = true;
      partialRecursive = true;
    } else if (!idle && (lock.creation.mode === "rust-std-mutex" || lock.creation.mode === "pthread-errorcheck")) {
      partial = true;
    } else if (!idle && (!normal || lock.creation.handoff !== "normal-private-v1")) {
      return incomplete("A mutex does not have a qualified private normal lifetime.");
    }
  }
  for (const thread of threads.values()) {
    thread.sort((first, second) => first.seq.length !== second.seq.length ? first.seq.length - second.seq.length
      : first.seq < second.seq ? -1 : first.seq > second.seq ? 1 : 0);
    let sequence = 0n;
    let order = 0n;
    let returned = false;
    let operation: { kind: "request" | "release"; key: string } | null = null;
    const local = new Map<string, ThreadLock>();
    for (const item of thread) {
      if (BigInt(item.seq) !== ++sequence || BigInt(item.observationOrder!) <= order) {
        return incomplete("A thread journal has a gap, reused identity, or inconsistent order.");
      }
      order = BigInt(item.observationOrder!);
      if (!("lockId" in item)) {
        if (item.kind === "thread-function-return") {
          if (returned || operation) return incomplete("A thread callback return is inconsistent.");
          returned = true;
        }
        continue;
      }
      const key = `${item.pid}:${item.lockId}`;
      const lock = locks.get(key)!;
      if (item.address !== lock.creation!.address || item.size !== lock.creation!.size) {
        return incomplete("A mutex address or size changed within its lifetime.");
      }
      if ((item.kind !== "lock-created" && item.tid === lock.creation!.tid && BigInt(item.seq) <= BigInt(lock.creation!.seq)) ||
          (lock.destruction && item.kind !== "lock-destroyed" && item.tid === lock.destruction.tid &&
           BigInt(item.seq) >= BigInt(lock.destruction.seq))) {
        return incomplete("A mutex operation is outside its lifetime.");
      }
      const mode = lock.creation!.mode;
      const recursive = mode === "pthread-recursive";
      const nonHandoff = recursive || mode === "rust-std-mutex" || mode === "pthread-errorcheck";
      const state = local.get(key) ?? { pending: null, owner: null, depth: 0, release: null };
      local.set(key, state);
      if (isLockAttempt(item.kind)) {
        if (operation || item.status !== "0" || state.pending || (!recursive && item.kind === "lock-request" && state.owner) || state.release) {
          return incomplete("A mutex request is ambiguous.");
        }
        operation = { kind: "request", key };
        state.pending = item.site;
      } else if (item.kind === "lock-acquired") {
        if (operation?.kind !== "request" || operation.key !== key || item.status !== "0" || state.pending !== item.site ||
            (nonHandoff ? item.predecessorToken !== undefined || (!recursive && !!state.owner)
              : item.predecessorToken === undefined || !!state.owner)) {
          return incomplete("A mutex acquisition is unqualified.");
        }
        operation = null;
        state.pending = null;
        state.owner ??= item;
        state.depth++;
        if (!nonHandoff) lock.acquisitions.push(item);
      } else if (item.kind === "lock-failed") {
        if (operation?.kind !== "request" || operation.key !== key || item.status === "0" || state.pending !== item.site) {
          return incomplete("A failed mutex request is ambiguous.");
        }
        operation = null;
        state.pending = null;
      } else if (item.kind === "lock-release-start") {
        if (operation || item.status !== "0" || !state.owner || state.release || item.unowned !== undefined ||
            (nonHandoff ? item.releaseToken !== undefined : !item.releaseToken ||
             BigInt(item.releaseToken) !== BigInt(state.owner.predecessorToken!) + 1n)) {
          return incomplete("A mutex release has no qualified owner or token.");
        }
        operation = { kind: "release", key };
        state.release = { start: item, owner: state.owner };
        if (--state.depth === 0) state.owner = null;
      } else if (item.kind === "lock-released") {
        const release = state.release;
        if (operation?.kind !== "release" || operation.key !== key || item.status !== "0" || !release || item.site !== release.start.site ||
            (nonHandoff ? item.releaseToken !== undefined : !item.releaseToken ||
             item.releaseToken !== release.start.releaseToken || lock.releases.has(item.releaseToken))) {
          return incomplete("A mutex release completion is missing or contradictory.");
        }
        operation = null;
        if (!nonHandoff) lock.releases.set(item.releaseToken!, { ...release, end: item });
        state.release = null;
      } else if (item.kind === "lock-release-failed") return incomplete("A mutex release failed.");
      else if (item.kind === "lock-destroy-failed" || (item.kind === "lock-destroyed" &&
          (item.status !== "0" || state.pending || state.owner || state.release))) {
        return incomplete("A mutex destruction failed.");
      } else if (item.kind === "lock-observation-end") {
        if (mode !== "rust-std-mutex" || item.status !== "0" || state.pending || state.owner || state.release) {
          return incomplete("A mutex observation end is unsupported.");
        }
      } else if (operation) return incomplete("A mutex operation overlaps another operation on the same thread.");
    }
    if ([...local.values()].some((state) => state.pending || state.owner || state.release)) {
      return incomplete("A thread has an unfinished mutex operation.");
    }
  }

  const ranges = [...locks.values()].map((lock) => {
    const { pid, address, size } = lock.creation!;
    const start = BigInt(address);
    const last = lock.acquisitions.reduce<Acquired | null>((current, item) =>
      !current || BigInt(item.predecessorToken!) > BigInt(current.predecessorToken!) ? item : current, null);
    const release = last && lock.releases.get((BigInt(last.predecessorToken!) + 1n).toString());
    return { pid, start, end: start + BigInt(size), lock, last, release,
      idle: lock.acquisitions.length === 0 && lock.releases.size === 0 };
  }).sort((a, b) => a.pid !== b.pid ? a.pid.localeCompare(b.pid) : a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  const endedBefore = (first: (typeof ranges)[number], second: (typeof ranges)[number]): boolean => {
    const destruction = first.lock.destruction;
    if (!destruction || destruction.tid !== second.lock.creation!.tid ||
        BigInt(destruction.seq) >= BigInt(second.lock.creation!.seq)) return false;
    const { last, release } = first;
    // The final owner must finish before this thread destroys and reuses storage
    return !!last && !!release && release.owner.tid === last.tid && release.owner.seq === last.seq &&
      release.end.tid === destruction.tid && BigInt(release.end.seq) < BigInt(destruction.seq);
  };
  let comparisons = 0;
  const successors = ranges.map((): number[] => []);
  const incoming = ranges.map(() => 0);
  for (let i = 0; i < ranges.length; i++) {
    const prior = ranges[i]!;
    for (let j = i + 1; j < ranges.length; j++) {
      const next = ranges[j]!;
      if (next.pid !== prior.pid || next.start >= prior.end) break;
      if (++comparisons > maxLifetimeComparisons) return incomplete("The mutex lifetime comparison limit was reached.");
      if (prior.start !== next.start || prior.end !== next.end)
        return incomplete("Mutex storage ranges overlap without a qualified lifetime transition.");
      if (prior.idle || next.idle) return incomplete("An idle mutex shares an address with another lifetime.");
      const priorFirst = endedBefore(prior, next);
      const nextFirst = endedBefore(next, prior);
      if (!priorFirst && !nextFirst) {
        return incomplete("Mutex lifetimes sharing storage are not ordered.");
      }
      if (priorFirst && nextFirst) return incomplete("Mutex lifetime transitions are cyclic.");
      const from = priorFirst ? i : j;
      const to = priorFirst ? j : i;
      successors[from]!.push(to);
      incoming[to]!++;
    }
  }
  // Every proven transition must fit into one consistent lifetime order
  const ready = incoming.flatMap((count, index) => count === 0 ? [index] : []);
  for (let cursor = 0; cursor < ready.length; cursor++) {
    for (const next of successors[ready[cursor]!]!) {
      incoming[next]!--;
      if (incoming[next] === 0) ready.push(next);
    }
  }
  if (ready.length !== ranges.length) return incomplete("Mutex lifetime transitions are cyclic.");
  const edges: NativeMutexHandoff[] = [];
  for (const lock of locks.values()) {
    const mode = lock.creation!.mode;
    if ((mode === "pthread-recursive" || mode === "rust-std-mutex" || mode === "pthread-errorcheck") &&
        lock.operations > (lock.destruction ? 1 : 0)) continue;
    if (lock.acquisitions.length === 0 && lock.releases.size === 0) {
      const destruction = lock.destruction;
      if (lock.operations === 0 || (lock.operations === 1 && destruction &&
          destruction.status === "0" && destruction.tid === lock.creation!.tid &&
          BigInt(destruction.seq) > BigInt(lock.creation!.seq))) continue;
    }
    if (lock.acquisitions.filter((item) => item.predecessorToken === "0").length !== 1) {
      return incomplete("The first mutex acquisition is ambiguous.");
    }
    const consumed = new Set<string>();
    for (const acquire of lock.acquisitions) {
      const token = acquire.predecessorToken!;
      if (token === "0") continue;
      const release = lock.releases.get(token);
      const successor = lock.releases.get((BigInt(token) + 1n).toString());
      if (!release || consumed.has(token) || (release.start.tid === acquire.tid &&
          BigInt(release.start.seq) >= BigInt(acquire.seq)) || !successor ||
          successor.owner.tid !== acquire.tid || successor.owner.seq !== acquire.seq) {
        return incomplete("A mutex predecessor is missing or ambiguous.");
      }
      consumed.add(token);
      edges.push({ pid: acquire.pid, lockId: acquire.lockId, token, owner: reference(release.owner),
        release: reference(release.start), completion: reference(release.end), acquire: reference(acquire),
        successorRelease: reference(successor.start) });
    }
    const tokens = [...lock.releases.keys()].sort((first, second) => BigInt(first) < BigInt(second) ? -1 : 1);
    if (tokens.some((token, index) => BigInt(token) !== BigInt(index + 1)) ||
      lock.acquisitions.length !== lock.releases.size && lock.acquisitions.length !== lock.releases.size + 1) {
      return incomplete("A mutex token sequence is incomplete.");
    }
  }
  edges.sort((first, second) => first.pid !== second.pid ? first.pid < second.pid ? -1 : 1 :
    first.lockId !== second.lockId ? first.lockId < second.lockId ? -1 : 1 : BigInt(first.token) < BigInt(second.token) ? -1 : 1);
  return finish(partial
    ? { status: "partial", edges, reason: partialRecursive
        ? "Recursive mutex handoffs are not qualified."
        : "Some mutex modes do not emit qualified handoffs." }
    : { status: "qualified", edges, reason: null });
}
