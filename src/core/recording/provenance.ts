// Defines diagnostic pointer-provenance records carried by the native event stream
// Identities refer to event sequences within the enclosing run and process

import { z } from "zod";
import { matchesRawHeap } from "../heap/native-records";
import type { TraceBundle, TraceEvent } from "../trace";
import { decodeRawRows } from "./raw-rows";
import { positiveU64DecimalSchema, u64DecimalSchema } from "../trace/primitives";

const unsigned = u64DecimalSchema;
const positive = positiveU64DecimalSchema;
export const ProvenanceWireAnchorSchema = z.strictObject({ observationOrder: positive });
const signedDigits = /^(0|[1-9][0-9]{0,18}|-[1-9][0-9]{0,18})$/;
const signed = z.string().regex(signedDigits).refine((value) => signedDigits.test(value) &&
  BigInt(value) >= -9223372036854775808n && BigInt(value) <= 9223372036854775807n);
const reference = z.strictObject({ thread: positive, sequence: positive });
const range = reference.extend({ address: positive, offset: unsigned, size: positive });
const origin = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unknown") }),
  z.strictObject({ kind: z.literal("null") }),
  reference.extend({ kind: z.literal("allocation"), domain: z.enum(["c-malloc", "rust-global"]), offset: signed }),
  reference.extend({ kind: z.literal("load"), offset: signed }),
]);

export const ProvenanceWireRecordSchema = z.discriminatedUnion("phase", [
  z.strictObject({ version: z.literal(1), phase: z.literal("storage-begin"), address: positive, size: positive }),
  z.strictObject({ version: z.literal(1), phase: z.literal("storage-end"), storage: reference }),
  z.strictObject({ version: z.literal(1), phase: z.literal("attempt"), operation: z.enum(["load", "store", "copy", "clobber"]),
    storage: range, source: range.optional(), origin, atomicity: z.enum(["atomic", "non-atomic", "unknown"]) })
    .refine((value) => (value.operation === "copy") === (value.source !== undefined)),
  z.strictObject({ version: z.literal(1), phase: z.literal("effect"), attemptSequence: positive, bits: unsigned.optional() }),
  z.strictObject({ version: z.literal(1), phase: z.literal("completion"), attemptSequence: positive }),
  z.strictObject({ version: z.literal(1), phase: z.literal("error"), attemptSequence: positive, code: signed }),
]);
export type ProvenanceWireRecord = z.infer<typeof ProvenanceWireRecordSchema>;
export type ProvenanceWireAssessment = { status: "absent" } | { status: "retained"; records: number } |
  { status: "incomplete"; records: number; reason: string };

export const ProvenanceWireRawRecordSchema = z.strictObject({ kind: z.literal("provenance"), site: z.string().min(1).max(128),
  pid: positive, tid: positive, seq: positive, ns: unsigned, scope: unsigned, parent: unsigned,
  value: z.literal("0"), extra: z.literal("0"), observationOrder: positive, provenance: ProvenanceWireRecordSchema })
  .refine((value) => value.scope === value.parent);
const rawOrder = z.object({ pid: positive, tid: positive, seq: positive, observationOrder: positive });
const rawSupport = rawOrder.extend({ kind: z.string(), site: z.string().nullable(), ns: unsigned,
  scope: unsigned, parent: unsigned, value: unsigned, extra: unsigned, heap: z.unknown().optional() });

const key = (thread: string, sequence: string) => `${thread}:${sequence}`;
const maxAddress = 18446744073709551615n;

// A retained journal is still diagnostic; its writers and order are not certified
export function assessProvenanceWire(events: readonly TraceEvent[], threads: readonly { id: string; nativeId: string }[],
  seen: boolean, loss: string | null): ProvenanceWireAssessment {
  const records = events.filter((event) => event.kind === "provenance");
  if (!seen && !records.length) return { status: "absent" };
  const incomplete = (reason: string): ProvenanceWireAssessment => ({ status: "incomplete", records: records.length, reason });
  if (loss) return incomplete(loss);
  const native = new Map(threads.map((thread) => [thread.id, thread.nativeId]));
  const byId = new Map(events.map((event) => [key(native.get(event.threadId) ?? "", event.sequence), event]));
  if (new Set(native.values()).size !== native.size || byId.size !== events.length) return incomplete("Thread identity is ambiguous");
  const histories = new Map<string, TraceEvent[]>();
  for (const event of events) {
    const history = histories.get(event.threadId) ?? [];
    history.push(event);
    histories.set(event.threadId, history);
  }
  for (const thread of new Set(records.map((event) => event.threadId))) {
    const history = histories.get(thread)!.sort((left, right) => BigInt(left.sequence) < BigInt(right.sequence) ? -1 : 1);
    if (history[0]?.kind !== "threadstart" || history[0].sequence !== "1" || history.at(-1)?.kind !== "threadend" ||
        history.some((event, index) => index > 0 && BigInt(event.sequence) !== BigInt(history[index - 1]!.sequence) + 1n)) {
      return incomplete("Thread lifetime or sequence is missing");
    }
  }
  if (!events.some((event) => event.kind === "status") || events.some((event) => event.kind === "status" &&
      event.status !== "recorder dropped records: 0")) return incomplete("Recorder status is missing or reports loss");
  const phases = new Map<string, "attempt" | "effect" | "completed" | "error">();
  const effectBits = new Map<string, bigint>();
  const ended = new Set<string>();
  const ends = new Map<string, TraceEvent>();
  for (const event of records) if (event.provenance?.phase === "storage-end") {
    const id = key(event.provenance.storage.thread, event.provenance.storage.sequence);
    if (ends.has(id)) return incomplete("Storage lifetime is repeated");
    ends.set(id, event);
  }
  for (const event of records) if (event.provenance?.phase === "storage-begin") {
    const thread = native.get(event.threadId);
    if (!thread || !ends.has(key(thread, event.sequence))) return incomplete("Storage lifetime did not end");
  }
  const ordered = [...records].sort((left, right) => left.threadId.localeCompare(right.threadId) ||
    (BigInt(left.sequence) < BigInt(right.sequence) ? -1 : BigInt(left.sequence) > BigInt(right.sequence) ? 1 : 0));

  function validRange(value: z.infer<typeof range>, thread: string, sequence: string): boolean {
    const start = byId.get(key(value.thread, value.sequence));
    const startRecord = start?.provenance;
    const end = ends.get(key(value.thread, value.sequence));
    const address = BigInt(value.address), offset = BigInt(value.offset), size = BigInt(value.size);
    if (!start || startRecord?.phase !== "storage-begin" || thread !== value.thread ||
        (thread === value.thread && BigInt(value.sequence) >= BigInt(sequence)) ||
        (end && native.get(end.threadId) === thread && BigInt(end.sequence) <= BigInt(sequence))) return false;
    const base = BigInt(startRecord.address), length = BigInt(startRecord.size);
    return base + length - 1n <= maxAddress && offset <= length && size <= length - offset && base + offset === address;
  }

  for (const event of ordered) {
    const thread = native.get(event.threadId);
    const item = event.provenance;
    if (!thread || !item) return incomplete("Missing provenance identity");
    const id = key(thread, event.sequence);
    if (item.phase === "storage-begin") {
      if (BigInt(item.address) + BigInt(item.size) - 1n > maxAddress) return incomplete("Storage range overflows");
    } else if (item.phase === "storage-end") {
      const target = key(item.storage.thread, item.storage.sequence);
      const start = byId.get(target);
      if (start?.provenance?.phase !== "storage-begin" || ended.has(target) ||
          thread !== item.storage.thread || BigInt(item.storage.sequence) >= BigInt(event.sequence)) {
        return incomplete("Storage lifetime is missing or repeated");
      }
      ended.add(target);
    } else if (item.phase === "attempt") {
      if (!validRange(item.storage, thread, event.sequence) || (item.source && !validRange(item.source, thread, event.sequence)) ||
          (item.source && item.source.size !== item.storage.size)) return incomplete("Storage reference is invalid");
      if (item.origin.kind === "allocation" || item.origin.kind === "load") {
        const root = byId.get(key(item.origin.thread, item.origin.sequence));
        if (!root || item.origin.thread !== thread || BigInt(item.origin.sequence) >= BigInt(event.sequence) ||
            (item.origin.kind === "allocation" ? root.kind !== "heapallocate" || !root.heap || !("allocator" in root.heap) ||
              root.heap.allocator !== item.origin.domain : root.provenance?.phase !== "attempt" ||
              root.provenance.operation !== "load" || phases.get(key(thread, item.origin.sequence)) !== "completed")) {
          return incomplete("Pointer origin is missing");
        }
      }
      phases.set(id, "attempt");
    } else {
      const target = key(thread, item.attemptSequence);
      const start = byId.get(target);
      const previous = phases.get(target);
      if (start?.provenance?.phase !== "attempt" || start.siteId !== event.siteId ||
          BigInt(item.attemptSequence) >= BigInt(event.sequence) ||
          (item.phase === "effect" ? previous !== "attempt" : item.phase === "completion" ? previous !== "effect" :
            previous !== "attempt" && previous !== "effect")) return incomplete("Operation phases are missing or repeated");
      if (item.phase === "effect" && ((start.provenance.operation === "load" || start.provenance.operation === "store") !==
          (item.bits !== undefined))) return incomplete("Operation effect has invalid values");
      if (item.phase === "effect" && item.bits !== undefined) {
        const bits = BigInt(item.bits);
        const origin = start.provenance.origin;
        if (origin.kind !== "unknown") {
          let expected: bigint | undefined;
          if (origin.kind === "null") expected = 0n;
          else if (origin.kind === "load") {
            const base = effectBits.get(key(origin.thread, origin.sequence));
            if (base !== undefined) expected = base + BigInt(origin.offset);
          } else {
            const root = byId.get(key(origin.thread, origin.sequence));
            if (root?.heap && "address" in root.heap) expected = BigInt(root.heap.address) + BigInt(origin.offset);
          }
          if (expected === undefined || expected < 0n || expected > maxAddress || expected !== bits) {
            return incomplete("Pointer bits contradict their origin");
          }
        }
        effectBits.set(target, bits);
      }
      phases.set(target, item.phase === "effect" ? "effect" : item.phase === "completion" ? "completed" : "error");
    }
  }
  if ([...phases.values()].some((phase) => phase !== "completed" && phase !== "error")) return incomplete("Operation did not return");
  return { status: "retained", records: records.length };
}

// Version selection uses retained raw rows even when normalization stopped early
export function rawHasProvenance(text: string): boolean {
  if (!text.includes("provenance") && !text.includes("\\u")) return false;
  const decoded = decodeRawRows(text, "prefix");
  if (decoded.mode !== "error") {
    for (const value of decoded.rows) {
      if (value !== null && typeof value === "object" && !Array.isArray(value) && "kind" in value && value.kind === "provenance") return true;
    }
    if (decoded.mode === "prefix" && decoded.hasTrailingPartial) {
      const tail = text.slice(text.lastIndexOf("\n") + 1);
      // The recorder writes the kind first; a complete prefix survives an interrupted row
      if (/^\s*\{\s*"kind"\s*:\s*"provenance"(?=\s*(?:,|}|$))/.test(tail)) return true;
    }
  }
  return false;
}

// Raw records must bind every normalized provenance event to this process and thread
export function provenanceEventsMatchRaw(trace: TraceBundle, channel: { text: string; truncated: boolean }): "valid" | "incomplete" | "invalid" {
  const threads = new Map(trace.threads.map((thread) => [thread.id, thread.nativeId]));
  const events = new Map(trace.events.map((event) => [key(threads.get(event.threadId) ?? "", event.sequence), event]));
  const provenanceCount = trace.events.filter((event) => event.kind === "provenance").length;
  const seen = new Set<string>();
  const seenSupport = new Set<string>();
  const orders = new Map<string, bigint>();
  const sequences = new Map<string, bigint>();
  const decoded = decodeRawRows(channel, "prefix");
  let incomplete = decoded.mode !== "complete";
  let supportIncomplete = events.size !== trace.events.length;
  const rows = decoded.mode === "error" ? [] : decoded.rows;
  for (const value of rows) {
    const order = rawOrder.safeParse(value);
    if (!order.success) {
      incomplete = true;
    } else if (order.data.pid !== trace.process.nativeId) {
      // The collector retains later parent rows after a foreign-process row
      incomplete = true;
      continue;
    } else {
      const current = BigInt(order.data.observationOrder);
      if (current <= (orders.get(order.data.tid) ?? 0n)) incomplete = true;
      else orders.set(order.data.tid, current);
      const sequence = BigInt(order.data.seq);
      if (sequence <= (sequences.get(order.data.tid) ?? 0n)) supportIncomplete = true;
      else sequences.set(order.data.tid, sequence);
      const id = key(order.data.tid, order.data.seq);
      const event = events.get(id);
      if (!event || seenSupport.has(id)) supportIncomplete = true;
      else if (event.kind !== "provenance") {
        const support = rawSupport.safeParse(value);
        if (!support.success) { supportIncomplete = true; continue; }
        const item = support.data;
        const call = item.scope === "0" ? null : `call-${item.tid}-${item.scope}`;
        // Lifecycle and allocation claims must come from the same raw row
        if (event.kind !== item.kind || event.siteId !== item.site || event.timestampNs !== item.ns ||
            (event.scopeContext ? event.scopeContext.rawScope !== item.scope || event.scopeContext.rawParent !== item.parent : event.callId !== call) ||
            (event.kind === "status" && event.status !== `recorder dropped records: ${item.value}`) ||
            (event.kind === "heapallocate" && (!event.heap || !matchesRawHeap(item.kind, item.heap, item.tid, item.seq, event.heap)))) {
          supportIncomplete = true;
        }
      }
      seenSupport.add(id);
    }
    if (value === null || typeof value !== "object" || !("kind" in value) || value.kind !== "provenance") continue;
    const parsed = ProvenanceWireRawRecordSchema.safeParse(value);
    if (!parsed.success) { incomplete = true; break; }
    const item = parsed.data;
    const id = key(item.tid, item.seq);
    const event = events.get(id);
    const call = item.scope === "0" ? null : `call-${item.tid}-${item.scope}`;
    if (!event || event.kind !== "provenance" || seen.has(id)) { incomplete = true; continue; }
    if (event.runId !== trace.runId ||
        event.siteId !== item.site || event.timestampNs !== item.ns ||
        (event.scopeContext ? event.scopeContext.rawScope !== item.scope || event.scopeContext.rawParent !== item.parent : event.callId !== call) ||
        event.provenanceAnchor?.observationOrder !== item.observationOrder ||
        JSON.stringify(event.provenance) !== JSON.stringify(item.provenance)) return "invalid";
    seen.add(id);
  }
  if (seen.size !== provenanceCount || (incomplete && !channel.truncated && trace.supervisor.completeness === "complete")) return "invalid";
  return incomplete || supportIncomplete || seenSupport.size !== events.size ? "incomplete" : "valid";
}
