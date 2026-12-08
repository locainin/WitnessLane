// Reconstructs lock and join context from the native journal
// Tracks observed operations and historical lock order
// Keeps incomplete or unresolved activity qualified

import { identity, isLockAttempt, parseNativeObservations, type NativeJournalChannel, type NativeLockMode, type NativeObservation } from "./records";

interface AcquisitionOrder {
  threadId: string;
  outer: string;
  inner: string;
  outerSite: string;
  innerSite: string;
}

interface OrderObservation extends AcquisitionOrder {
  position: number;
  guards: readonly string[];
}

export interface PotentialOrder {
  kind: "potential-lock-order";
  forward: AcquisitionOrder;
  reverse: AcquisitionOrder;
}

export interface ObservedJoin {
  threadId: string;
  targetThreadId: string | null;
  siteId: string;
  status: "pending" | "completed" | "failed";
}

export interface PendingLockRequest {
  threadId: string;
  lockId: string;
  mode: NativeLockMode;
  requestSite: string;
  requestPosition: number;
  owner: { threadId: string; acquisitionSite: string; acquisitionPosition: number } | null;
}

interface ThreadWindow {
  start: number;
  end: number;
  token: string;
}

interface HeldLock { site: string; position: number }
interface JoinObservation { pid: string; token: string; nativeTarget: string; result: ObservedJoin }

type ThreadObservation = Extract<NativeObservation, { threadToken: string }>;
type LockObservation = Extract<NativeObservation, { lockId: string }>;
const maximumOrders = 2_048;
const maximumFindings = 32;

function qualifiedLockMode(mode: NativeLockMode): boolean {
  return mode === "pthread-normal" || mode === "pthread-default" || mode === "rust-std-mutex";
}

function orderKey(outer: string, inner: string): string {
  return `${outer}/${inner}`;
}

function orderEvidence({ threadId, outer, inner, outerSite, innerSite }: OrderObservation): AcquisitionOrder {
  return { threadId, outer, inner, outerSite, innerSite };
}

function overlapsWindows(windows: Map<string, ThreadWindow>, a: OrderObservation, b: OrderObservation): boolean {
  const left = windows.get(a.threadId);
  const right = windows.get(b.threadId);
  if (!left || !right) return false;
  // Journal positions delimit observed lifetimes and do not add synchronization edges
  const start = Math.max(left.start, right.start);
  const end = Math.min(left.end, right.end);
  return start < Math.min(a.position, b.position) && Math.max(a.position, b.position) < end;
}

function opposingOrder(windows: Map<string, ThreadWindow>, current: OrderObservation, other: OrderObservation): boolean {
  return current.threadId !== other.threadId && overlapsWindows(windows, current, other) &&
    !current.guards.some((guard) => other.guards.includes(guard));
}

function potentialOrders(orders: readonly OrderObservation[], windows: Map<string, ThreadWindow>) {
  const prior = new Map<string, OrderObservation[]>();
  const reported = new Set<string>();
  const findings: PotentialOrder[] = [];
  for (const item of orders) {
    const key = orderKey(item.outer, item.inner);
    const reverse = orderKey(item.inner, item.outer);
    if (!reported.has(key) && !reported.has(reverse)) {
      const opposed = prior.get(reverse)?.find((other) => opposingOrder(windows, item, other));
      if (opposed) {
        findings.push({ kind: "potential-lock-order", forward: orderEvidence(opposed), reverse: orderEvidence(item) });
        reported.add(key);
        if (findings.length >= maximumFindings) break;
      }
    }
    const existing = prior.get(key) ?? [];
    existing.push(item);
    prior.set(key, existing);
  }
  return findings;
}

class JournalHistory {
  readonly windows = new Map<string, ThreadWindow>();
  readonly joins: JoinObservation[] = [];
  readonly threadsByToken = new Map<string, string | null>();
  readonly orders: OrderObservation[] = [];
  readonly modes = new Set<string>();
  readonly held = new Map<string, Map<string, HeldLock>>();
  readonly requests = new Map<string, { position: number; blocking: boolean }>();
  readonly pending = new Map<string, { token: string; site: string; join: JoinObservation }>();
  position = 0;
  limited = false;

  observe(item: NativeObservation): void {
    this.position++;
    const thread = `${item.pid}:${item.tid}`;
    // The process leader never emits thread-start; seed its lifetime window on first observation
    if (item.tid === item.pid && !this.windows.has(thread)) {
      this.windows.set(thread, { start: 0, end: Infinity, token: "0" });
    }
    const window = this.windows.get(thread);
    // Cleanup observations extend the proven live interval after callback return
    if (window && Number.isFinite(window.end)) window.end = this.position;
    if ("lockId" in item) this.lock(thread, item);
    else this.thread(thread, item);
  }

  private lock(thread: string, item: LockObservation): void {
    const identity = `${item.pid}:${item.lockId}`;
    if (item.kind === "lock-created" && qualifiedLockMode(item.mode)) this.modes.add(identity);
    // Keep the journal position only while the request has no recorded result
    if (isLockAttempt(item.kind)) this.requests.set(thread, { position: this.position, blocking: item.kind === "lock-request" });
    const request = this.requests.get(thread);
    if (item.kind === "lock-acquired" || item.kind === "lock-failed") this.requests.delete(thread);
    if (item.kind === "lock-release-start") this.held.get(thread)?.delete(identity);
    if (item.kind !== "lock-acquired" || !this.modes.has(identity)) return;
    const held = this.held.get(thread) ?? new Map();
    this.held.set(thread, held);
    // A successful try-lock can guard later operations without defining a blocking order
    if (request?.blocking) {
      for (const [outer, acquisition] of held) {
        if (this.orders.length >= maximumOrders || held.size > 64) { this.limited = true; break; }
        // Only previously observed successful acquisitions qualify as enclosing guards
        const guards = [...held].filter(([, guard]) => guard.position < acquisition.position).map(([id]) => id);
        this.orders.push({ threadId: thread, outer, inner: identity, outerSite: acquisition.site,
          innerSite: item.site, guards, position: this.position });
      }
    }
    held.set(identity, { site: item.site, position: this.position });
  }

  private thread(thread: string, item: ThreadObservation): void {
    if (item.kind === "thread-start" && !this.windows.has(thread)) {
      this.windows.set(thread, { start: this.position, end: Infinity, token: item.threadToken });
      if (item.threadToken !== "0") {
        const token = `${item.pid}:${item.threadToken}`;
        this.threadsByToken.set(token, this.threadsByToken.has(token) ? null : thread);
      }
    } else if (item.kind === "thread-function-return") {
      const window = this.windows.get(thread);
      if (window && window.token === item.threadToken) window.end = this.position;
      else this.windows.delete(thread);
    } else if (item.kind === "join-start") {
      this.startJoin(thread, item);
    } else if (item.kind === "join-end") {
      this.finishJoin(thread, item);
    }
  }

  private startJoin(thread: string, item: ThreadObservation): void {
    const result: ObservedJoin = { threadId: thread, targetThreadId: null, siteId: item.site, status: "pending" };
    const join: JoinObservation = { pid: item.pid, token: item.threadToken, nativeTarget: item.targetTid, result };
    this.joins.push(join);
    this.pending.set(thread, { token: item.threadToken, site: item.site, join });
  }

  private finishJoin(thread: string, item: ThreadObservation): void {
    const pending = this.pending.get(thread);
    if (!pending || pending.token !== item.threadToken || pending.site !== item.site) return;
    // Adopt a resolved native target tid from join-end or mark any mismatch as a conflict
    if (pending.join.nativeTarget === "0") pending.join.nativeTarget = item.targetTid;
    else if (item.targetTid !== pending.join.nativeTarget) pending.join.nativeTarget = "conflict";
    pending.join.result.status = item.status === "0" ? "completed" : "failed";
    this.pending.delete(thread);
  }

  joinEvidence({ pid, token, nativeTarget, result }: JoinObservation): ObservedJoin {
    const target = this.threadsByToken.get(`${pid}:${token}`) ?? null;
    const matches = target !== null && (nativeTarget === "0" || target === `${pid}:${nativeTarget}`);
    return { ...result, targetThreadId: matches ? target : null };
  }
}

export function nativeHistory(raw: string | NativeJournalChannel, sites: ReadonlySet<string>, unqualified?: ReadonlySet<string>) {
  const history = new JournalHistory();
  const observations = parseNativeObservations(raw, sites, (item) => history.observe(item));
  if (!observations) return null;
  // A missing release result cannot establish a held lock or a common guard
  const qualifiedOrders = history.orders.filter((item) => !observations.uncertainReleases.has(item.outer) &&
    !observations.uncertainReleases.has(item.inner) && !unqualified?.has(item.outer) && !unqualified?.has(item.inner)).map((item) => ({
    ...item, guards: item.guards.filter((guard) => !observations.uncertainReleases.has(guard) && !unqualified?.has(guard)),
  }));
  const orders = potentialOrders(qualifiedOrders, history.windows);
  const joins = history.joins.map((join) => history.joinEvidence(join));
  const pendingLocks: PendingLockRequest[] = [];
  for (const thread of observations.threads.values()) {
    if (!thread.pending?.blocking) continue;
    // The parser requires each pending request to refer to a live lock
    const lock = observations.locks.get(identity(thread.pid, thread.pending.lockId))!;
    if (!qualifiedLockMode(lock.mode)) continue;
    if (pendingLocks.length === maximumFindings) { history.limited = true; break; }
    const threadId = identity(thread.pid, thread.tid);
    const lockId = identity(thread.pid, lock.lockId);
    let owner: PendingLockRequest["owner"] = null;
    if (lock.owner && !unqualified?.has(lockId)) {
      const ownerId = identity(thread.pid, lock.owner.tid);
      owner = { threadId: ownerId, acquisitionSite: lock.owner.site,
        acquisitionPosition: history.held.get(ownerId)!.get(lockId)!.position };
    }
    pendingLocks.push({ threadId, lockId, mode: lock.mode, requestSite: thread.pending.site,
      requestPosition: history.requests.get(threadId)!.position, owner });
  }
  return { orders, joins, pendingLocks, limited: history.limited || orders.length === maximumFindings };
}
