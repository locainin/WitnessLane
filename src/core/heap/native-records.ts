// Parses raw recorder heap observations before they enter the timeline
// Converts explicit allocation thread and sequence tokens into event identities
// Keeps unknown allocation provenance separate from an observed allocation

import { z } from "zod";
import { HeapAccessSchema, HeapAllocateSchema, HeapFreeAttemptSchema, HeapFreeCompleteSchema } from "./evidence";
import { decimal } from "../journal/records";

const allocation = HeapAllocateSchema.omit({ allocationId: true });
const origin = { allocationSequence: decimal, allocationThread: decimal.optional() };
const attempt = HeapFreeAttemptSchema.omit({ allocationId: true }).extend(origin);
const completion = HeapFreeCompleteSchema.omit({ attemptId: true }).extend({ attemptSequence: decimal });
const access = HeapAccessSchema.omit({ allocationId: true }).extend(origin);

function validOrigin(value: { address: string; allocationSequence: string; allocationThread?: string | undefined }): boolean {
  return !(value.address === "0" && value.allocationSequence !== "0") &&
    (value.allocationThread === undefined || (value.allocationThread !== "0" && value.allocationSequence !== "0"));
}

export type RawHeap =
  | { readonly kind: "heapallocate"; readonly payload: z.infer<typeof allocation> }
  | { readonly kind: "heapfreeattempt"; readonly payload: z.infer<typeof attempt> }
  | { readonly kind: "heapfreecomplete"; readonly payload: z.infer<typeof completion> }
  | { readonly kind: "heapaccess"; readonly payload: z.infer<typeof access> };

function validLayoutForAllocator(allocator: string | null, layout: unknown): boolean {
  return allocator === "rust-global" ? layout !== null && layout !== undefined : layout === undefined;
}

export function parseRawHeap(kind: string, input: unknown): RawHeap | null {
  if (kind === "heapallocate") {
    const value = allocation.safeParse(input);
    return value.success && value.data.address !== "0" &&
      validLayoutForAllocator(value.data.allocator, value.data.layout)
      ? { kind, payload: value.data } : null;
  }
  if (kind === "heapfreeattempt") {
    const value = attempt.safeParse(input);
    return value.success && validOrigin(value.data) &&
      validLayoutForAllocator(value.data.allocator, value.data.layout) &&
      (value.data.allocator !== null || value.data.allocationSequence === "0") &&
      !(value.data.allocationThread && value.data.operation === "realloc") &&
      (!value.data.provenance || (value.data.allocationSequence === "0" && value.data.allocationThread === undefined &&
        value.data.operation !== "realloc" && value.data.allocator !== null && value.data.address !== "0")) &&
      (!value.data.reason || (value.data.operation === "realloc" &&
      value.data.allocationSequence === "0" && value.data.allocator === null))
      ? { kind, payload: value.data } : null;
  }
  if (kind === "heapfreecomplete") {
    const value = completion.safeParse(input);
    return value.success && value.data.attemptSequence !== "0" ? { kind, payload: value.data } : null;
  }
  if (kind === "heapaccess") {
    const value = access.safeParse(input);
    return value.success && validOrigin(value.data) ? { kind, payload: value.data } : null;
  }
  return null;
}

export function heapSequence(raw: RawHeap): string | null {
  if (raw.kind === "heapfreecomplete") return raw.payload.attemptSequence;
  if (raw.kind === "heapfreeattempt" || raw.kind === "heapaccess") return raw.payload.allocationSequence;
  return null;
}

export function heapAllocationThread(raw: RawHeap): string | undefined {
  return raw.kind === "heapfreeattempt" || raw.kind === "heapaccess" ? raw.payload.allocationThread : undefined;
}

export function normalizedHeap(raw: RawHeap, thread: string, sequence: string) {
  if (raw.kind === "heapallocate") return { ...raw.payload, allocationId: `event-${thread}-${sequence}` };
  if (raw.kind === "heapfreecomplete") {
    const { attemptSequence, ...payload } = raw.payload;
    return { ...payload, attemptId: `event-${thread}-${attemptSequence}` };
  }
  const { allocationSequence, allocationThread, ...payload } = raw.payload;
  return { ...payload, allocationId: allocationSequence === "0" ? null : `event-${allocationThread ?? thread}-${allocationSequence}` };
}

function sameHeapField(expected: unknown, actual: unknown): boolean {
  if (expected === actual) return true;
  if (expected && actual && typeof expected === "object" && typeof actual === "object") {
    const left = expected as Record<string, unknown>;
    const right = actual as Record<string, unknown>;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key]);
  }
  return false;
}

export function matchesRawHeap(kind: string, input: unknown, thread: string, sequence: string, actual: object): boolean {
  const heap = parseRawHeap(kind, input);
  if (!heap || heapAllocationThread(heap) === thread) return false;
  const token = heapSequence(heap);
  if (!heapAllocationThread(heap) && token && token !== "0" && BigInt(token) >= BigInt(sequence)) return false;
  const expected = normalizedHeap(heap, thread, sequence);
  return Object.keys(expected).length === Object.keys(actual).length &&
    Object.entries(expected).every(([field, value]) => Object.hasOwn(actual, field) &&
      sameHeapField(value, actual[field as keyof typeof actual]));
}
