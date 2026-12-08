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

interface GraphNode {
  readonly id: string;
  readonly thread: string;
  readonly order: bigint;
}

interface HeapSpan {
  readonly id: string;
  readonly base: bigint;
  readonly end: bigint;
  readonly allocOrder: bigint;
  freeOrder: bigint | null;
}

interface AddressRange {
  readonly start: bigint;
  readonly end: bigint;
}

interface AtomicRelease {
  readonly id: string;
  readonly thread: string;
  readonly order: bigint;
  readonly address: string;
  readonly width: number;
  readonly value: string;
}

interface AtomicAcquire {
  readonly id: string;
  readonly thread: string;
  readonly order: bigint;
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

function overlapsAny(start: bigint, end: bigint, ranges: readonly AddressRange[]): boolean {
  for (const range of ranges) {
    if (start < range.end && range.start < end) return true;
  }
  return false;
}

interface HeapIndex {
  readonly byPage: ReadonlyMap<bigint, readonly HeapSpan[]>;
  readonly large: readonly HeapSpan[];
}

function buildHeapIndex(
  trace: ValidatedTrace,
  observationOrders: ReadonlyMap<string, bigint>,
): HeapIndex {
  const byAllocId = new Map<string, HeapSpan>();
  const attemptToAlloc = new Map<string, string>();
  const byPage = new Map<bigint, HeapSpan[]>();
  const large: HeapSpan[] = [];

  for (const event of trace.orderedEvents) {
    const order = observationOrders.get(event.id);
    if (order === undefined) continue;
    if (event.kind === "heapallocate" && event.heap && "size" in event.heap) {
      const base = BigInt(event.heap.address);
      const size = BigInt(event.heap.size);
      if (base === 0n || size === 0n) continue;
      const end = base + size;
      const span: HeapSpan = { id: event.heap.allocationId, base, end, allocOrder: order, freeOrder: null };
      byAllocId.set(span.id, span);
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
      if (event.heap.allocationId) attemptToAlloc.set(event.id, event.heap.allocationId);
    } else if (event.kind === "heapfreecomplete" && event.heap && "attemptId" in event.heap) {
      if (event.heap.released === false) continue;
      const allocId = attemptToAlloc.get(event.heap.attemptId);
      const span = allocId ? byAllocId.get(allocId) : undefined;
      if (span && span.freeOrder === null) span.freeOrder = order;
    }
  }
  return { byPage, large };
}

function resolveStorage(
  start: bigint,
  end: bigint,
  order: bigint,
  heapIndex: HeapIndex,
): string {
  const firstPage = start >> 12n;
  const lastPage = (end - 1n) >> 12n;
  const best: { live: HeapSpan | null; freed: HeapSpan | null } = { live: null, freed: null };
  const inspect = (spans: readonly HeapSpan[]): void => {
    for (const span of spans) {
      if (span.base >= end || start >= span.end || span.allocOrder > order) continue;
      if (span.freeOrder === null || order <= span.freeOrder) {
        if (!best.live || span.allocOrder > best.live.allocOrder) best.live = span;
      } else if (!best.freed || span.allocOrder > best.freed.allocOrder) {
        best.freed = span;
      }
    }
  };
  for (let p = firstPage; p <= lastPage; p++) {
    const spans = heapIndex.byPage.get(p);
    if (spans) inspect(spans);
  }
  if (heapIndex.large.length > 0) inspect(heapIndex.large);
  if (best.live) return `heap:${best.live.id}`;
  if (best.freed) return `heap:${best.freed.id}`;
  return "mem";
}

function classifyAtomic(event: TraceEvent, order: bigint): { release?: AtomicRelease; acquire?: AtomicAcquire } {
  if (!event.memory) return {};
  const address = event.memory.address;
  const width = event.memory.widthBytes;
  const out: { release?: AtomicRelease; acquire?: AtomicAcquire } = {};
  if (event.kind === "valuewrite" && event.memory.atomicity === "atomic" && event.value !== null &&
      event.memory.order && RELEASE_ORDERS.has(event.memory.order)) {
    out.release = { id: event.id, thread: event.threadId, order, address, width, value: event.value };
  } else if (event.kind === "valueread" && event.memory.atomicity === "atomic" && event.value !== null &&
      event.memory.order && ACQUIRE_ORDERS.has(event.memory.order)) {
    out.acquire = { id: event.id, thread: event.threadId, order, address, width, value: event.value };
  } else if (event.kind === "atomicrmw" && event.rmw) {
    if (RELEASE_ORDERS.has(event.rmw.order)) {
      out.release = { id: event.id, thread: event.threadId, order, address, width, value: event.rmw.result };
    }
    if (ACQUIRE_ORDERS.has(event.rmw.order) && event.value !== null) {
      out.acquire = { id: event.id, thread: event.threadId, order, address, width, value: event.value };
    }
  } else if (event.kind === "atomiccompareexchange" && event.atomic) {
    if (event.atomic.success && RELEASE_ORDERS.has(event.atomic.successOrder)) {
      out.release = { id: event.id, thread: event.threadId, order, address, width, value: event.atomic.desired };
    }
    const loadOrder = event.atomic.success ? event.atomic.successOrder : event.atomic.failureOrder;
    if (ACQUIRE_ORDERS.has(loadOrder) && event.value !== null) {
      out.acquire = { id: event.id, thread: event.threadId, order, address, width, value: event.value };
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
      (site.reason !== "not-selected" &&
        (site.operation === "atomic-rmw" || site.operation === "compare-exchange")))) {
    return null;
  }

  const sites = new Set(trace.bundle.siteMap.map(({ id }) => id));
  const journal = decodeNativeChannel(channels.native, sites, false);
  const journalRecords: readonly NativeObservation[] = journal.status === "valid" ? journal.records : [];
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
    registerNode({ id: event.id, thread: event.threadId, order });
  }

  const pid = trace.bundle.process.nativeId;
  const journalNodeIds = new Map<number, string>();
  const syncObjectRanges: AddressRange[] = [];
  for (const [idx, record] of journalRecords.entries()) {
    if (record.pid !== pid || !record.observationOrder) continue;
    if (record.kind === "lock-created") {
      const start = BigInt(record.address);
      const size = BigInt(record.size);
      if (start > 0n && size > 0n) syncObjectRanges.push({ start, end: start + size });
    }
    const thread = threadByNative.get(record.tid) ?? `native:${record.tid}`;
    const id = `j:${idx}`;
    journalNodeIds.set(idx, id);
    registerNode({ id, thread, order: BigInt(record.observationOrder) });
  }

  for (const event of trace.orderedEvents) {
    if (event.kind === "barrierinit" && event.barrier) {
      const start = BigInt(event.barrier.address);
      if (start > 0n) syncObjectRanges.push({ start, end: start + 32n });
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
    list.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1));
    for (let i = 1; i < list.length; i++) {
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
      createStartByToken.set(record.threadToken, nodeId);
    } else if (record.kind === "thread-start") {
      const thread = threadByNative.get(record.tid) ?? `native:${record.tid}`;
      childStartByToken.set(record.threadToken, { nodeId, thread });
    } else if (record.kind === "thread-function-return") {
      childEndByToken.set(record.threadToken, nodeId);
    } else if (record.kind === "join-end" && record.status === "0") {
      joinEnds.push({ token: record.threadToken, nodeId });
    }
  }

  for (const [token, createNode] of createStartByToken) {
    const child = childStartByToken.get(token);
    if (child) addEdge(edges, createNode, child.nodeId);
  }
  for (const { token, nodeId } of joinEnds) {
    const child = childStartByToken.get(token);
    const childEnd = (child ? threadLastNode.get(child.thread) : undefined) ?? childEndByToken.get(token);
    if (childEnd) addEdge(edges, childEnd, nodeId);
  }

  // Also preserve explicit timeline join relations
  for (const relation of trace.bundle.relations) {
    if ((relation.kind === "join" || relation.kind === "barrier") &&
        nodes.has(relation.beforeId) && nodes.has(relation.afterId)) {
      addEdge(edges, relation.beforeId, relation.afterId);
    }
  }

  // 2. Mutex release -> acquire edges (both token-paired pthread and observationOrder-paired Rust/pthread mutexes)
  const releaseByToken = new Map<string, string>();
  const lockEventsByAddr = new Map<string, { kind: "acq" | "rel"; nodeId: string; order: bigint }[]>();

  for (const [idx, record] of journalRecords.entries()) {
    if (record.pid !== pid || !("lockId" in record)) continue;
    const nodeId = journalNodeIds.get(idx);
    if (!nodeId || !record.observationOrder) continue;
    const order = BigInt(record.observationOrder);
    if (record.kind === "lock-release-start") {
      if (record.releaseToken) {
        releaseByToken.set(`${record.pid}:${record.lockId}:${record.releaseToken}`, nodeId);
      }
      const key = `${record.pid}:${record.address}`;
      let list = lockEventsByAddr.get(key);
      if (!list) {
        list = [];
        lockEventsByAddr.set(key, list);
      }
      list.push({ kind: "rel", nodeId, order });
    } else if (record.kind === "lock-acquired") {
      if (record.predecessorToken) {
        const relNode = releaseByToken.get(`${record.pid}:${record.lockId}:${record.predecessorToken}`);
        if (relNode) addEdge(edges, relNode, nodeId);
      }
      const key = `${record.pid}:${record.address}`;
      let list = lockEventsByAddr.get(key);
      if (!list) {
        list = [];
        lockEventsByAddr.set(key, list);
      }
      list.push({ kind: "acq", nodeId, order });
    }
  }

  for (const events of lockEventsByAddr.values()) {
    events.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
    let lastRelease: string | null = null;
    for (const item of events) {
      if (item.kind === "acq" && lastRelease) {
        addEdge(edges, lastRelease, item.nodeId);
      } else if (item.kind === "rel") {
        lastRelease = item.nodeId;
      }
    }
  }

  // 3. Pthread barrier arrive -> leave edges
  const barriers = nativeBarrierCandidates(trace, channels);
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

  // 4. Atomic release -> acquire synchronizes-with edges
  const releasesByKey = new Map<string, AtomicRelease[]>();
  const acquires: AtomicAcquire[] = [];
  for (const event of trace.orderedEvents) {
    const order = observationOrders.get(event.id);
    if (order === undefined) continue;
    const classified = classifyAtomic(event, order);
    if (classified.release) {
      const r = classified.release;
      const key = `${r.address}:${r.width}:${r.value}`;
      let list = releasesByKey.get(key);
      if (!list) {
        list = [];
        releasesByKey.set(key, list);
      }
      list.push(r);
    }
    if (classified.acquire) acquires.push(classified.acquire);
  }
  for (const list of releasesByKey.values()) {
    list.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  }

  const atomicEdges: [string, string][] = [];
  for (const acq of acquires) {
    if (atomicEdges.length >= MAX_ATOMIC_EDGES) break;
    const key = `${acq.address}:${acq.width}:${acq.value}`;
    const candidates = releasesByKey.get(key);
    if (!candidates?.length) continue;
    const acqClock = baseClocks.get(acq.id);
    if (!acqClock) continue;
    let bestBefore: AtomicRelease | null = null;
    let bestAfter: AtomicRelease | null = null;
    for (const rel of candidates) {
      if (rel.thread === acq.thread) continue;
      const relClock = baseClocks.get(rel.id);
      if (!relClock || clockPrecedes(acqClock, relClock)) continue;
      if (rel.order < acq.order) {
        bestBefore = rel;
      } else if (!bestAfter) {
        bestAfter = rel;
      }
    }
    const chosen = bestBefore ?? bestAfter;
    if (chosen) atomicEdges.push([chosen.id, acq.id]);
  }

  let clocks = baseClocks;
  if (atomicEdges.length > 0) {
    const withAtomics = new Map<string, Set<string>>();
    for (const [src, dsts] of edges) withAtomics.set(src, new Set(dsts));
    for (const [src, dst] of atomicEdges) addEdge(withAtomics, src, dst);
    const updated = computeClocks(nodes, threadIndex, withAtomics);
    if (updated) {
      clocks = updated;
    } else {
      // Fall back to adding only strictly observationOrder-respecting atomic edges
      const safeAtomics = new Map<string, Set<string>>();
      for (const [src, dsts] of edges) safeAtomics.set(src, new Set(dsts));
      for (const [src, dst] of atomicEdges) {
        if (nodes.get(src)!.order < nodes.get(dst)!.order) addEdge(safeAtomics, src, dst);
      }
      clocks = computeClocks(nodes, threadIndex, safeAtomics) ?? baseClocks;
    }
  }

  // When the events channel truncated at the replay byte limit, restrict findings to the
  // mathematically complete prefix before the earliest incomplete thread's last observed event
  let prefixCutoff: bigint | null = null;
  if (eventsPrefixTruncated) {
    const endedThreads = new Set(
      trace.orderedEvents.filter((event) => event.kind === "threadend").map((event) => event.threadId),
    );
    for (const thread of trace.bundle.threads) {
      if (endedThreads.has(thread.id)) continue;
      let maxOrder = -1n;
      for (const event of trace.orderedEvents) {
        if (event.threadId !== thread.id) continue;
        const order = observationOrders.get(event.id);
        if (order !== undefined && order > maxOrder) maxOrder = order;
      }
      if (maxOrder < 0n) return null;
      if (prefixCutoff === null || maxOrder < prefixCutoff) prefixCutoff = maxOrder;
    }
  }

  // 5. Collect observed memory accesses tagged with heap allocation lifetime IDs
  const heapByPage = buildHeapIndex(trace, observationOrders);
  const accesses: NativeAccess[] = [];
  for (const event of trace.orderedEvents) {
    if (!event.memory || !event.siteId) continue;
    if (event.kind !== "valueread" && event.kind !== "valuewrite" &&
        event.kind !== "atomicrmw" && event.kind !== "atomiccompareexchange") continue;
    const order = observationOrders.get(event.id);
    if (order === undefined || !clocks.has(event.id)) continue;
    if (prefixCutoff !== null && order > prefixCutoff) continue;
    const start = BigInt(event.memory.address);
    const width = event.memory.widthBytes;
    if (start === 0n || width <= 0) continue;
    const end = start + BigInt(width);
    if (overlapsAny(start, end, syncObjectRanges)) continue;
    const storage = resolveStorage(start, end, order, heapByPage);
    const mode: NativeAccess["mode"] = event.kind === "valueread" ? "read"
      : event.kind === "valuewrite" ? "write" : "read-write";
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
