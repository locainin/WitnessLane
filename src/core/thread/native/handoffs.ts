// Qualifies thread creation and join observations by their native token
// Retains the original journal references for each ordering relationship
// Rejects missing, reused, or contradictory lifecycle evidence

import { decodeNativeChannel, decodeNativeJournal, type NativeJournalChannel, type NativeObservation } from "../../journal/records";
import { freezeSnapshot } from "../../trace/snapshot";

type ThreadRecord = Extract<NativeObservation, { threadToken: string }>;
export interface NativeThreadReference {
  readonly tid: string;
  readonly seq: string;
  readonly observationOrder: string;
  readonly site: string;
}
export interface NativeThreadHandoff {
  readonly kind: "create" | "join";
  readonly pid: string;
  readonly token: string;
  readonly before: NativeThreadReference;
  readonly after: NativeThreadReference;
  readonly libcThreadProvider?: "glibc";
}
export type NativeThreadHandoffs =
  | { readonly status: "qualified"; readonly edges: readonly NativeThreadHandoff[]; readonly reason: null }
  | { readonly status: "incomplete"; readonly edges: readonly []; readonly reason: string };

interface Pair { start?: ThreadRecord; end?: ThreadRecord }
interface Child { start?: ThreadRecord; end?: ThreadRecord }

function reference(item: NativeObservation): NativeThreadReference {
  return { tid: item.tid, seq: item.seq, observationOrder: item.observationOrder!, site: item.site };
}

function acyclic(threads: ReadonlyMap<string, NativeObservation[]>, edges: readonly NativeThreadHandoff[]): boolean {
  const incoming = new Map<string, number>();
  const successors = new Map<string, string[]>();
  const key = (item: Pick<NativeObservation, "tid" | "seq">): string => `${item.tid}:${item.seq}`;
  const link = (before: string, after: string): void => {
    const list = successors.get(before) ?? [];
    list.push(after);
    successors.set(before, list);
    incoming.set(after, (incoming.get(after) ?? 0) + 1);
  };
  for (const rows of threads.values()) for (const [index, item] of rows.entries()) {
    const id = key(item);
    if (!incoming.has(id)) incoming.set(id, 0);
    const previous = rows[index - 1];
    if (previous) link(key(previous), id);
  }
  for (const edge of edges) link(key(edge.before), key(edge.after));
  const ready = [...incoming].filter(([, count]) => count === 0).map(([id]) => id);
  let checked = 0;
  for (let index = 0; index < ready.length; index++) {
    const current = ready[index]!;
    checked++;
    for (const next of successors.get(current) ?? []) {
      const count = incoming.get(next)! - 1;
      incoming.set(next, count);
      if (count === 0) ready.push(next);
    }
  }
  return checked === incoming.size;
}

// Parent and child records may arrive in either file order
export function nativeThreadHandoffs(raw: string | NativeJournalChannel, sites: ReadonlySet<string>, pid: string, truncated: boolean,
  mode: "all" | "creates" = "all", allowSignaledPrefix = false): NativeThreadHandoffs {
  const finish = (result: NativeThreadHandoffs): NativeThreadHandoffs => { freezeSnapshot(result); return result; };
  const incomplete = (reason: string): NativeThreadHandoffs => finish({ status: "incomplete", edges: [], reason });
  const journal = typeof raw === "string" ? decodeNativeJournal(raw, sites, truncated) : decodeNativeChannel(raw, sites, truncated);
  if (journal.status !== "valid" || journal.records.length === 0) return incomplete(journal.reason ?? "The native journal is unavailable.");
  const threads = new Map<string, NativeObservation[]>();
  for (const item of journal.records) {
    if (item.pid !== pid || !item.observationOrder) return incomplete("A thread observation has an unknown origin or order.");
    const list = threads.get(item.tid) ?? [];
    list.push(item);
    threads.set(item.tid, list);
  }

  const creates = new Map<string, Pair>();
  const children = new Map<string, Child>();
  const joins: Pair[] = [];
  const childThreads = new Set<string>();
  for (const rows of threads.values()) {
    rows.sort((first, second) => BigInt(first.seq) < BigInt(second.seq) ? -1 : BigInt(first.seq) > BigInt(second.seq) ? 1 : 0);
    let sequence = 0n;
    let order = 0n;
    let pendingCreate: ThreadRecord | undefined;
    const pendingJoins = new Map<string, ThreadRecord>();
    for (const item of rows) {
      if (BigInt(item.seq) !== ++sequence || BigInt(item.observationOrder!) <= order) {
        return incomplete("A thread journal has a gap, reused identity, or inconsistent order.");
      }
      order = BigInt(item.observationOrder!);
      if (!("threadToken" in item)) continue;
      // Unqualified joins do not change the identity proven by a creation
      if (mode === "creates" && (item.kind === "join-start" || item.kind === "join-end")) continue;
      if (item.threadToken === "0") return incomplete("A thread operation has no qualified token.");
      if (item.kind === "thread-create-start") {
        if (pendingCreate || creates.has(item.threadToken) || item.status !== "0" || item.parentTid !== item.tid || item.targetTid !== "0") {
          return incomplete("A thread creation is ambiguous.");
        }
        pendingCreate = item;
        creates.set(item.threadToken, { start: item });
      } else if (item.kind === "thread-create-end") {
        if (!pendingCreate || item.threadToken !== pendingCreate.threadToken || item.site !== pendingCreate.site ||
            item.parentTid !== item.tid || item.targetTid !== "0") return incomplete("A thread creation completion is ambiguous.");
        creates.get(item.threadToken)!.end = item;
        pendingCreate = undefined;
      } else if (item.kind === "thread-start") {
        if (children.has(item.threadToken) || childThreads.has(item.tid) || item.status !== "0" || item.seq !== "1" ||
            item.targetTid !== item.tid || item.parentTid === "0" || item.parentTid === item.tid) {
          return incomplete("A child thread identity is ambiguous.");
        }
        childThreads.add(item.tid);
        children.set(item.threadToken, { start: item });
      } else if (item.kind === "thread-function-return") {
        const child = children.get(item.threadToken);
        if (!child?.start || child.end || child.start.tid !== item.tid || child.start.site !== item.site ||
            child.start.parentTid !== item.parentTid || item.targetTid !== item.tid || item.status !== "0") {
          return incomplete("A child thread completion is ambiguous.");
        }
        child.end = item;
      } else if (item.kind === "join-start") {
        if (pendingJoins.has(item.threadToken) || item.status !== "0") return incomplete("A thread join is ambiguous.");
        pendingJoins.set(item.threadToken, item);
      } else if (item.kind === "join-end") {
        // A join-start before the child enters its wrapper may record targetTid 0 while join-end carries the resolved child tid
        const pendingJoin = pendingJoins.get(item.threadToken);
        const targetConflict = pendingJoin && pendingJoin.targetTid !== "0" && item.targetTid !== pendingJoin.targetTid;
        if (!pendingJoin || item.site !== pendingJoin.site ||
            targetConflict || item.parentTid !== pendingJoin.parentTid) {
          return incomplete("A thread join completion is ambiguous.");
        }
        joins.push({ start: pendingJoin, end: item });
        pendingJoins.delete(item.threadToken);
      }
    }
    if (pendingCreate || (!allowSignaledPrefix && pendingJoins.size > 0)) return incomplete("A thread operation did not finish.");
  }

  const edges: NativeThreadHandoff[] = [];
  for (const [token, create] of creates) {
    if (!create.start || !create.end) return incomplete("A thread creation is incomplete.");
    const child = children.get(token);
    if (create.end.status !== "0") {
      if (child) return incomplete("A failed creation has a child observation.");
      continue;
    }
    if (!child?.start || (!allowSignaledPrefix && !child.end) ||
        child.start.parentTid !== create.start.tid || child.start.site !== create.start.site) {
      return incomplete("A created thread lifetime is incomplete or contradictory.");
    }
    edges.push({ kind: "create", pid, token, before: reference(create.start), after: reference(child.start),
      ...(create.end.libcThreadProvider ? { libcThreadProvider: create.end.libcThreadProvider } : {}) });
  }
  for (const token of children.keys()) if (!creates.has(token)) return incomplete("A child has no recorded creation.");
  const joined = new Set<string>();
  for (const join of joins) {
    const { start, end } = join;
    if (!start || !end) return incomplete("A thread join is incomplete.");
    const child = children.get(start.threadToken);
    // Verify both join-start and join-end native tids against the child thread start record when non-zero
    if (!child?.start || !child.end || (start.targetTid !== "0" && start.targetTid !== child.start.tid) ||
        (end.targetTid !== "0" && end.targetTid !== child.start.tid)) {
      return incomplete("A join target is unknown or contradictory.");
    }
    if (end.status !== "0") continue;
    if (joined.has(start.threadToken) || start.tid === child.start.tid) return incomplete("A completed join is ambiguous.");
    joined.add(start.threadToken);
    // A successful join also waits for journal activity in thread-local destructors
    const last = threads.get(child.start.tid)!.at(-1)!;
    edges.push({ kind: "join", pid, token: start.threadToken, before: reference(last), after: reference(end),
      ...(end.libcThreadProvider ? { libcThreadProvider: end.libcThreadProvider } : {}) });
  }
  if (!acyclic(threads, edges)) return incomplete("Thread ordering relationships form a cycle.");
  return finish({ status: "qualified", edges, reason: null });
}
