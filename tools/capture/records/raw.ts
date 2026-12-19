// Validates native wire records before collection
// Preserves provenance presence even when its payload is malformed

import { AtomicRmwPayloadSchema, BarrierObservationSchema, CompareExchangePayloadSchema, type TraceEvent } from "../../../src/core/trace";
import { ComparisonPayloadSchema } from "../../../src/core/comparison";
import { parseRawHeap, type RawHeap } from "../../../src/core/heap/native-records";
import { ProvenanceWireRawRecordSchema, type ProvenanceWireRecord } from "../../../src/core/recording/provenance";
import { duplicateObjectKeys } from "../../../src/core/recording/input";
import type { State } from "./index";

export const supported: TraceEvent["kind"][] = ["threadstart", "threadend", "scopeenter", "scopeexit", "scopeabort", "valueread", "valuewrite", "atomiccompareexchange", "atomicrmw", "atomicfence", "comparison", "callsite", "heapallocate", "heapfreeattempt", "heapfreecomplete", "heapaccess", "pointervalue", "barrierinit", "barrierarrive", "barrierleave", "barrierdestroy", "check", "joincomplete", "status", "provenance"];
const kinds = new Set<string>(supported);
const compareFields = CompareExchangePayloadSchema.omit({ operation: true, observedOld: true });

export interface RawRecord {
  kind: TraceEvent["kind"];
  site: string;
  pid?: string;
  tid: string;
  seq: string;
  ns: string;
  scope: string;
  parent: string;
  value: string;
  extra: string;
  scopeDropped?: string;
  observationOrder?: string;
  atomic?: ReturnType<typeof compareFields.parse>;
  rmw?: ReturnType<typeof AtomicRmwPayloadSchema.parse>;
  comparison?: ReturnType<typeof ComparisonPayloadSchema.parse>;
  barrier?: ReturnType<typeof BarrierObservationSchema.parse>;
  heap?: RawHeap;
  provenance?: ProvenanceWireRecord;
}

export function validNumber(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 18446744073709551615n;
}

export function parseLine(line: string, state: State): RawRecord | null {
  try {
    const raw = JSON.parse(line) as RawRecord;
    // Keep evidence of a provenance row even when its contents are invalid
    if (raw?.kind === "provenance") state.provenanceSeen = true;
    if (duplicateObjectKeys(line)) return null;
    if (!raw || typeof raw.kind !== "string" || !kinds.has(raw.kind) || typeof raw.site !== "string") return null;
    if (raw.pid !== undefined && (!validNumber(raw.pid) || raw.pid === "0")) return null;
    if (![raw.tid, raw.seq, raw.ns, raw.scope, raw.parent, raw.value, raw.extra].every(validNumber)) return null;
    if (raw.scopeDropped !== undefined && (raw.kind !== "status" || !validNumber(raw.scopeDropped))) return null;
    // Each payload is valid only for its matching event kind
    if (raw.kind === "atomiccompareexchange") {
      const parsed = compareFields.safeParse(raw.atomic);
      if (!parsed.success) return null;
      raw.atomic = parsed.data;
    } else if (raw.atomic !== undefined) return null;
    if (raw.kind === "atomicrmw") {
      const parsed = AtomicRmwPayloadSchema.safeParse(raw.rmw);
      if (!parsed.success) return null;
      raw.rmw = parsed.data;
    } else if (raw.rmw !== undefined) return null;
    if (raw.kind === "comparison") {
      const parsed = ComparisonPayloadSchema.safeParse(raw.comparison);
      if (!parsed.success) return null;
      raw.comparison = parsed.data;
    } else if (raw.comparison !== undefined) return null;
    if (["heapallocate", "heapfreeattempt", "heapfreecomplete", "heapaccess"].includes(raw.kind)) {
      const parsed = parseRawHeap(raw.kind, raw.heap);
      if (!parsed) return null;
      raw.heap = parsed;
    } else if (raw.heap !== undefined) return null;
    if (raw.kind === "provenance") {
      const parsed = ProvenanceWireRawRecordSchema.safeParse(raw);
      if (!parsed.success) return null;
      raw.provenance = parsed.data.provenance;
      raw.observationOrder = parsed.data.observationOrder;
    } else if (raw.provenance !== undefined) return null;
    // Barrier creation and destruction require an explicit observation
    if (raw.barrier !== undefined) {
      if (!["barrierinit", "barrierarrive", "barrierleave", "barrierdestroy"].includes(raw.kind)) return null;
      const parsed = BarrierObservationSchema.safeParse(raw.barrier);
      if (!parsed.success) return null;
      raw.barrier = parsed.data;
    } else if (raw.kind === "barrierinit" || raw.kind === "barrierdestroy") return null;
    return raw;
  } catch {
    return null;
  }
}

