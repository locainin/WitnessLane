// Binds retained heap events and their ordering endpoints to raw records from the same process
// Keeps the verified prefix when a later raw record is missing or damaged

import { z } from "zod";
import { matchesRawHeap } from "../native-records";
import { decimal } from "../../journal/records";
import { decodeRawEventsChannel, parseUnambiguousJson } from "../../recording/input";
import type { RawCaptureChannels } from "../../recording/native";
import { BarrierObservationSchema, type TraceEvent, type ValidatedTrace } from "../../trace";

const positive = decimal.refine((value) => value !== "0");
const record = z.object({ pid: positive, tid: positive, seq: positive, kind: z.string(),
  site: z.string().nullable(), value: z.unknown().optional(), heap: z.unknown().optional(), barrier: z.unknown().optional() });

export function matchedNativeHeapEvents(
  trace: ValidatedTrace,
  raw: RawCaptureChannels["events"] | string | undefined,
): ReadonlySet<string> {
  const matched = new Set<string>();
  const text = typeof raw === "string" ? raw : raw?.text;
  if (!text) return matched;
  const threads = new Map(trace.bundle.threads.map(({ id, nativeId }) => [id, nativeId]));
  if (new Set(threads.values()).size !== threads.size) return matched;
  const byId = new Map(trace.bundle.events.map((event) => [event.id, event]));
  const resources = new Map(trace.bundle.siteMap.map((site) => [site.id, site.resourceId]));
  const expected = new Map<string, TraceEvent[]>();
  for (const event of trace.orderedEvents) {
    const tid = threads.get(event.threadId);
    if (!tid) return matched;
    const entries = expected.get(tid) ?? [];
    entries.push(event);
    expected.set(tid, entries);
  }
  const matchedByThread = new Map<string, string[]>();
  const lastSequence = new Map<string, bigint>();
  const positions = new Map<string, number>();
  const dependencies = new Map<string, string>();
  const cachedRows = typeof raw === "object" && raw !== null && !raw.truncated ? decodeRawEventsChannel(raw) : null;
  let parsedRows: readonly unknown[];
  if (cachedRows) {
    parsedRows = cachedRows;
  } else {
    const lines = text.split("\n");
    // A partial final line cannot establish an observation
    lines.pop();
    const values: unknown[] = [];
    for (const line of lines) {
      try { values.push(parseUnambiguousJson(line)); } catch { break; }
    }
    parsedRows = values;
  }
  for (const value of parsedRows) {
    const parsed = record.safeParse(value);
    if (!parsed.success || parsed.data.pid !== trace.bundle.process.nativeId) break;
    const row = parsed.data;
    const sequence = BigInt(row.seq);
    if (sequence <= (lastSequence.get(row.tid) ?? 0n)) {
      // Reused thread sequences invalidate its earlier identities
      for (const id of matchedByThread.get(row.tid) ?? []) matched.delete(id);
      break;
    }
    const position = positions.get(row.tid) ?? 0;
    const event = expected.get(row.tid)?.[position];
    // Match the next represented event without bridging a missing raw row
    if (!event || event.sequence !== row.seq || event.kind !== row.kind || event.siteId !== row.site) break;
    positions.set(row.tid, position + 1);
    lastSequence.set(row.tid, sequence);
    if (event.heap !== undefined || row.heap !== undefined) {
      if (!event.heap || !matchesRawHeap(row.kind, row.heap, row.tid, row.seq, event.heap)) break;
      // Same-thread tokens must follow their allocation/attempt; cross-thread lines may arrive out of file order
      if (event.kind === "heapfreecomplete" && "attemptId" in event.heap) {
        if (byId.get(event.heap.attemptId)?.kind !== "heapfreeattempt" || !matched.has(event.heap.attemptId)) break;
        dependencies.set(event.id, event.heap.attemptId);
      } else if ((event.kind === "heapaccess" || event.kind === "heapfreeattempt") &&
                 "allocationId" in event.heap && event.heap.allocationId) {
        const allocation = byId.get(event.heap.allocationId);
        if (!allocation || allocation.kind !== "heapallocate" || !allocation.heap ||
            !("size" in allocation.heap) ||
            (allocation.heap.allocator !== "c-malloc" && allocation.heap.allocator !== "rust-global")) break;
        if (allocation.threadId === event.threadId && !matched.has(allocation.id)) break;
        dependencies.set(event.id, allocation.id);
      }
    } else if (event.kind === "joincomplete") {
      if (!event.joinedThreadId || row.value !== threads.get(event.joinedThreadId)) continue;
    } else if (event.kind === "barrierarrive" || event.kind === "barrierleave") {
      if (event.barrier) {
        const parsedBarrier = BarrierObservationSchema.safeParse(row.barrier);
        if (!parsedBarrier.success || !event.barrier.lifetime || !event.barrier.ordinal ||
            parsedBarrier.data.address !== event.barrier.address ||
            parsedBarrier.data.lifetime !== event.barrier.lifetime ||
            parsedBarrier.data.ordinal !== event.barrier.ordinal ||
            parsedBarrier.data.participants !== event.barrier.participants ||
            parsedBarrier.data.status !== event.barrier.status) continue;
      } else {
        // Reviewed barrier probes encode the generation in value and the object at the site
        const resource = event.siteId && resources.get(event.siteId);
        if (trace.bundle.instrumentation.name !== "reviewed-native-probes" ||
            !resource || row.barrier !== undefined || event.value === null || event.value !== row.value ||
            event.resourceInstanceId !== `instance-${resource}`) continue;
      }
    } else if (event.kind !== "threadend") {
      continue;
    }
    matched.add(event.id);
    const ids = matchedByThread.get(row.tid) ?? [];
    ids.push(event.id);
    matchedByThread.set(row.tid, ids);
  }
  // Prune transitive dependents if a referenced allocation or attempt was missing or invalidated
  let pruned = true;
  while (pruned) {
    pruned = false;
    for (const [eventId, targetId] of dependencies) {
      if (matched.has(eventId) && !matched.has(targetId)) {
        matched.delete(eventId);
        pruned = true;
      }
    }
  }
  return matched;
}
