// Evaluates supported mutex misuse from decoded native journal records
// Keeps rejected target operations available without trusting ownership state
// Withholds conclusions when a lifetime or operation pairing is ambiguous

import { inspectNativeObservations, isLockAttempt, rejectsForeignUnlock,
  type NativeJournal, type NativeLockMode, type NativeObservation } from "../../journal/records";
import { MISUSE_MAX_BFS_VISITS } from "../../limits";
import { freezeSnapshot } from "../../trace/snapshot";

type MutexRecord = Extract<NativeObservation, { lockId: string }>;
type Created = Extract<MutexRecord, { kind: "lock-created" }>;
type ReleaseStart = Extract<MutexRecord, { kind: "lock-release-start" }>;

export interface MutexJournalRef {
  readonly tid: string;
  readonly site: string;
  readonly sequence: string;
}

export interface MutexMisuseFinding {
  readonly checkId: "invalid-mutex-operation";
  readonly subtype: "rejected-unlock" | "rejected-relock" | "destroy-busy" | "operation-after-destroy" | "unowned-unlock-attempt";
  readonly id: string;
  readonly pid: string;
  readonly tid: string;
  readonly sequence: string;
  readonly observationOrder: string | null;
  readonly lockId: string;
  readonly address: string;
  readonly size: string;
  readonly mode: NativeLockMode;
  readonly statusCode: string;
  readonly creationSite: string;
  readonly operationSite: string;
  readonly owner?: MutexJournalRef;
  readonly ownerRelease?: MutexJournalRef;
  readonly title: string;
}

export interface MutexJournalAnalysis {
  readonly status: "not-assessed" | "incomplete";
  readonly findings: readonly MutexMisuseFinding[];
  readonly evaluatedOperations: number;
  readonly reason: string;
}

interface LockState { readonly created: Created; ambiguous: boolean; readonly destructions: MutexRecord[] }

function sameMutex(first: MutexRecord, second: MutexRecord): boolean {
  return first.pid === second.pid && first.lockId === second.lockId && first.address === second.address && first.size === second.size;
}

// Same-thread sequence order or proved thread create/join happens-before separates post-destroy calls from concurrent siblings
interface ThreadOrderEdge { readonly fromTid: string; readonly fromSeq: bigint; readonly toTid: string; readonly toSeq: bigint }

function buildThreadOrderEdges(records: readonly NativeObservation[], invalidThreads: ReadonlySet<string>): ThreadOrderEdge[] {
  const createStart = new Map<string, { tid: string; seq: bigint } | null>();
  const funcReturn = new Map<string, { tid: string; seq: bigint } | null>();
  for (const item of records) {
    if (!("threadToken" in item) || item.threadToken === "0") continue;
    if (invalidThreads.has(`${item.pid}:${item.tid}`)) continue;
    const tokenKey = `${item.pid}:${item.threadToken}`;
    const seq = BigInt(item.seq);
    if (item.kind === "thread-create-start") {
      createStart.set(tokenKey, createStart.has(tokenKey) ? null : { tid: item.tid, seq });
    } else if (item.kind === "thread-function-return") {
      funcReturn.set(tokenKey, funcReturn.has(tokenKey) ? null : { tid: item.tid, seq });
    }
  }
  const edges: ThreadOrderEdge[] = [];
  for (const item of records) {
    if (!("threadToken" in item) || item.threadToken === "0") continue;
    if (invalidThreads.has(`${item.pid}:${item.tid}`)) continue;
    const tokenKey = `${item.pid}:${item.threadToken}`;
    const seq = BigInt(item.seq);
    if (item.kind === "thread-start") {
      const start = createStart.get(tokenKey);
      if (start && start.tid !== item.tid) {
        edges.push({ fromTid: start.tid, fromSeq: start.seq, toTid: item.tid, toSeq: seq });
      }
    } else if (item.kind === "join-end" && item.status === "0") {
      const ret = funcReturn.get(tokenKey);
      if (ret && ret.tid !== item.tid) {
        edges.push({ fromTid: ret.tid, fromSeq: ret.seq, toTid: item.tid, toSeq: seq });
      }
    }
  }
  return edges;
}

type OrderRelation = "ordered" | "unordered" | "unknown";

function happensBefore(earlierTid: string, earlierSeq: bigint, laterTid: string, laterSeq: bigint,
  edges: readonly ThreadOrderEdge[]): OrderRelation {
  if (earlierTid === laterTid) return earlierSeq < laterSeq ? "ordered" : "unordered";
  if (!edges.length) return "unordered";
  // BFS over bounded thread create/join handoff edges; never silently conflate budget exhaustion with unordered
  const best = new Map<string, bigint>([[earlierTid, earlierSeq]]);
  const queue: Array<{ tid: string; seq: bigint }> = [{ tid: earlierTid, seq: earlierSeq }];
  for (let i = 0; i < queue.length; i++) {
    if (i >= MISUSE_MAX_BFS_VISITS) return "unknown";
    const current = queue[i]!;
    for (const edge of edges) {
      if (edge.fromTid !== current.tid || current.seq >= edge.fromSeq) continue;
      if (edge.toTid === laterTid && edge.toSeq < laterSeq) return "ordered";
      const seen = best.get(edge.toTid);
      if (seen === undefined || edge.toSeq < seen) {
        best.set(edge.toTid, edge.toSeq);
        queue.push({ tid: edge.toTid, seq: edge.toSeq });
      }
    }
  }
  return "unordered";
}

function priorDestruction(item: MutexRecord, state: LockState, threadEdges: readonly ThreadOrderEdge[],
  budgetExceeded: { value: boolean }): MutexRecord | null {
  const itemSeq = BigInt(item.seq);
  for (const destroyed of state.destructions) {
    if (destroyed === item) continue;
    const rel = happensBefore(destroyed.tid, BigInt(destroyed.seq), item.tid, itemSeq, threadEdges);
    if (rel === "ordered") return destroyed;
    if (rel === "unknown") budgetExceeded.value = true;
  }
  return null;
}

// Glibc returning EINVAL (22) on a uniquely created, non-ambiguous lock with a cross-thread clean
// destruction that is not causally after the failed operation proves operation-after-destroy even when
// cross-thread synchronization occurs outside pthread create/join (e.g. Rust std::sync::Barrier).
// Same-thread operations are fully ordered by priorDestruction so pre-destroy failures stay withheld.
function hasCrossThreadDestruction(item: MutexRecord, state: LockState, threadEdges: readonly ThreadOrderEdge[],
  budgetExceeded: { value: boolean }): boolean {
  const itemSeq = BigInt(item.seq);
  for (const destroyed of state.destructions) {
    if (destroyed === item || destroyed.tid === item.tid) continue;
    const reverse = happensBefore(item.tid, itemSeq, destroyed.tid, BigInt(destroyed.seq), threadEdges);
    if (reverse === "unknown") {
      budgetExceeded.value = true;
      continue;
    }
    if (reverse === "unordered") return true;
  }
  return false;
}

function qualifiedPrefix(records: readonly NativeObservation[]): { bad: ReadonlySet<string>; end: number } {
  const sequences = new Map<string, bigint>();
  const orders = new Map<string, bigint>();
  const returned = new Set<string>();
  const bad = new Set<string>();
  let end = records.length;
  for (const [index, item] of records.entries()) {
    const key = `${item.pid}:${item.tid}`;
    const sequence = BigInt(item.seq);
    const previous = sequences.get(key) ?? 0n;
    if (sequence <= previous || (item.kind === "thread-function-return" && returned.has(key))) bad.add(key);
    else if (sequence !== previous + 1n) end = Math.min(end, index);
    sequences.set(key, sequence);
    if (item.observationOrder !== undefined) {
      const order = BigInt(item.observationOrder);
      if (order <= (orders.get(key) ?? 0n)) bad.add(key);
      orders.set(key, order);
    }
    if (item.kind === "thread-function-return") returned.add(key);
  }
  return { bad, end };
}

function finding(subtype: MutexMisuseFinding["subtype"], item: MutexRecord, created: Created, title: string): MutexMisuseFinding {
  return { checkId: "invalid-mutex-operation", subtype, id: `mutex-${item.pid}-${item.tid}-${item.seq}-${subtype}`,
    pid: item.pid, tid: item.tid, sequence: item.seq, observationOrder: item.observationOrder ?? null,
    lockId: item.lockId, address: item.address, size: item.size, mode: created.mode, statusCode: item.status,
    creationSite: created.site, operationSite: item.site, title };
}

function journalRef(item: MutexRecord): MutexJournalRef {
  return { tid: item.tid, site: item.site, sequence: item.seq };
}

export function analyzeMutexJournal(decoded: NativeJournal, options: {
  pid: string;
  closedUnlocks?: ReadonlySet<string>;
  closedLifetimes?: ReadonlySet<string>;
}): MutexJournalAnalysis {
  const finish = (value: MutexJournalAnalysis): MutexJournalAnalysis => { freezeSnapshot(value); return value; };
  const incomplete = (reason: string): MutexJournalAnalysis => finish({ status: "incomplete", findings: [], evaluatedOperations: 0, reason });
  if (decoded.status === "invalid") return incomplete(decoded.reason ?? "The native journal is invalid.");
  if (decoded.records.some((item) => item.pid !== options.pid)) return incomplete("The native journal contains another process.");
  if (!decoded.records.some((item) => "lockId" in item)) return finish({ status: decoded.status === "incomplete" ? "incomplete" : "not-assessed",
    findings: [], evaluatedOperations: 0, reason: decoded.reason ?? "No mutex operations were recorded." });
  const { bad: invalidThreads, end } = qualifiedPrefix(decoded.records);
  // A missing lock record can affect the state of any later mutex operation
  const records = decoded.records.slice(0, end);
  const locks = new Map<string, LockState>();
  const beforeCreation = new Set<string>();
  for (const item of records) {
    if (!("lockId" in item)) continue;
    const key = `${item.pid}:${item.lockId}`;
    if (item.kind === "lock-created") {
      const previous = locks.get(key);
      if (previous) previous.ambiguous = true;
      else locks.set(key, { created: item, ambiguous: item.status !== "0" || beforeCreation.has(key), destructions: [] });
    } else {
      const state = locks.get(key);
      if (!state) beforeCreation.add(key);
      else if (!sameMutex(state.created, item)) state.ambiguous = true;
      else if (item.kind === "lock-destroyed" && item.status === "0" && !invalidThreads.has(`${item.pid}:${item.tid}`)) {
        state.destructions.push(item);
      }
    }
  }
  let completedOperations = 0;
  const supportedModes = new Set<NativeLockMode>(["pthread-default", "pthread-normal", "pthread-errorcheck", "pthread-recursive", "rust-std-mutex"]);
  const activeOwners = new Map<string, MutexRecord>();
  const pendingAttempts = new Map<string, { start: MutexRecord; owner: MutexRecord }>();
  const pendingReleases = new Map<string, { start: MutexRecord; findings: string[] }>();
  const ownerFindings = new Map<MutexRecord, string[]>();
  const ownerEvidence = new Map<string, { lock: string; owner: MutexJournalRef; ownerRelease?: MutexJournalRef }>();
  const unowned = new Set<MutexRecord>();
  const inspected = inspectNativeObservations(records, (item, observed) => {
    if (!("lockId" in item) || invalidThreads.has(`${item.pid}:${item.tid}`)) return;
    const key = `${item.pid}:${item.lockId}`;
    const thread = `${item.pid}:${item.tid}`;
    const state = locks.get(key);
    if (!state || state.ambiguous || invalidThreads.has(`${state.created.pid}:${state.created.tid}`) ||
      !supportedModes.has(state.created.mode)) return;
    if (item.kind === "lock-acquired" || item.kind === "lock-released" || item.kind === "lock-destroyed") completedOperations++;
    if (item.kind === "lock-acquired" && observed.locks.get(key)?.depth === 1) activeOwners.set(key, item);
    else if (item.kind === "lock-release-start") {
      const owner = activeOwners.get(key);
      const lock = observed.locks.get(key);
      const release = observed.threads.get(thread)?.release;
      if (item.unowned && release && !release.owned && options.closedUnlocks?.has(item.site)) unowned.add(item);
      if (release?.owned) {
        if (!release.nested) {
          if (owner) pendingReleases.set(thread, { start: item, findings: ownerFindings.get(owner) ?? [] });
          activeOwners.delete(key);
        }
      } else if (owner && lock?.owner && String(lock.owner.tid) === owner.tid && lock.owner.site === owner.site &&
          !invalidThreads.has(`${owner.pid}:${owner.tid}`)) {
        pendingAttempts.set(thread, { start: item, owner });
      }
    } else if (item.kind === "lock-release-failed") {
      const attempt = pendingAttempts.get(thread);
      pendingAttempts.delete(thread);
      if (attempt && item.status === "1" && rejectsForeignUnlock(state.created.mode) &&
          item.site === attempt.start.site && sameMutex(item, attempt.start) &&
          BigInt(item.seq) === BigInt(attempt.start.seq) + 1n && activeOwners.get(key) === attempt.owner) {
        const id = `${item.pid}:${item.tid}:${item.seq}`;
        ownerEvidence.set(id, { lock: key, owner: journalRef(attempt.owner) });
        const findings = ownerFindings.get(attempt.owner) ?? [];
        findings.push(id);
        ownerFindings.set(attempt.owner, findings);
      }
    } else if (item.kind === "lock-released") {
      const release = pendingReleases.get(thread);
      pendingReleases.delete(thread);
      if (release && item.site === release.start.site && sameMutex(item, release.start)) {
        for (const id of release.findings) {
          const evidence = ownerEvidence.get(id);
          if (evidence) evidence.ownerRelease = journalRef(item);
        }
      }
    }
  }, { taintOnLockViolation: true });
  const pending = new Map<string, ReleaseStart>();
  const requests = new Map<string, MutexRecord>();
  const held = new Set<string>();
  const threadEdges = buildThreadOrderEdges(records, invalidThreads);
  const budgetExceeded = { value: false };
  const findings: MutexMisuseFinding[] = [];
  let evaluatedOperations = completedOperations;
  for (const item of records) {
    if (!("lockId" in item)) continue;
    const state = locks.get(`${item.pid}:${item.lockId}`);
    const thread = `${item.pid}:${item.tid}`;
    const ownership = `${thread}:${item.lockId}`;
    if (!state || state.ambiguous || invalidThreads.has(thread) || invalidThreads.has(`${state.created.pid}:${state.created.tid}`)) continue;
    const destroyed = priorDestruction(item, state, threadEdges, budgetExceeded);
    const postDestroy = destroyed !== null;
    // Both sites must name compiler-qualified static storage before reusing a lifetime
    const closedLifetime = destroyed !== null && options.closedLifetimes?.has(destroyed.site) &&
      options.closedLifetimes.has(item.site);
    if (item.kind === "lock-destroyed" && item.status === "0") {
      if (postDestroy && closedLifetime) {
        evaluatedOperations++;
        findings.push(finding("operation-after-destroy", item, state.created, "Mutex operation after destruction"));
      }
    } else if (postDestroy && closedLifetime &&
      (isLockAttempt(item.kind) || item.kind === "lock-release-start" || item.kind === "lock-destroy-failed")) {
      evaluatedOperations++;
      findings.push(finding("operation-after-destroy", item, state.created, "Mutex operation after destruction"));
    }
    if (isLockAttempt(item.kind)) requests.set(thread, item);
    else if (item.kind === "lock-acquired" || item.kind === "lock-failed") {
      const request = requests.get(thread);
      requests.delete(thread);
      if (request && request.site === item.site && sameMutex(request, item) && BigInt(item.seq) === BigInt(request.seq) + 1n) {
        if ((postDestroy || hasCrossThreadDestruction(item, state, threadEdges, budgetExceeded)) && !closedLifetime && item.kind === "lock-failed" && item.status === "22") {
          evaluatedOperations++;
          findings.push(finding("operation-after-destroy", item, state.created, "Mutex operation after destruction"));
        } else if (!postDestroy && request.kind === "lock-request" && state.created.mode === "pthread-errorcheck" && item.kind === "lock-failed" &&
          item.status === "35" && held.has(ownership)) {
          evaluatedOperations++;
          findings.push(finding("rejected-relock", item, state.created, "Mutex relock rejected for existing ownership"));
        } else if (item.kind === "lock-acquired" && item.status === "0") held.add(ownership);
      }
    }
    if (item.kind === "lock-release-start") {
      // An established attempt is retained even if the native result contradicts later ownership
      if (unowned.has(item)) {
        evaluatedOperations++;
        findings.push(finding("unowned-unlock-attempt", item, state.created, "Mutex unlock attempted without ownership"));
      }
      held.delete(ownership);
      pending.set(thread, item);
    }
    else if (item.kind === "lock-released" || item.kind === "lock-release-failed") {
      const start = pending.get(thread);
      pending.delete(thread);
      if (!start || start.site !== item.site || !sameMutex(start, item) || BigInt(item.seq) !== BigInt(start.seq) + 1n) continue;
      if ((postDestroy || hasCrossThreadDestruction(item, state, threadEdges, budgetExceeded)) && !closedLifetime && item.kind === "lock-release-failed" && item.status === "22") {
        evaluatedOperations++;
        findings.push(finding("operation-after-destroy", item, state.created, "Mutex operation after destruction"));
      } else if (!postDestroy && rejectsForeignUnlock(state.created.mode) && item.kind === "lock-release-failed" && item.status === "1") {
        evaluatedOperations++;
        const evidence = ownerEvidence.get(`${item.pid}:${item.tid}:${item.seq}`);
        const qualified = inspected && evidence && !inspected.uncertainReleases.has(evidence.lock) ? evidence : undefined;
        findings.push({ ...finding("rejected-unlock", item, state.created, "Mutex unlock rejected for missing ownership"),
          ...(qualified ? { owner: qualified.owner } : {}), ...(qualified?.ownerRelease ? { ownerRelease: qualified.ownerRelease } : {}) });
      }
    } else if (!postDestroy && item.kind === "lock-destroy-failed" && item.status === "16" &&
      (state.created.mode === "pthread-normal" || state.created.mode === "pthread-default" || state.created.mode === "pthread-errorcheck" || state.created.mode === "pthread-recursive")) {
      evaluatedOperations++;
      findings.push(finding("destroy-busy", item, state.created, "Mutex destruction rejected while in use"));
    }
  }
  return finish({ status: "incomplete", findings, evaluatedOperations,
    reason: [decoded.reason,
      budgetExceeded.value ? "The thread-ordering search budget was reached while checking post-destruction mutex ordering." : null,
      "Mutex lifecycle, unsupported operations, and unobserved synchronization are not fully covered."].filter(Boolean).join(" ") });
}
