// Defines source-linked heap allocation and access observations
// Keeps allocation generations separate from numeric addresses
// Accepts unresolved pointer origins without inventing ownership

import { z } from "zod";
import { HEAP_MAX_EDGES } from "../limits";
import { MAX_TRACE_EVENTS } from "../recording/input";
import type { HeapCheckId } from "../review/check-registry";
import type { TraceEvent } from "../trace";
import { u64DecimalPattern, u64DecimalSchema } from "../trace/primitives";

const id = z.string().min(1).max(128);
// Ordering edges have a separate bound from the retained timeline
export const maximumHeapEdges = HEAP_MAX_EDGES;
const decimal = u64DecimalSchema;
const layout = z.strictObject({ size: decimal, alignment: decimal.refine((value) => {
  if (!u64DecimalPattern.test(value)) return false;
  const bits = BigInt(value);
  return bits > 0n && (bits & (bits - 1n)) === 0n;
}) });

// Allocator labels identify qualified compatibility domains rather than source language
export const HeapAllocateSchema = z.strictObject({ allocationId: id, address: decimal, size: decimal,
  allocator: id.nullable(), layout: layout.nullable().optional() });
export const HeapFreeAttemptSchema = z.strictObject({ allocationId: id.nullable(), address: decimal,
  allocator: id.nullable(), layout: layout.nullable().optional(), provenance: z.enum(["stack", "global"]).optional(),
  operation: z.literal("realloc").optional(), reason: z.enum(["zero-size", "unknown-provenance", "unsupported-allocator"]).optional() });
export const HeapFreeCompleteSchema = z.strictObject({ attemptId: id, released: z.boolean().optional() });
export const HeapAccessSchema = z.strictObject({ allocationId: id.nullable(), address: decimal,
  widthBytes: z.literal([1, 2, 4, 8]), mode: z.enum(["read", "write", "read-write"]),
  atomicity: z.enum(["atomic", "non-atomic", "unknown"]), phase: z.literal("before") });

const head = { id, threadId: id, sequence: decimal, segment: id, siteId: id.nullable() };
const event = z.discriminatedUnion("kind", [
  z.strictObject({ ...head, kind: z.literal("heapallocate"), heap: HeapAllocateSchema }),
  z.strictObject({ ...head, kind: z.literal("heapfreeattempt"), heap: HeapFreeAttemptSchema }),
  z.strictObject({ ...head, kind: z.literal("heapfreecomplete"), heap: HeapFreeCompleteSchema }),
  z.strictObject({ ...head, kind: z.literal("heapaccess"), heap: HeapAccessSchema }),
  z.strictObject({ ...head, kind: z.literal("order-anchor") }),
]);
const edge = z.strictObject({ beforeId: id, afterId: id, kind: z.enum(["mutex", "barrier", "thread-create", "join", "atomic"]),
  evidence: z.array(id).min(1).max(64) });
export const HeapEvidenceSchema = z.strictObject({ runId: id,
  coverage: z.strictObject({ allocations: z.boolean(), deallocations: z.boolean(), accesses: z.boolean(),
    provenance: z.boolean(), ordering: z.boolean() }),
  events: z.array(event).max(MAX_TRACE_EVENTS), edges: z.array(edge).max(maximumHeapEdges) });
export type HeapEvidence = z.infer<typeof HeapEvidenceSchema>;
export type HeapEvent = z.infer<typeof event>;
export type HeapAllocation = Extract<HeapEvent, { kind: "heapallocate" }>;
export type HeapFreeAttempt = Extract<HeapEvent, { kind: "heapfreeattempt" }>;
export type HeapFreeComplete = Extract<HeapEvent, { kind: "heapfreecomplete" }>;
export type HeapAccess = Extract<HeapEvent, { kind: "heapaccess" }>;

export function recordedHeapGeneration(event: TraceEvent, events: ReadonlyMap<string, TraceEvent>): string | null {
  const heap = event.heap;
  if (!heap) return null;
  if ("allocationId" in heap) return heap.allocationId;
  const attempt = events.get(heap.attemptId);
  if (attempt?.kind !== "heapfreeattempt" || attempt.threadId !== event.threadId ||
      attempt.siteId !== event.siteId || BigInt(attempt.sequence) >= BigInt(event.sequence)) return null;
  return attempt.heap && "allocationId" in attempt.heap ? attempt.heap.allocationId : null;
}

export type HeapRuleId = HeapCheckId;
export type HeapFindingReason = "interior-pointer" | "non-base-pointer" | "allocator-mismatch" | "layout-mismatch" |
  "stack-pointer" | "global-pointer" | "repeated-release" | "released-allocation";
export interface HeapFinding {
  readonly rule: HeapRuleId;
  readonly engine: "witnesslane-heap";
  readonly runId: string;
  readonly allocationId: string | null;
  readonly allocationEventId: string | null;
  readonly releaseEventId: string | null;
  readonly attemptEventId: string;
  readonly allocationSiteId: string | null;
  readonly releaseSiteId: string | null;
  readonly attemptSiteId: string | null;
  readonly address: string;
  readonly reasons: readonly HeapFindingReason[];
  readonly orderingEvidence: readonly string[];
}
export interface HeapRuleResult {
  readonly rule: HeapRuleId;
  readonly status: "findings" | "no-witness" | "incomplete" | "not-assessed" | "invalid";
  readonly findings: readonly HeapFinding[];
  readonly evaluated: number;
  readonly reason: string | null;
}
