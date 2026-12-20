// Converts accepted native records into trace events
// Keeps native numeric values in their exact string form

import type { TraceEvent } from "../../../src/core/trace";
import { compilerMemoryOrder } from "../../../src/core/capture/compiler-inventory";
import { normalizedHeap } from "../../../src/core/heap/native-records";
import type { RawRecord } from "./raw";
import type { State } from "./index";

export function recordIds(raw: RawRecord) {
  const thread = `thread-${raw.tid}`;
  const call = raw.scope === "0" ? null : `call-${raw.tid}-${raw.scope}`;
  const parent = raw.parent === "0" ? null : `call-${raw.tid}-${raw.parent}`;
  return { thread, call, parent };
}

export function normalize(state: State, raw: RawRecord, ids: ReturnType<typeof recordIds>, call: string | null, unknown: boolean): TraceEvent {
  const site = state.sites.get(raw.site)!;
  const hasValue = raw.barrier === undefined &&
    ["barrierarrive", "barrierleave", "valueread", "valuewrite", "atomiccompareexchange", "atomicrmw", "pointervalue", "check"].includes(raw.kind);
  const operation = raw.kind === "valueread" ? "read" : raw.kind === "valuewrite" ? "write" : null;
  const match = operation && new RegExp(`^g-[cr]-${operation}addr([128]?)-\\d+$`).exec(site.id);
  const atomic = operation && new RegExp(`^g-[cr]-${operation}atomic(seq)?-\\d+$`).exec(site.id);
  const compare = raw.kind === "atomiccompareexchange" ? /^g-[cr]-casaddr([128]?)-\d+$/.exec(site.id) : null;
  const rmw = raw.kind === "atomicrmw" ? /^g-[cr]-rmwaddr([128]?)-\d+$/.exec(site.id) : null;
  const compiler = state.compilerSites.get(site.id);
  const compilerAtomic = compiler && compiler.atomic && (compiler.kind === "valueread" || compiler.kind === "valuewrite") ? compiler : null;
  const fence = raw.kind === "atomicfence" && compiler?.kind === "atomicfence" ? compilerMemoryOrder(compiler.order) : null;
  // Addressed site names carry the observed memory width
  const suffix = compare?.[1] ?? rmw?.[1] ?? match?.[1];
  const width = atomic ? 4 : compare || rmw || match ? (suffix === "1" ? 1 : suffix === "2" ? 2 : suffix === "8" ? 8 : 4) : null;
  const addressValid = width !== null && BigInt(raw.extra) + BigInt(width) <= 18446744073709551616n;
  if (width !== null && !addressValid) state.reasons.push("invalid observed address range");
  const joinedThreadId = raw.kind === "joincomplete" ? `thread-${raw.value}` : null;
  if (joinedThreadId && !state.threads.has(joinedThreadId)) {
    // A join identifies its participant even if that thread's own records were lost
    state.threads.set(joinedThreadId, { id: joinedThreadId, nativeId: raw.value });
  }
  return {
    id: `event-${raw.tid}-${raw.seq}`,
    runId: state.runId,
    threadId: ids.thread,
    sequence: raw.seq,
    timestampNs: raw.ns,
    siteId: raw.site,
    callId: call,
    ...(unknown ? { scopeContext: { state: "unknown" as const, rawScope: raw.scope, rawParent: raw.parent } } : {}),
    resourceInstanceId: site.resourceId ? `instance-${site.resourceId}` : null,
    joinedThreadId,
    kind: raw.kind,
    value: hasValue ? raw.value : null,
    ...(raw.atomic ? { atomic: { operation: "compare-exchange" as const, observedOld: raw.value, ...raw.atomic } } : {}),
    ...(fence && fence !== "relaxed" ? { fenceOrder: fence } : {}),
    ...(raw.rmw ? { rmw: raw.rmw } : {}),
    ...(raw.comparison ? { comparison: raw.comparison } : {}),
    // Module namespace bits use the signed form expected by the loader
    ...(raw.kind === "callsite" && compiler?.kind === "module-load" ? { moduleLoad: raw.extra === "0" ? { phase: "attempt" as const,
      ...(compiler.operation === "dlmopen" ? { namespace: BigInt.asIntN(64, BigInt(raw.value)).toString() } : {}) }
      : { phase: "result" as const, succeeded: raw.value === "1" } } : {}),
    ...(raw.kind === "callsite" && compiler?.kind === "indirect-call" ? { indirectCall: { target: raw.value } } : {}),
    ...(raw.heap ? { heap: normalizedHeap(raw.heap, raw.tid, raw.seq) } : {}),
    ...(raw.provenance && raw.observationOrder ? { provenance: raw.provenance,
      provenanceAnchor: { observationOrder: raw.observationOrder } } : {}),
    ...(raw.barrier ? { barrier: raw.barrier } : {}),
    expected: raw.kind === "check" ? raw.extra : null,
    passed: raw.kind === "check" ? raw.value === raw.extra : null,
    status: raw.kind === "status" ? `recorder dropped records: ${raw.value}` : null,
    ...(addressValid && width !== null ? { memory: { address: raw.extra, widthBytes: width, phase: "after" as const,
      ...(compare ? { atomicity: "atomic" as const } : rmw && raw.rmw ? { atomicity: "atomic" as const, order: raw.rmw.order } :
        compilerAtomic ? { atomicity: "atomic" as const, order: compilerMemoryOrder(compilerAtomic.order) } :
        compiler ? { atomicity: "non-atomic" as const } : atomic ? { atomicity: "atomic" as const, ...(atomic[1] ? { order: "seq-cst" as const } : {}) } :
        match?.[1] ? { atomicity: "non-atomic" as const } : {}) } } : {}),
  };
}

