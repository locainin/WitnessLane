// Projects qualified heap observations into the fixed system checks
// Preserves sequence gaps and original source-site identities
// Reports uncovered allocator, provenance, and concurrency paths as incomplete

import { HeapAccessSchema, HeapAllocateSchema, HeapFreeAttemptSchema, HeapFreeCompleteSchema, maximumHeapEdges,
  type HeapEvidence, type HeapEvent, type HeapRuleId } from "../evidence";
import { analyzeHeapEvidence, type HeapAnalysis } from "../analyze";
import { checkOutcome, heapCheckIds, unavailable } from "../../review/check-registry";
import type { ValidatedTrace } from "../../trace";
import { traceIndex } from "../../trace/indexing";
import { isWrappedHeapSite } from "../../trace/site-id";
import { hasIntactRawChannels } from "../../authority";
import { orderingGraph } from "../../ordering/graph";
import { journalReplayOrders, nativeAccessEvidence } from "../../evidence/native-access-context";
import { decodeNativeChannel } from "../../journal/records";
import { matchedNativeHeapEvents } from "./binding";
import { MAX_TRACE_EVENTS } from "../../recording/input";
import type { NativeRecordingBundle, RawCaptureChannels, ValidatedNativeTrace } from "../../recording/native";

type Outcome = ReturnType<typeof checkOutcome>;
export type HeapProjection = { readonly checks: Partial<Record<HeapRuleId, Outcome>> } | {
  readonly input: HeapEvidence; readonly result: HeapAnalysis; readonly firstUnbound: string | null;
  readonly firstOmitted: string | null; readonly lastOmitted: string | null; readonly anchorLimit: boolean;
  readonly reallocLimits: ReadonlySet<string>;
};

export function projectHeapEvidence(trace: ValidatedTrace, channels?: RawCaptureChannels,
  evidence?: NativeRecordingBundle): HeapProjection {
  if (!trace.bundle.coverage.eventKinds.some((kind) => kind.startsWith("heap"))) return { checks: {} };
  const index = traceIndex(trace);
  const previous = new Map<string, { sequence: bigint; segment: string }>();
  const threadSegments = new Map<string, Array<{ readonly segment: string; readonly firstSequence: bigint; minOrder?: bigint; maxOrder?: bigint }>>();
  const retained: HeapEvent[] = [];
  const anchors = new Set<string>();
  const synchronization: HeapEvidence["edges"] = [];
  let nextSegment = 0;
  let malformed = false;
  let firstOmitted: string | null = null;
  let lastOmitted: string | null = null;
  let anchorLimit = false;
  let firstUnbound: string | null = null;
  const reallocLimits = new Set<string>();
  const raw = channels ?? evidence?.rawChannels ?? ("envelope" in trace ? (trace as ValidatedNativeTrace).envelope.rawChannels : undefined);
  const graph = orderingGraph(trace, raw, evidence, {
    includePrivateJoins: true, includeBarriers: true, includeAtomics: true,
  });
  if (graph.omissions?.some((o) => o.kind === "cycle")) {
    const checks: Partial<Record<HeapRuleId, Outcome>> = {};
    for (const id of heapCheckIds) checks[id] = unavailable("incomplete", "Synchronization ordering contained a cycle and could not be validated.");
    return { checks };
  }
  const bound = channels || evidence || "envelope" in trace ? matchedNativeHeapEvents(trace, raw?.events) : null;
  let orders = graph.anchors.size ? nativeAccessEvidence(trace, raw, evidence)?.observationOrders : undefined;
  const intactChannels = hasIntactRawChannels(trace, raw);
  if (graph.anchors.size && !orders && intactChannels) {
    const decoded = decodeNativeChannel(raw!.native, new Set(trace.bundle.siteMap.map(({ id }) => id)), raw!.native.truncated);
    if (decoded.status !== "invalid") orders = journalReplayOrders(trace, raw!, decoded.records) ?? undefined;
  }
  if (graph.anchors.size && (!orders || (trace.hasRepresentedEvidenceLoss && !intactChannels))) {
    const checks: Partial<Record<HeapRuleId, Outcome>> = {};
    for (const id of heapCheckIds) checks[id] = unavailable("incomplete", "Native journal ordering could not be validated.");
    return { checks };
  }
  // Keep synchronization endpoints in their own thread segments, even when they carry no heap payload
  for (const [beforeId, successors] of graph.edges) {
    for (const { to: afterId, kind } of successors) {
      if (kind === "thread") continue;
      // Imported timeline relations need the raw participants and barrier generation
      if (bound && (kind === "join" || kind === "barrier") && (!bound.has(beforeId) || !bound.has(afterId))) {
        firstUnbound ??= !bound.has(beforeId) ? beforeId : afterId;
        continue;
      }
      if (synchronization.length >= maximumHeapEdges) {
        firstOmitted ??= `${beforeId} -> ${afterId}`;
        lastOmitted = `${beforeId} -> ${afterId}`;
        continue;
      }
      const edgeKind = kind === "mutex-handoff" ? "mutex" : kind === "thread-join" ? "join" : kind === "atomic-sync" ? "atomic" : kind;
      synchronization.push({ beforeId, afterId, kind: edgeKind,
        evidence: [beforeId, afterId] });
      anchors.add(beforeId);
      anchors.add(afterId);
    }
  }
  for (const event of trace.orderedEvents) {
    const sequence = BigInt(event.sequence);
    const before = previous.get(event.threadId);
    const sameSegment = !!before && sequence === before.sequence + 1n;
    const segment = sameSegment ? before.segment : `segment-${++nextSegment}`;
    previous.set(event.threadId, { sequence, segment });
    const order = orders?.get(event.id);
    const spans = threadSegments.get(event.threadId) ?? [];
    if (!sameSegment) {
      spans.push({ segment, firstSequence: sequence, ...(order !== undefined ? { minOrder: order, maxOrder: order } : {}) });
      threadSegments.set(event.threadId, spans);
    } else if (order !== undefined) {
      const currentSpan = spans.at(-1)!;
      if (currentSpan.minOrder === undefined || order < currentSpan.minOrder) currentSpan.minOrder = order;
      if (currentSpan.maxOrder === undefined || order > currentSpan.maxOrder) currentSpan.maxOrder = order;
    }
    if (!event.heap && !anchors.has(event.id)) continue;
    if (event.heap && bound && !bound.has(event.id)) { firstUnbound ??= event.id; continue; }
    const mapped = event.siteId ? index.sitesById.get(event.siteId) : undefined;
    const siteId = mapped?.original || isWrappedHeapSite(event.siteId) ? event.siteId : null;
    if (orders && order === undefined) { malformed = true; continue; }
    const head = { id: event.id, threadId: event.threadId, sequence: order?.toString() ?? event.sequence, segment, siteId };
    if (event.kind === "heapallocate") {
      const heap = HeapAllocateSchema.safeParse(event.heap);
      if (heap.success) retained.push({ ...head, kind: event.kind, heap: heap.data }); else malformed = true;
    } else if (event.kind === "heapfreeattempt") {
      const heap = HeapFreeAttemptSchema.safeParse(event.heap);
      if (heap.success) {
        retained.push({ ...head, kind: event.kind, heap: heap.data });
        if (heap.data.reason === "zero-size") reallocLimits.add("zero-size realloc");
        else if (heap.data.reason === "unknown-provenance") reallocLimits.add("realloc with unknown pointer provenance");
        else if (heap.data.reason === "unsupported-allocator") reallocLimits.add("unqualified realloc allocator");
      } else malformed = true;
    } else if (event.kind === "heapfreecomplete") {
      const heap = HeapFreeCompleteSchema.safeParse(event.heap);
      if (heap.success) retained.push({ ...head, kind: event.kind, heap: heap.data }); else malformed = true;
    } else if (event.kind === "heapaccess") {
      const heap = HeapAccessSchema.safeParse(event.heap);
      if (heap.success) retained.push({ ...head, kind: event.kind, heap: heap.data }); else malformed = true;
    } else retained.push({ ...head, kind: "order-anchor" });
  }
  if (!retained.some(({ kind }) => kind !== "order-anchor") && !malformed) {
    if (!firstUnbound) return { checks: {} };
    const checks: Partial<Record<HeapRuleId, Outcome>> = {};
    for (const id of heapCheckIds) checks[id] = unavailable("incomplete", "Heap observations do not match retained raw evidence.");
    return { checks };
  }
  // Place each journal anchor in the segment spanning its observation order, or isolate it inside a gap
  const journalSegments = new Map<string, string>();
  for (const anchor of graph.anchors.values()) {
    if (!anchors.has(anchor.id)) continue;
    const anchorOrder = BigInt(anchor.reference.observationOrder);
    const spans = threadSegments.get(anchor.threadId);
    let segment: string | undefined;
    if (spans?.length) {
      for (const span of spans) {
        if (span.minOrder !== undefined && span.maxOrder !== undefined &&
            anchorOrder >= span.minOrder && anchorOrder <= span.maxOrder) {
          segment = span.segment;
          break;
        }
      }
      const first = spans[0]!;
      const last = spans.at(-1)!;
      if (!segment && first.minOrder !== undefined && anchorOrder < first.minOrder && first.firstSequence === 1n) {
        segment = first.segment;
      } else if (!segment && last.maxOrder !== undefined && anchorOrder > last.maxOrder) {
        segment = last.segment;
      }
      segment ??= `segment-${++nextSegment}`;
    } else {
      // A journal-only thread needs one segment shared by its validated anchors
      segment = journalSegments.get(anchor.threadId);
      if (!segment) {
        segment = `segment-${++nextSegment}`;
        journalSegments.set(anchor.threadId, segment);
      }
    }
    if (retained.length >= MAX_TRACE_EVENTS) { anchorLimit = true; continue; }
    retained.push({ id: anchor.id, threadId: anchor.threadId, sequence: anchor.reference.observationOrder,
      segment, siteId: null, kind: "order-anchor" });
  }
  const checks: Partial<Record<HeapRuleId, Outcome>> = {};
  if (malformed) {
    for (const id of heapCheckIds) checks[id] = unavailable("incomplete", "A heap observation could not be validated.");
    return { checks };
  }
  const available = new Set(retained.map(({ id }) => id));
  const edges = synchronization.filter(({ beforeId, afterId }) => available.has(beforeId) && available.has(afterId));
  const input: HeapEvidence = { runId: trace.bundle.runId, events: retained, edges,
    // Retained ordering paths establish individual witnesses, while coverage remains partial
    coverage: { allocations: false, deallocations: false, accesses: false, provenance: false, ordering: false } };
  const result = analyzeHeapEvidence(input);
  return { input, result, firstUnbound, firstOmitted, lastOmitted, anchorLimit, reallocLimits };
}
