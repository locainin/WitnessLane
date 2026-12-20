// Reconstructs thread create/join, pthread/Rust mutex, and barrier synchronization edges
// Tracks active mutex and barrier address lifetimes so post-destroy memory reuse stays visible

import type { NativeObservation } from "../../../journal/records";
import { compilerSiteId, type CompilerInventory } from "../../../capture/compiler-inventory";
import { clockPrecedes, type EventClock } from "../../native/coherence";
import { nativeBarrierCandidates } from "../../../ordering/barriers";
import type { RawCaptureChannels } from "../../../recording/native";
import type { TraceEvent, ValidatedTrace } from "../../../trace";
import { addEdge, pushMap, type RuntimeGraph } from "./clock-graph";

export interface SyncObjectRange {
  readonly start: bigint;
  readonly end: bigint;
  readonly createNodeId: string;
  destroyNodeId: string | null;
}

export function collectSyncObjectRanges(
  trace: ValidatedTrace,
  journalRecords: readonly NativeObservation[],
  graph: RuntimeGraph,
): SyncObjectRange[] {
  const ranges: SyncObjectRange[] = [];
  const lockRangeByKey = new Map<string, SyncObjectRange>();
  for (const [idx, record] of journalRecords.entries()) {
    if (record.pid !== graph.pid) continue;
    const nodeId = graph.journalNodeIds.get(idx);
    if (!nodeId) continue;
    if (record.kind === "lock-created") {
      const start = BigInt(record.address);
      const size = BigInt(record.size);
      if (start > 0n && size > 0n) {
        const range: SyncObjectRange = { start, end: start + size, createNodeId: nodeId, destroyNodeId: null };
        ranges.push(range);
        lockRangeByKey.set(`${record.pid}:${record.lockId}`, range);
      }
    } else if (record.kind === "lock-destroyed" || record.kind === "lock-observation-end") {
      const range = lockRangeByKey.get(`${record.pid}:${record.lockId}`);
      if (range && range.destroyNodeId === null && record.status === "0") range.destroyNodeId = nodeId;
    }
  }

  const barrierRangeByLifetime = new Map<string, SyncObjectRange>();
  for (const event of trace.orderedEvents) {
    if (event.kind === "barrierinit" && event.barrier) {
      const start = BigInt(event.barrier.address);
      if (start > 0n) {
        const range: SyncObjectRange = { start, end: start + 32n, createNodeId: event.id, destroyNodeId: null };
        ranges.push(range);
        barrierRangeByLifetime.set(event.barrier.lifetime ?? event.barrier.address, range);
      }
    } else if (event.kind === "barrierdestroy" && event.barrier && event.barrier.status === "0") {
      const range = barrierRangeByLifetime.get(event.barrier.lifetime ?? event.barrier.address);
      if (range && range.destroyNodeId === null) range.destroyNodeId = event.id;
    }
  }
  return ranges;
}

export function addThreadSyncEdges(
  trace: ValidatedTrace,
  journalRecords: readonly NativeObservation[],
  graph: RuntimeGraph,
): boolean {
  const createStartByToken = new Map<string, string>();
  const childStartByToken = new Map<string, { nodeId: string; thread: string }>();
  const childEndByToken = new Map<string, string>();
  const joinEnds: { token: string; nodeId: string }[] = [];

  for (const [idx, record] of journalRecords.entries()) {
    if (record.pid !== graph.pid) continue;
    const nodeId = graph.journalNodeIds.get(idx);
    if (!nodeId || !("threadToken" in record)) continue;
    if (record.threadToken === "0") {
      if (record.kind === "thread-create-start" || record.kind === "thread-start" ||
          record.kind === "thread-function-return" || (record.kind === "join-end" && record.status === "0")) {
        return false;
      }
      continue;
    }
    if (record.kind === "thread-create-start") {
      if (createStartByToken.has(record.threadToken)) return false;
      createStartByToken.set(record.threadToken, nodeId);
    } else if (record.kind === "thread-start") {
      if (childStartByToken.has(record.threadToken)) return false;
      const thread = graph.threadByNative.get(record.tid) ?? `native:${record.tid}`;
      childStartByToken.set(record.threadToken, { nodeId, thread });
    } else if (record.kind === "thread-function-return") {
      if (childEndByToken.has(record.threadToken)) return false;
      childEndByToken.set(record.threadToken, nodeId);
    } else if (record.kind === "join-end" && record.status === "0") {
      joinEnds.push({ token: record.threadToken, nodeId });
    }
  }

  for (const [token, child] of childStartByToken) {
    const createNode = createStartByToken.get(token);
    if (!createNode) return false;
    addEdge(graph.edges, createNode, child.nodeId);
  }
  for (const { token, nodeId } of joinEnds) {
    const child = childStartByToken.get(token);
    const childEnd = (child ? graph.threadLastNode.get(child.thread) : undefined) ?? childEndByToken.get(token);
    if (!childEnd) return false;
    addEdge(graph.edges, childEnd, nodeId);
  }

  for (const relation of trace.bundle.relations) {
    if ((relation.kind === "join" || relation.kind === "barrier") &&
        graph.nodes.has(relation.beforeId) && graph.nodes.has(relation.afterId)) {
      addEdge(graph.edges, relation.beforeId, relation.afterId);
    }
  }
  return true;
}

interface LockStep {
  readonly kind: "acq" | "rel-start" | "rel-end" | "rel-fail";
  readonly nodeId: string;
  readonly tid: string;
  readonly unowned?: boolean;
  readonly predecessorToken?: string | undefined;
  readonly releaseToken?: string | undefined;
}

export function addMutexSyncEdges(
  journalRecords: readonly NativeObservation[],
  graph: RuntimeGraph,
): boolean {
  const releaseByToken = new Map<string, string>();
  const failedReleaseTokens = new Set<string>();
  const tokenLocks = new Set<string>();
  const lockModes = new Map<string, string>();
  const lockRecordsById = new Map<string, LockStep[]>();

  for (const [idx, record] of journalRecords.entries()) {
    if (record.pid !== graph.pid || !("lockId" in record)) continue;
    const nodeId = graph.journalNodeIds.get(idx);
    if (!nodeId) continue;
    const lockKey = `${record.pid}:${record.lockId}`;
    if (record.kind === "lock-created") {
      if (record.status !== "0" || lockModes.has(lockKey)) return false;
      lockModes.set(lockKey, record.mode);
      if (record.handoff === "normal-private-v1") tokenLocks.add(lockKey);
    } else if (record.kind === "lock-release-failed") {
      if (record.releaseToken) failedReleaseTokens.add(`${lockKey}:${record.releaseToken}`);
      pushMap(lockRecordsById, lockKey, { kind: "rel-fail", nodeId, tid: record.tid, releaseToken: record.releaseToken });
    } else if (record.kind === "lock-released") {
      pushMap(lockRecordsById, lockKey, { kind: "rel-end", nodeId, tid: record.tid, releaseToken: record.releaseToken });
    } else if (record.kind === "lock-release-start") {
      if (record.status !== "0") return false;
      if (record.releaseToken) {
        const tokenKey = `${lockKey}:${record.releaseToken}`;
        if (releaseByToken.has(tokenKey)) return false;
        releaseByToken.set(tokenKey, nodeId);
        tokenLocks.add(lockKey);
      }
      pushMap(lockRecordsById, lockKey, {
        kind: "rel-start",
        nodeId,
        tid: record.tid,
        unowned: record.unowned === "1",
        releaseToken: record.releaseToken,
      });
    } else if (record.kind === "lock-acquired") {
      // Robust-mutex recovery (e.g. EOWNERDEAD) or nonzero lock-acquired status is unmodeled
      if (record.status !== "0") return false;
      if (record.predecessorToken !== undefined) tokenLocks.add(lockKey);
      pushMap(lockRecordsById, lockKey, { kind: "acq", nodeId, tid: record.tid, predecessorToken: record.predecessorToken });
    }
  }

  for (const [lockKey, items] of lockRecordsById) {
    if (tokenLocks.has(lockKey)) {
      let seenInitial = false;
      const consumedTokens = new Set<string>();
      for (const item of items) {
        if (item.kind === "rel-start") {
          if (item.unowned || !item.releaseToken) return false;
          continue;
        }
        if (item.kind !== "acq") continue;
        if (item.predecessorToken === undefined) return false;
        if (item.predecessorToken === "0") {
          if (seenInitial) return false;
          seenInitial = true;
          continue;
        }
        if (consumedTokens.has(item.predecessorToken)) return false;
        consumedTokens.add(item.predecessorToken);
        const tokenKey = `${lockKey}:${item.predecessorToken}`;
        if (failedReleaseTokens.has(tokenKey)) return false;
        const relNode = releaseByToken.get(tokenKey);
        if (!relNode) return false;
        addEdge(graph.edges, relNode, item.nodeId);
      }
      continue;
    }

    // Non-token locks (e.g. rust-std-mutex, pthread-recursive, pthread-errorcheck) are serialized in journal ring-buffer order
    const mode = lockModes.get(lockKey);
    if (!mode || mode === "pthread-unknown") return false;
    const isRecursive = mode === "pthread-recursive";
    let ownerTid: string | null = null;
    let depth = 0;
    let lastRelease: string | null = null;
    const pendingOwnedRelease = new Set<string>();
    for (const item of items) {
      if (item.kind === "acq") {
        if (depth === 0) {
          if (lastRelease) addEdge(graph.edges, lastRelease, item.nodeId);
          ownerTid = item.tid;
          depth = 1;
        } else if (ownerTid === item.tid && isRecursive) {
          depth++;
        } else {
          return false;
        }
      } else if (item.kind === "rel-start") {
        if (item.unowned) continue;
        if (depth > 0 && ownerTid === item.tid) {
          pendingOwnedRelease.add(item.tid);
          depth--;
          if (depth === 0) {
            ownerTid = null;
            lastRelease = item.nodeId;
          }
        } else if (depth > 0) {
          return false;
        }
      } else if (item.kind === "rel-end") {
        if (!pendingOwnedRelease.delete(item.tid)) return false;
      } else if (item.kind === "rel-fail") {
        if (pendingOwnedRelease.delete(item.tid)) return false;
      }
    }
  }
  return true;
}

// Only one complete shared borrow can establish continuity across an idle gap
// Repeated addresses, an unwind or a missing return leave the handoff uncertain
export function scopedMutexBorrows(events: readonly TraceEvent[], inventory: CompilerInventory,
  clocks: ReadonlyMap<string, EventClock>) {
  const sites = new Map(inventory.sites.filter((site) => site.kind === "mutex-borrow")
    .map((site) => [compilerSiteId(site), site]));
  const markers = new Map<string, TraceEvent[]>();
  for (const event of events) {
    if (event.kind === "pointervalue" && event.value && sites.has(event.siteId ?? "")) {
      pushMap(markers, event.value, event);
    }
  }
  const borrows = new Map<string, { begin: EventClock; end: EventClock }>();
  for (const [address, pair] of markers) {
    const [first, last] = pair;
    if (pair.length !== 2 || !first || !last || first.threadId !== last.threadId || first.callId !== last.callId) continue;
    const start = sites.get(first.siteId ?? ""), finish = sites.get(last.siteId ?? "");
    if (start?.operation !== "begin" || finish?.operation !== "end" || start.functionName !== finish.functionName ||
        start.line !== finish.line || start.column !== finish.column) continue;
    const begin = clocks.get(first.id), end = clocks.get(last.id);
    if (begin && end && clockPrecedes(begin, end)) borrows.set(`${address}:4`, { begin, end });
  }
  // Use the original clocks so no handoff can serve as its own lifetime proof
  return (range: string, release: string, acquire: string) => {
    const borrow = borrows.get(range);
    return !!borrow && [release, acquire].every((id) => {
      const tick = clocks.get(id);
      return tick && clockPrecedes(borrow.begin, tick) && clockPrecedes(tick, borrow.end);
    });
  };
}

export function rustHandoffs(records: readonly NativeObservation[], graph: RuntimeGraph,
  insideBorrow?: ReturnType<typeof scopedMutexBorrows>) {
  const proven: [string, string][] = [];
  const possible: [string, string][] = [];
  const active = new Map<string, { range: string; release?: string; completed?: boolean }>();
  const idle = new Map<string, string>();
  for (const [index, record] of records.entries()) {
    if (record.pid !== graph.pid || !("lockId" in record)) continue;
    const node = graph.journalNodeIds.get(index);
    if (!node) continue;
    const range = `${record.address}:${record.size}`;
    if (record.kind === "lock-created") {
      if (record.mode === "rust-std-mutex") active.set(record.lockId, { range });
      else idle.delete(range);
      continue;
    }
    const lock = active.get(record.lockId);
    if (!lock || lock.range !== range || record.status !== "0") continue;
    if (record.kind === "lock-acquired") {
      const predecessor = idle.get(range);
      if (predecessor) {
        const inside = insideBorrow?.(range, predecessor, node);
        (inside ? proven : possible).push([predecessor, node]);
      }
      idle.delete(range);
    } else if (record.kind === "lock-release-start" && record.unowned !== "1") {
      lock.release = node;
      lock.completed = false;
    } else if (record.kind === "lock-released") {
      lock.completed = true;
    } else if (record.kind === "lock-observation-end") {
      if (lock.release && lock.completed) idle.set(range, lock.release);
      active.delete(record.lockId);
    } else if (record.kind === "lock-destroyed") {
      active.delete(record.lockId);
      idle.delete(range);
    }
  }
  return { proven, possible };
}

export function addBarrierSyncEdges(
  trace: ValidatedTrace,
  channels: RawCaptureChannels,
  graph: RuntimeGraph,
): boolean {
  const barriers = nativeBarrierCandidates(trace, channels);
  if (barriers.status === "incomplete" && !barriers.historyValid) return false;
  if (barriers.historyValid) {
    for (const round of barriers.candidates) {
      for (const arrival of round.arrivals) {
        if (!graph.nodes.has(arrival)) continue;
        for (const departure of round.departures) {
          if (graph.nodes.has(departure)) addEdge(graph.edges, arrival, departure);
        }
      }
    }
  }
  return true;
}
