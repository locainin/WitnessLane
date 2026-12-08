// Evaluates recorded memory accesses across C, Rust, and mixed executions using a unified runtime vector-clock graph
// Models thread create/join, C pthread and Rust std::sync::Mutex handoffs, barriers, and release/acquire atomics
// Separates heap allocation generations so address reuse cannot produce false-positive race findings

import { decodeNativeChannel, type NativeObservation } from "../../journal/records";
import { journalReplayOrders } from "../../evidence/native-access-context";
import { nativeBarrierCandidates } from "../../ordering/barriers";
import { onlyScopeStackDrops } from "../../coverage/process-boundary";
import { clockPrecedes, type EventClock } from "../native/coherence";
import type { NativeAccess, NativeRaceFinding } from "../native/model";
import { forEachRacePair, racePairOverlap } from "../native/pairs";
import type { NativeRecordingBundle } from "../../recording/native";
import type { TraceEvent, ValidatedTrace } from "../../trace";

const MAX_THREADS = 256;
const MAX_FINDINGS = 1024;
const MAX_ATOMIC_EDGES = 4096;

export interface RuntimeRaceResult {
  readonly findings: readonly NativeRaceFinding[];
  readonly evaluatedPairs: number;
  readonly reason: string;
}

// Branded scalar domains make cross-thread ThreadLocalOrder vs ProcessTimestampNs confusion a compile error
type ThreadLocalOrder = bigint & { readonly __brand: "ThreadLocalOrder" };
type ProcessTimestampNs = bigint & { readonly __brand: "ProcessTimestampNs" };
const asThreadLocalOrder = (value: bigint): ThreadLocalOrder => value as ThreadLocalOrder;
const asProcessTimestampNs = (value: string): ProcessTimestampNs => BigInt(value) as ProcessTimestampNs;

interface GraphNode {
  readonly id: string;
  readonly thread: string;
  readonly localOrder: ThreadLocalOrder;
}

interface HeapSpan {
  readonly id: string;
  readonly base: bigint;
  readonly end: bigint;
  readonly allocTs: ProcessTimestampNs;
  readonly allocClock: EventClock;
  freeTs: ProcessTimestampNs | null;
  freeClock: EventClock | null;
}

interface SyncObjectRange {
  readonly start: bigint;
  readonly end: bigint;
  readonly createNodeId: string;
  destroyNodeId: string | null;
}

interface AtomicWrite {
  readonly id: string;
  readonly thread: string;
  readonly address: string;
  readonly width: number;
  readonly value: string;
  readonly isAtomic: boolean;
  readonly isRelease: boolean;
}

interface AtomicAcquire {
  readonly id: string;
  readonly thread: string;
  readonly address: string;
  readonly width: number;
  readonly value: string;
}

const RELEASE_ORDERS = new Set(["release", "acq-rel", "seq-cst"]);
const ACQUIRE_ORDERS = new Set(["acquire", "acq-rel", "seq-cst"]);

function computeClocks(
  nodes: ReadonlyMap<string, GraphNode>,
  threadIndex: ReadonlyMap<string, number>,
  edges: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, EventClock> | null {
  const incoming = new Map<string, number>();
  for (const id of nodes.keys()) incoming.set(id, 0);
  for (const targets of edges.values()) {
    for (const target of targets) {
      if (incoming.has(target)) incoming.set(target, incoming.get(target)! + 1);
    }
  }
  const queue: string[] = [];
  for (const [id, deg] of incoming) {
    if (deg === 0) queue.push(id);
  }
  const threadCount = threadIndex.size;
  const ticks = new Uint32Array(threadCount);
  const clocks = new Map<string, EventClock>();
  const predecessors = new Map<string, string[]>();
  for (const [src, targets] of edges) {
    for (const dst of targets) {
      let list = predecessors.get(dst);
      if (!list) {
        list = [];
        predecessors.set(dst, list);
      }
      list.push(src);
    }
  }
  let visited = 0;
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]!;
    visited++;
    const node = nodes.get(id)!;
    const tIdx = threadIndex.get(node.thread)!;
    const counters = new Uint32Array(threadCount);
    const preds = predecessors.get(id);
    if (preds) {
      for (const pred of preds) {
        const predClock = clocks.get(pred);
        if (!predClock) continue;
        const pc = predClock.counters;
        for (let i = 0; i < threadCount; i++) {
          if (pc[i]! > counters[i]!) counters[i] = pc[i]!;
        }
      }
    }
    ticks[tIdx] = ticks[tIdx]! + 1;
    if (ticks[tIdx]! > counters[tIdx]!) counters[tIdx] = ticks[tIdx]!;
    clocks.set(id, { thread: tIdx, counters });
    const outs = edges.get(id);
    if (outs) {
      for (const next of outs) {
        const deg = incoming.get(next)! - 1;
        incoming.set(next, deg);
        if (deg === 0) queue.push(next);
      }
    }
  }
  return visited === nodes.size ? clocks : null;
}

function addEdge(edges: Map<string, Set<string>>, from: string, to: string): void {
  if (from === to) return;
  let set = edges.get(from);
  if (!set) {
    set = new Set<string>();
    edges.set(from, set);
  }
  set.add(to);
}

function overlapsActiveSyncObject(
  start: bigint,
  end: bigint,
  accessClock: EventClock,
  ranges: readonly SyncObjectRange[],
  clocks: ReadonlyMap<string, EventClock>,
): boolean {
  for (const range of ranges) {
    if (start >= range.end || range.start >= end) continue;
    const createClock = clocks.get(range.createNodeId);
    if (createClock && clockPrecedes(accessClock, createClock)) continue;
    const destroyClock = range.destroyNodeId ? clocks.get(range.destroyNodeId) : undefined;
    if (destroyClock && clockPrecedes(destroyClock, accessClock)) continue;
    return true;
  }
  return false;
}

interface HeapIndex {
  readonly byPage: ReadonlyMap<bigint, readonly HeapSpan[]>;
  readonly large: readonly HeapSpan[];
}

function buildHeapIndex(
  trace: ValidatedTrace,
  clocks: ReadonlyMap<string, EventClock>,
): HeapIndex {
  const byAllocId = new Map<string, HeapSpan>();
  const byBaseAddress = new Map<bigint, HeapSpan[]>();
  const attemptInfo = new Map<string, { readonly allocId: string | null; readonly address: bigint; readonly clock: EventClock }>();
  const byPage = new Map<bigint, HeapSpan[]>();
  const large: HeapSpan[] = [];

  // Pass 1: index all allocations and free attempts regardless of cross-thread timestamp ties
  for (const event of trace.orderedEvents) {
    const clock = clocks.get(event.id);
    if (!clock) continue;
    if (event.kind === "heapallocate" && event.heap && "size" in event.heap) {
      const base = BigInt(event.heap.address);
      const size = BigInt(event.heap.size);
      if (base === 0n || size === 0n) continue;
      const end = base + size;
      const span: HeapSpan = {
        id: event.heap.allocationId,
        base,
        end,
        allocTs: asProcessTimestampNs(event.timestampNs),
        allocClock: clock,
        freeTs: null,
        freeClock: null,
      };
      byAllocId.set(span.id, span);
      let baseList = byBaseAddress.get(base);
      if (!baseList) {
        baseList = [];
        byBaseAddress.set(base, baseList);
      }
      baseList.push(span);
      const firstPage = base >> 12n;
      const lastPage = (end - 1n) >> 12n;
      if (lastPage - firstPage <= 256n) {
        for (let p = firstPage; p <= lastPage; p++) {
          let list = byPage.get(p);
          if (!list) {
            list = [];
            byPage.set(p, list);
          }
          list.push(span);
        }
      } else {
        large.push(span);
      }
    } else if (event.kind === "heapfreeattempt" && event.heap && "allocator" in event.heap) {
      attemptInfo.set(event.id, {
        allocId: event.heap.allocationId ?? null,
        address: BigInt(event.heap.address),
        clock,
      });
    }
  }

  // Pass 2: attach completed releases (both provenance-tracked and opaque address-matched)
  for (const event of trace.orderedEvents) {
    if (event.kind !== "heapfreecomplete" || !event.heap || !("attemptId" in event.heap)) continue;
    if (event.heap.released === false) continue;
    const clock = clocks.get(event.id);
    if (!clock) continue;
    const attempt = attemptInfo.get(event.heap.attemptId);
    if (!attempt) continue;
    let span: HeapSpan | undefined;
    if (attempt.allocId) {
      span = byAllocId.get(attempt.allocId);
    } else if (attempt.address !== 0n) {
      const candidates = (byBaseAddress.get(attempt.address) ?? []).filter(
        (candidate) =>
          candidate.freeClock === null &&
          !clockPrecedes(attempt.clock, candidate.allocClock),
      );
      if (candidates.length === 1) span = candidates[0];
    }
    if (span && span.freeClock === null) {
      span.freeClock = clock;
      span.freeTs = asProcessTimestampNs(event.timestampNs);
    }
  }
  return { byPage, large };
}

function spanIsLater(candidate: HeapSpan, current: HeapSpan): boolean {
  if (clockPrecedes(current.allocClock, candidate.allocClock)) return true;
  if (clockPrecedes(candidate.allocClock, current.allocClock)) return false;
  return candidate.allocTs > current.allocTs;
}

function resolveStorage(
  start: bigint,
  end: bigint,
  accessClock: EventClock,
  heapIndex: HeapIndex,
): string {
  const firstPage = start >> 12n;
  const lastPage = (end - 1n) >> 12n;
  const best: {
    provenLive: HeapSpan | null;
    concurrentLive: HeapSpan | null;
    freed: HeapSpan | null;
  } = { provenLive: null, concurrentLive: null, freed: null };
  const inspect = (spans: readonly HeapSpan[]): void => {
    for (const span of spans) {
      if (span.base >= end || start >= span.end) continue;
      // An access that strictly happens-before malloc cannot belong to this allocation
      if (clockPrecedes(accessClock, span.allocClock)) continue;
      const freedBefore = span.freeClock !== null && clockPrecedes(span.freeClock, accessClock);
      if (!freedBefore) {
        if (clockPrecedes(span.allocClock, accessClock)) {
          if (!best.provenLive || spanIsLater(span, best.provenLive)) best.provenLive = span;
        } else if (!best.concurrentLive || spanIsLater(span, best.concurrentLive)) {
          best.concurrentLive = span;
        }
      } else if (!best.freed || spanIsLater(span, best.freed)) {
        best.freed = span;
      }
    }
  };
  for (let p = firstPage; p <= lastPage; p++) {
    const spans = heapIndex.byPage.get(p);
    if (spans) inspect(spans);
  }
  if (heapIndex.large.length > 0) inspect(heapIndex.large);
  if (best.provenLive) return `heap:${best.provenLive.id}`;
  if (best.concurrentLive) return `heap:${best.concurrentLive.id}`;
  if (best.freed) return `heap:${best.freed.id}`;
  return "mem";
}

function classifyMemorySync(event: TraceEvent): { write?: AtomicWrite; acquire?: AtomicAcquire } {
  if (!event.memory) return {};
  const address = event.memory.address;
  const width = event.memory.widthBytes;
  const out: { write?: AtomicWrite; acquire?: AtomicAcquire } = {};
  if (event.kind === "valuewrite" && event.value !== null) {
    const isAtomic = event.memory.atomicity === "atomic";
    const isRelease = isAtomic && !!event.memory.order && RELEASE_ORDERS.has(event.memory.order);
    out.write = { id: event.id, thread: event.threadId, address, width, value: event.value, isAtomic, isRelease };
  } else if (event.kind === "valueread" && event.memory.atomicity === "atomic" && event.value !== null &&
      event.memory.order && ACQUIRE_ORDERS.has(event.memory.order)) {
    out.acquire = { id: event.id, thread: event.threadId, address, width, value: event.value };
  } else if (event.kind === "atomicrmw" && event.rmw) {
    out.write = {
      id: event.id,
      thread: event.threadId,
      address,
      width,
      value: event.rmw.result,
      isAtomic: true,
      isRelease: RELEASE_ORDERS.has(event.rmw.order),
    };
    if (ACQUIRE_ORDERS.has(event.rmw.order) && event.value !== null) {
      out.acquire = { id: event.id, thread: event.threadId, address, width, value: event.value };
    }
  } else if (event.kind === "atomiccompareexchange" && event.atomic) {
    if (event.atomic.success) {
      out.write = {
        id: event.id,
        thread: event.threadId,
        address,
        width,
        value: event.atomic.desired,
        isAtomic: true,
        isRelease: RELEASE_ORDERS.has(event.atomic.successOrder),
      };
    }
    const loadOrder = event.atomic.success ? event.atomic.successOrder : event.atomic.failureOrder;
    if (ACQUIRE_ORDERS.has(loadOrder) && event.value !== null) {
      out.acquire = { id: event.id, thread: event.threadId, address, width, value: event.value };
    }
  }
  return out;
}

export function analyzeRuntimeDataRaces(
  trace: ValidatedTrace,
  evidence: NativeRecordingBundle | undefined,
): RuntimeRaceResult | null {
  const channels = evidence?.rawChannels;
  const inventory = evidence?.compilerInventory;
  const hasWrapThreads = trace.bundle.siteMap.some((site) => site.id === "wl-wrap-thread-create");
  const scopeDropsOnly = onlyScopeStackDrops(trace, evidence);
  const eventsPrefixTruncated = !!channels?.events.truncated && !channels.native.truncated &&
    (trace.bundle.coverage.memory?.droppedEvents ?? 0) === 0;
  if (!evidence || !channels || !evidence.compilerObserver || evidence.observationProfile !== "observe" ||
      !hasWrapThreads || evidence.processBoundaryMarker?.observed ||
      evidence.captureOptions?.focus ||
      channels.native.truncated ||
      trace.bundle.supervisor.termination === "timeout" ||
      trace.orderedEvents.some((event) => event.moduleLoad !== undefined) ||
      (!eventsPrefixTruncated && !scopeDropsOnly &&
        (trace.hasRepresentedEvidenceLoss || trace.bundle.supervisor.completeness !== "complete"))) {
    return null;
  }

  // Stay strictly conservative whenever unmodeled synchronization primitives were skipped by the compiler
  if (inventory?.skipped.some((site) =>
      site.operation === "atomic-fence" ||
      site.operation === "rust-condvar-wait" ||
      site.reason === "unsupported-order" ||
      (site.reason !== "not-selected" &&
        (site.operation === "atomic-rmw" || site.operation === "compare-exchange")))) {
    return null;
  }

  // Even when the events channel truncated at the byte cap, never ignore recorded native/memory drops
  if (eventsPrefixTruncated && trace.orderedEvents.some((event) =>
      event.kind === "status" && event.status !== null && /dropped records:\s*[1-9]/.test(event.status))) {
    return null;
  }

  const sites = new Set(trace.bundle.siteMap.map(({ id }) => id));
  const journal = decodeNativeChannel(channels.native, sites, false);
  if (journal.status !== "valid") return null;
  const journalRecords: readonly NativeObservation[] = journal.records;
  const observationOrders = journalReplayOrders(trace, channels, journalRecords);
  if (!observationOrders) return null;

  const threadByNative = new Map<string, string>(trace.bundle.threads.map((t) => [t.nativeId, t.id]));
  const threadNodes = new Map<string, GraphNode[]>();
  const nodes = new Map<string, GraphNode>();

  const registerNode = (node: GraphNode): void => {
    nodes.set(node.id, node);
    let list = threadNodes.get(node.thread);
    if (!list) {
      list = [];
      threadNodes.set(node.thread, list);
    }
    list.push(node);
  };

  for (const event of trace.orderedEvents) {
    if (event.kind === "provenance") continue;
    const order = observationOrders.get(event.id);
    if (order === undefined) return null;
    registerNode({ id: event.id, thread: event.threadId, localOrder: asThreadLocalOrder(order) });
  }

  const pid = trace.bundle.process.nativeId;
  const journalNodeIds = new Map<number, string>();
  const syncObjectRanges: SyncObjectRange[] = [];
  const lockRangeByKey = new Map<string, SyncObjectRange>();
  for (const [idx, record] of journalRecords.entries()) {
    if (record.pid !== pid) continue;
    if (!record.observationOrder) return null;
    const thread = threadByNative.get(record.tid) ?? `native:${record.tid}`;
    const id = `j:${idx}`;
    journalNodeIds.set(idx, id);
    registerNode({ id, thread, localOrder: asThreadLocalOrder(BigInt(record.observationOrder)) });
    if (record.kind === "lock-created") {
      const start = BigInt(record.address);
      const size = BigInt(record.size);
      if (start > 0n && size > 0n) {
        const range: SyncObjectRange = { start, end: start + size, createNodeId: id, destroyNodeId: null };
        syncObjectRanges.push(range);
        lockRangeByKey.set(`${record.pid}:${record.lockId}`, range);
      }
    } else if (record.kind === "lock-destroyed" || record.kind === "lock-observation-end") {
      const range = lockRangeByKey.get(`${record.pid}:${record.lockId}`);
      if (range && range.destroyNodeId === null && record.status === "0") range.destroyNodeId = id;
    }
  }

  const barrierRangeByLifetime = new Map<string, SyncObjectRange>();
  for (const event of trace.orderedEvents) {
    if (event.kind === "barrierinit" && event.barrier) {
      const start = BigInt(event.barrier.address);
      if (start > 0n) {
        const range: SyncObjectRange = { start, end: start + 32n, createNodeId: event.id, destroyNodeId: null };
        syncObjectRanges.push(range);
        const key = event.barrier.lifetime ?? event.barrier.address;
        barrierRangeByLifetime.set(key, range);
      }
    } else if (event.kind === "barrierdestroy" && event.barrier && event.barrier.status === "0") {
      const key = event.barrier.lifetime ?? event.barrier.address;
      const range = barrierRangeByLifetime.get(key);
      if (range && range.destroyNodeId === null) range.destroyNodeId = event.id;
    }
  }

  if (threadNodes.size < 2 || threadNodes.size > MAX_THREADS) return null;

  const threadIndex = new Map<string, number>();
  for (const thread of [...threadNodes.keys()].sort()) {
    threadIndex.set(thread, threadIndex.size);
  }

  const edges = new Map<string, Set<string>>();
  const threadLastNode = new Map<string, string>();
  for (const [thread, list] of threadNodes) {
    // ThreadLocalOrder is ONLY valid within a single thread's node list
    list.sort((a, b) => (a.localOrder < b.localOrder ? -1 : a.localOrder > b.localOrder ? 1 : a.id < b.id ? -1 : 1));
    for (let i = 1; i < list.length; i++) {
      if (list[i]!.localOrder === list[i - 1]!.localOrder) return null;
      addEdge(edges, list[i - 1]!.id, list[i]!.id);
    }
    if (list.length > 0) threadLastNode.set(thread, list[list.length - 1]!.id);
  }

  // 1. Thread create / join edges from the native journal
  const createStartByToken = new Map<string, string>();
  const childStartByToken = new Map<string, { nodeId: string; thread: string }>();
  const childEndByToken = new Map<string, string>();
  const joinEnds: { token: string; nodeId: string }[] = [];

  for (const [idx, record] of journalRecords.entries()) {
    if (record.pid !== pid) continue;
    const nodeId = journalNodeIds.get(idx);
    if (!nodeId || !("threadToken" in record) || record.threadToken === "0") continue;
    if (record.kind === "thread-create-start") {
      if (createStartByToken.has(record.threadToken)) return null;
      createStartByToken.set(record.threadToken, nodeId);
    } else if (record.kind === "thread-start") {
      if (childStartByToken.has(record.threadToken)) return null;
      const thread = threadByNative.get(record.tid) ?? `native:${record.tid}`;
      childStartByToken.set(record.threadToken, { nodeId, thread });
    } else if (record.kind === "thread-function-return") {
      if (childEndByToken.has(record.threadToken)) return null;
      childEndByToken.set(record.threadToken, nodeId);
    } else if (record.kind === "join-end" && record.status === "0") {
      joinEnds.push({ token: record.threadToken, nodeId });
    }
  }

  for (const [token, child] of childStartByToken) {
    const createNode = createStartByToken.get(token);
    if (!createNode) return null;
    addEdge(edges, createNode, child.nodeId);
  }
  for (const { token, nodeId } of joinEnds) {
    const child = childStartByToken.get(token);
    const childEnd = (child ? threadLastNode.get(child.thread) : undefined) ?? childEndByToken.get(token);
    if (!childEnd) return null;
    addEdge(edges, childEnd, nodeId);
  }

  // Also preserve explicit timeline join relations
  for (const relation of trace.bundle.relations) {
    if ((relation.kind === "join" || relation.kind === "barrier") &&
        nodes.has(relation.beforeId) && nodes.has(relation.afterId)) {
      addEdge(edges, relation.beforeId, relation.afterId);
    }
  }

  // 2. Mutex release -> acquire edges (explicit per-lock state machine: token-paired vs serialized non-token locks)
  const releaseByToken = new Map<string, string>();
  const failedReleaseTokens = new Set<string>();
  const tokenLocks = new Set<string>();
  const lockModes = new Map<string, string>();
  const lockRecordsById = new Map<string, {
    kind: "acq" | "rel-start" | "rel-end" | "rel-fail";
    nodeId: string;
    tid: string;
    unowned?: boolean;
    predecessorToken?: string | undefined;
    releaseToken?: string | undefined;
  }[]>();

  for (const [idx, record] of journalRecords.entries()) {
    if (record.pid !== pid || !("lockId" in record)) continue;
    const nodeId = journalNodeIds.get(idx);
    if (!nodeId || !record.observationOrder) continue;
    const lockKey = `${record.pid}:${record.lockId}`;
    const pushRecord = (entry: {
      kind: "acq" | "rel-start" | "rel-end" | "rel-fail";
      nodeId: string;
      tid: string;
      unowned?: boolean;
      predecessorToken?: string | undefined;
      releaseToken?: string | undefined;
    }): void => {
      let list = lockRecordsById.get(lockKey);
      if (!list) {
        list = [];
        lockRecordsById.set(lockKey, list);
      }
      list.push(entry);
    };
    if (record.kind === "lock-created") {
      lockModes.set(lockKey, record.mode);
      if (record.handoff === "normal-private-v1") tokenLocks.add(lockKey);
    } else if (record.kind === "lock-release-failed") {
      if (record.releaseToken) failedReleaseTokens.add(`${lockKey}:${record.releaseToken}`);
      pushRecord({ kind: "rel-fail", nodeId, tid: record.tid, releaseToken: record.releaseToken });
    } else if (record.kind === "lock-released") {
      pushRecord({ kind: "rel-end", nodeId, tid: record.tid, releaseToken: record.releaseToken });
    } else if (record.kind === "lock-release-start") {
      if (record.status !== "0") return null;
      if (record.releaseToken) {
        const tokenKey = `${lockKey}:${record.releaseToken}`;
        if (releaseByToken.has(tokenKey)) return null;
        releaseByToken.set(tokenKey, nodeId);
        tokenLocks.add(lockKey);
      }
      pushRecord({ kind: "rel-start", nodeId, tid: record.tid, unowned: record.unowned === "1", releaseToken: record.releaseToken });
    } else if (record.kind === "lock-acquired") {
      // Robust-mutex recovery (e.g. EOWNERDEAD) or nonzero lock-acquired status is unmodeled -> fail closed
      if (record.status !== "0") return null;
      if (record.predecessorToken !== undefined) tokenLocks.add(lockKey);
      pushRecord({ kind: "acq", nodeId, tid: record.tid, predecessorToken: record.predecessorToken });
    }
  }

  for (const [lockKey, items] of lockRecordsById) {
    if (tokenLocks.has(lockKey)) {
      for (const item of items) {
        if (item.kind === "rel-start") {
          if (item.unowned || !item.releaseToken) return null;
          continue;
        }
        if (item.kind !== "acq") continue;
        if (item.predecessorToken === undefined) return null;
        if (item.predecessorToken === "0") continue;
        const tokenKey = `${lockKey}:${item.predecessorToken}`;
        if (failedReleaseTokens.has(tokenKey)) return null;
        const relNode = releaseByToken.get(tokenKey);
        if (!relNode) return null;
        addEdge(edges, relNode, item.nodeId);
      }
      continue;
    }
    // Non-token locks (e.g. rust-std-mutex, pthread-recursive, pthread-errorcheck) are serialized into the journal ring buffer
    const isRecursive = lockModes.get(lockKey) === "pthread-recursive";
    let ownerTid: string | null = null;
    let depth = 0;
    let lastRelease: string | null = null;
    const pendingOwnedRelease = new Set<string>();
    for (const item of items) {
      if (item.kind === "acq") {
        if (depth === 0) {
          if (lastRelease) addEdge(edges, lastRelease, item.nodeId);
          ownerTid = item.tid;
          depth = 1;
        } else if (ownerTid === item.tid && isRecursive) {
          depth++;
        } else {
          return null;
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
          return null;
        }
      } else if (item.kind === "rel-end") {
        pendingOwnedRelease.delete(item.tid);
      } else if (item.kind === "rel-fail") {
        if (pendingOwnedRelease.delete(item.tid)) return null;
      }
    }
  }

  // 3. Pthread barrier arrive -> leave edges
  const barriers = nativeBarrierCandidates(trace, channels);
  if (barriers.status === "incomplete" && !barriers.historyValid) return null;
  if (barriers.historyValid) {
    for (const round of barriers.candidates) {
      for (const arrival of round.arrivals) {
        if (!nodes.has(arrival)) continue;
        for (const departure of round.departures) {
          if (nodes.has(departure)) addEdge(edges, arrival, departure);
        }
      }
    }
  }

  // Pass 1: compute base vector clocks
  const baseClocks = computeClocks(nodes, threadIndex, edges);
  if (!baseClocks) return null;

  // 4. Atomic release -> acquire synchronizes-with edges (fail closed on ambiguity, overflow, or cycles)
  interface LocationWriteIndex {
    readonly byValue: Map<string, AtomicWrite[]>;
    readonly byThread: Map<string, { write: AtomicWrite; clock: EventClock }[]>;
    readonly releasesByThread: Map<string, { write: AtomicWrite; clock: EventClock }[]>;
  }
  const writeIndexByLocation = new Map<string, LocationWriteIndex>();
  const atomicRanges = new Map<string, { start: bigint; end: bigint }>();
  const acquires: AtomicAcquire[] = [];
  for (const event of trace.orderedEvents) {
    const evClock = baseClocks.get(event.id);
    if (!evClock) continue;
    if (event.memory) {
      if (event.memory.atomicity === "unknown") return null;
      if (event.memory.atomicity === "atomic") {
        const key = `${event.memory.address}:${event.memory.widthBytes}`;
        if (!atomicRanges.has(key)) {
          const start = BigInt(event.memory.address);
          const end = start + BigInt(event.memory.widthBytes);
          for (const existing of atomicRanges.values()) {
            if (start < existing.end && existing.start < end) return null;
          }
          atomicRanges.set(key, { start, end });
        }
      }
    }
    const classified = classifyMemorySync(event);
    if (classified.write) {
      const w = classified.write;
      const locKey = `${w.address}:${w.width}`;
      let idx = writeIndexByLocation.get(locKey);
      if (!idx) {
        idx = { byValue: new Map(), byThread: new Map(), releasesByThread: new Map() };
        writeIndexByLocation.set(locKey, idx);
      }
      let valList = idx.byValue.get(w.value);
      if (!valList) {
        valList = [];
        idx.byValue.set(w.value, valList);
      }
      valList.push(w);
      let thrList = idx.byThread.get(w.thread);
      if (!thrList) {
        thrList = [];
        idx.byThread.set(w.thread, thrList);
      }
      thrList.push({ write: w, clock: evClock });
      if (w.isRelease) {
        let relList = idx.releasesByThread.get(w.thread);
        if (!relList) {
          relList = [];
          idx.releasesByThread.set(w.thread, relList);
        }
        relList.push({ write: w, clock: evClock });
      }
    }
    if (classified.acquire) acquires.push(classified.acquire);
  }
  if (eventsPrefixTruncated && acquires.length > 0) return null;

  // Sort per-thread write arrays by their thread tick so binary search finds the latest preceding write in O(log W)
  for (const idx of writeIndexByLocation.values()) {
    for (const list of idx.byThread.values()) {
      list.sort((a, b) => a.clock.counters[a.clock.thread]! - b.clock.counters[b.clock.thread]!);
    }
    for (const list of idx.releasesByThread.values()) {
      list.sort((a, b) => a.clock.counters[a.clock.thread]! - b.clock.counters[b.clock.thread]!);
    }
  }

  const latestWriteBefore = (
    list: readonly { write: AtomicWrite; clock: EventClock }[],
    target: EventClock,
    excludeId: string,
  ): { write: AtomicWrite; clock: EventClock } | null => {
    if (!list.length) return null;
    const thread = list[0]!.clock.thread;
    const limit = target.counters[thread]!;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]!.clock.counters[thread]! <= limit) lo = mid + 1;
      else hi = mid;
    }
    for (let pos = lo - 1; pos >= 0; pos--) {
      if (list[pos]!.write.id !== excludeId) return list[pos]!;
    }
    return null;
  };

  const atomicEdges: [string, string][] = [];
  let atomicChecks = 0;
  const maxAtomicChecks = 250_000;
  for (const acq of acquires) {
    const locKey = `${acq.address}:${acq.width}`;
    const idx = writeIndexByLocation.get(locKey);
    if (!idx) continue;
    const matchingByValue = idx.byValue.get(acq.value);
    if (!matchingByValue?.length) continue;
    const acqClock = baseClocks.get(acq.id);
    if (!acqClock) continue;

    // Precompute the latest write per thread that happens-before acq (at most one per writing thread)
    const latestBeforeAcq: { write: AtomicWrite; clock: EventClock }[] = [];
    for (const thrList of idx.byThread.values()) {
      const latest = latestWriteBefore(thrList, acqClock, acq.id);
      if (latest) latestBeforeAcq.push(latest);
    }

    // Filter matching-value writes to those not causally after acq and not overwritten before acq
    const viableMatches: AtomicWrite[] = [];
    for (const w of matchingByValue) {
      if (++atomicChecks > maxAtomicChecks) return null;
      if (w.id === acq.id) continue;
      const wClock = baseClocks.get(w.id);
      if (!wClock || clockPrecedes(acqClock, wClock)) continue;
      let overwritten = false;
      for (const latest of latestBeforeAcq) {
        if (++atomicChecks > maxAtomicChecks) return null;
        if (latest.write.id !== w.id && clockPrecedes(wClock, latest.clock)) {
          overwritten = true;
          break;
        }
      }
      if (!overwritten) viableMatches.push(w);
    }

    const crossThreadReleases = viableMatches.filter((w) => w.thread !== acq.thread && w.isRelease);
    const crossThreadNonReleases = viableMatches.filter((w) => w.thread !== acq.thread && !w.isRelease);
    const sameThreadMatches = viableMatches.filter((w) => w.thread === acq.thread);

    if (crossThreadReleases.length === 0) {
      // Unmodeled C11/C++20 release sequence: an atomic non-release write that does not strictly precede a cross-thread release
      const possibleReleaseSeq = crossThreadNonReleases.some((w) => {
        if (!w.isAtomic) return false;
        const wClock = baseClocks.get(w.id)!;
        for (const [relThread, relList] of idx.releasesByThread) {
          if (relThread === acq.thread || !relList.length) continue;
          // The earliest release on relThread is the easiest to NOT strictly follow w; check if any release is not strictly after w
          for (const rel of relList) {
            if (++atomicChecks > maxAtomicChecks) return true;
            if (rel.write.id !== w.id && !clockPrecedes(wClock, rel.clock)) return true;
          }
        }
        return false;
      });
      if (possibleReleaseSeq) return null;
      continue;
    }
    if (crossThreadReleases.length > 1 || sameThreadMatches.length > 0 || crossThreadNonReleases.length > 0) {
      return null;
    }
    if (atomicEdges.length >= MAX_ATOMIC_EDGES) return null;
    atomicEdges.push([crossThreadReleases[0]!.id, acq.id]);
  }

  let clocks = baseClocks;
  if (atomicEdges.length > 0) {
    const withAtomics = new Map<string, Set<string>>();
    for (const [src, dsts] of edges) withAtomics.set(src, new Set(dsts));
    for (const [src, dst] of atomicEdges) addEdge(withAtomics, src, dst);
    const updated = computeClocks(nodes, threadIndex, withAtomics);
    if (!updated) return null;
    clocks = updated;
  }

  // When the events channel truncated at the replay byte limit, restrict findings to the
  // process-wide CLOCK_MONOTONIC prefix before the earliest incomplete thread's last observed event
  let prefixCutoffNs: ProcessTimestampNs | null = null;
  if (eventsPrefixTruncated) {
    const endedThreads = new Set(
      trace.orderedEvents.filter((event) => event.kind === "threadend").map((event) => event.threadId),
    );
    // If any journal-only thread never even recorded a timeline event, truncated thread evidence is missing
    for (const thread of threadNodes.keys()) {
      if (thread.startsWith("native:")) return null;
    }
    for (const thread of trace.bundle.threads) {
      if (endedThreads.has(thread.id)) continue;
      let maxTs: ProcessTimestampNs | null = null;
      for (const event of trace.orderedEvents) {
        if (event.threadId !== thread.id) continue;
        const ts = asProcessTimestampNs(event.timestampNs);
        if (maxTs === null || ts > maxTs) maxTs = ts;
      }
      if (maxTs === null) return null;
      if (prefixCutoffNs === null || maxTs < prefixCutoffNs) prefixCutoffNs = maxTs;
    }
  }

  // 5. Collect observed memory accesses tagged with heap allocation lifetime IDs
  const heapByPage = buildHeapIndex(trace, clocks);
  // Index direct heapaccess provenance emitted immediately before a tracked memory access on the same thread
  const directHeapAllocByAccess = new Map<string, { readonly address: string; readonly widthBytes: number; readonly allocationId: string }>();
  for (const event of trace.orderedEvents) {
    if (event.kind === "heapaccess" && event.heap && "widthBytes" in event.heap && event.heap.allocationId) {
      const nextSeq = (BigInt(event.sequence) + 1n).toString();
      directHeapAllocByAccess.set(`${event.threadId}:${nextSeq}`, {
        address: event.heap.address,
        widthBytes: event.heap.widthBytes,
        allocationId: event.heap.allocationId,
      });
    }
  }
  const accesses: NativeAccess[] = [];
  for (const event of trace.orderedEvents) {
    if (!event.memory || !event.siteId) continue;
    if (event.kind !== "valueread" && event.kind !== "valuewrite" &&
        event.kind !== "atomicrmw" && event.kind !== "atomiccompareexchange") continue;
    const accessClock = clocks.get(event.id);
    if (!accessClock) continue;
    if (prefixCutoffNs !== null && asProcessTimestampNs(event.timestampNs) > prefixCutoffNs) continue;
    const start = BigInt(event.memory.address);
    const width = event.memory.widthBytes;
    if (start === 0n || width <= 0) continue;
    const end = start + BigInt(width);
    if (overlapsActiveSyncObject(start, end, accessClock, syncObjectRanges, clocks)) continue;
    const directHeap = directHeapAllocByAccess.get(`${event.threadId}:${event.sequence}`);
    const storage = directHeap && directHeap.address === event.memory.address && directHeap.widthBytes === width
      ? `heap:${directHeap.allocationId}`
      : resolveStorage(start, end, accessClock, heapByPage);
    const mode: NativeAccess["mode"] = event.kind === "valueread" ? "read"
      : event.kind === "valuewrite" ? "write"
      : event.kind === "atomiccompareexchange" && event.atomic && !event.atomic.success ? "read"
      : "read-write";
    const atomicity: NativeAccess["atomicity"] = event.memory.atomicity === "atomic" ? "atomic" : "non-atomic";
    accesses.push({
      kind: "access",
      id: event.id,
      thread: event.threadId,
      sequence: event.sequence,
      address: event.memory.address,
      width,
      storage,
      mode,
      atomicity,
      order: event.memory.order ?? null,
      readFrom: null,
      site: event.siteId,
    });
  }

  if (accesses.length < 2) {
    return { findings: [], evaluatedPairs: 0, reason: "Unified runtime vector-clock analysis found no conflicting pairs." };
  }

  // 6. Pairwise conflict scan using the reference interval scanner
  const findings: NativeRaceFinding[] = [];
  const seenSitePairs = new Set<string>();
  let evaluatedPairs = 0;
  forEachRacePair(accesses, (left, right) => {
    const first = left.id < right.id ? left : right;
    const second = left.id < right.id ? right : left;
    const range = racePairOverlap(first, second);
    if (!range) return true;
    const firstClock = clocks.get(first.id)!;
    const secondClock = clocks.get(second.id)!;
    evaluatedPairs++;
    if (clockPrecedes(firstClock, secondClock) || clockPrecedes(secondClock, firstClock)) return true;
    const pairKey = first.site <= second.site ? `${first.site}|${second.site}` : `${second.site}|${first.site}`;
    if (seenSitePairs.has(pairKey)) return true;
    seenSitePairs.add(pairKey);
    if (findings.length >= MAX_FINDINGS) return false;
    findings.push({
      engine: "witnesslane-native-reference",
      runId: trace.bundle.runId,
      processInstance: trace.bundle.process.id,
      firstEventId: first.id,
      secondEventId: second.id,
      storage: first.storage!,
      overlapStart: range.start.toString(),
      overlapEnd: range.end.toString(),
      firstSite: first.site,
      secondSite: second.site,
    });
    return true;
  });

  findings.sort((a, b) => (a.firstEventId < b.firstEventId ? -1 : a.firstEventId > b.firstEventId ? 1 :
    a.secondEventId < b.secondEventId ? -1 : a.secondEventId > b.secondEventId ? 1 : 0));

  return {
    findings,
    evaluatedPairs,
    reason: findings.length
      ? "Unified runtime vector-clock race analysis proved an unordered conflicting access pair."
      : "Unified runtime vector-clock race analysis evaluated observed accesses without finding an unordered conflict.",
  };
}
