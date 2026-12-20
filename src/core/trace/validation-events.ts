// Validates recorded event payloads and references
// Keeps each event check in the order used by trace import

import { isInt32CheckOperand } from "../evidence/check-sites";
import { HeapAccessSchema, HeapAllocateSchema, HeapFreeAttemptSchema, HeapFreeCompleteSchema } from "../heap/evidence";
import { nativeRangeFits } from "./memory-access";
import type { TraceBundle, TraceEvent } from "../trace";
import { reject, type Indexes } from "./validation-context";
import { validateLifetimes } from "./validation-order";

function validateSitePayload(event: TraceEvent): void {
  const scope = event.kind === "scopeenter" || event.kind === "scopeexit" || event.kind === "scopeabort";
  if (scope && event.callId === null && !event.scopeContext) reject("Scope event lacks a call ID");
  if (event.scopeContext && event.callId !== null) reject("Unknown scope has a call ID");
  if (!["threadstart", "threadend", "captureend", "status"].includes(event.kind) && event.siteId === null) reject("Event lacks a source site");
}

function validateBarrierPayload(event: TraceEvent): void {
  if (event.barrier) {
    // An unresolved barrier cannot claim an instance or generation
    if (event.resourceInstanceId !== null || event.value !== null) reject("Unresolved barrier has a claimed identity");
    const rustWait = /^g-r-rust-barrier-[0-9]+$/.test(event.siteId ?? "");
    if (rustWait) {
      // No fabricated pthread lifetime for a Rust borrow
      if (event.barrier.lifetime || !event.barrier.ordinal || event.barrier.address === "0" ||
          (event.kind !== "barrierarrive" && event.kind !== "barrierleave") ||
          (event.kind === "barrierleave" && !["0", "-1"].includes(event.barrier.status ?? ""))) reject("Invalid Rust barrier wait");
    } else if (event.barrier.ordinal && !event.barrier.lifetime) reject("Missing pthread barrier lifetime");
    if (event.kind === "barrierinit") {
      if (event.barrier.participants === null || event.barrier.status === null ||
          (event.barrier.status === "0" && event.barrier.participants === "0")) reject("Invalid barrier initialization");
    } else if (event.kind === "barrierarrive") {
      if ((event.barrier.participants !== null) !== rustWait || event.barrier.status !== null) reject("Invalid barrier arrival");
    } else if (event.kind === "barrierleave" || event.kind === "barrierdestroy") {
      if (event.barrier.participants !== null || event.barrier.status === null) reject("Invalid barrier completion");
    } else reject("Unexpected barrier observation");
    return;
  }
  if (event.kind === "barrierinit" || event.kind === "barrierdestroy") reject("Barrier lifecycle lacks an observation");
  if (event.resourceInstanceId === null || event.value === null || event.value.startsWith("-")) reject("Barrier lacks its instance or generation");
}

function validateValuePayload(event: TraceEvent): void {
  if (event.kind === "barrierinit" || event.kind === "barrierarrive" || event.kind === "barrierleave" ||
      event.kind === "barrierdestroy" || event.barrier) validateBarrierPayload(event);
  if (!["valueread", "valuewrite", "atomiccompareexchange", "atomicrmw", "pointervalue", "check", "barrierarrive", "barrierleave"].includes(event.kind) && event.value !== null) reject("Unexpected event value");
  if (event.kind === "pointervalue" && (event.value === null || event.value.startsWith("-"))) reject("Invalid pointer value");
  validateCompareExchange(event);
  validateAtomicRmw(event);
  if ((event.kind === "atomicfence") !== (event.fenceOrder !== undefined)) reject("Invalid fence observation");
  if ((event.kind === "comparison") !== (event.comparison !== undefined)) reject("Invalid comparison observation");
  if (event.moduleLoad && event.kind !== "callsite") reject("Invalid module load observation");
  if (event.indirectCall && (event.kind !== "callsite" || event.moduleLoad)) reject("Invalid indirect call observation");
  if ((event.kind === "provenance") !== (event.provenance !== undefined)) reject("Invalid provenance observation");
  if ((event.kind === "provenance") !== (event.provenanceAnchor !== undefined)) reject("Invalid provenance observation anchor");
  const heapKinds = ["heapallocate", "heapfreeattempt", "heapfreecomplete", "heapaccess"];
  if (heapKinds.includes(event.kind) !== (event.heap !== undefined)) reject("Invalid heap observation");
  if (event.kind === "heapallocate") {
    const item = HeapAllocateSchema.safeParse(event.heap);
    if (!item.success || item.data.allocationId !== event.id || item.data.address === "0" ||
        !nativeRangeFits(item.data.address, item.data.size) ||
        (item.data.layout && item.data.layout.size !== item.data.size)) reject("Invalid heap allocation");
  } else if (event.kind === "heapfreeattempt") {
    const item = HeapFreeAttemptSchema.safeParse(event.heap);
    if (!item.success || (item.data.reason && (item.data.operation !== "realloc" || item.data.allocationId !== null || item.data.allocator !== null ||
        item.data.provenance !== undefined || item.data.layout))) reject("Invalid heap release attempt");
  } else if (event.kind === "heapfreecomplete" && !HeapFreeCompleteSchema.safeParse(event.heap).success) {
    reject("Invalid heap release completion");
  } else if (event.kind === "heapaccess") {
    const item = HeapAccessSchema.safeParse(event.heap);
    if (!item.success || !nativeRangeFits(item.data.address, item.data.widthBytes)) reject("Invalid heap access attempt");
  }
  const memory = event.memory;
  if (!memory) return;
  if (event.kind !== "valueread" && event.kind !== "valuewrite" && event.kind !== "atomiccompareexchange" && event.kind !== "atomicrmw") reject("Memory access payload requires a read or write");
  if (!nativeRangeFits(memory.address, memory.widthBytes)) reject("Invalid memory address range");
  if (event.value !== null) {
    const bits = BigInt(memory.widthBytes * 8);
    const value = BigInt(event.value);
    // Legacy scalar observations may use signed text; both representations
    // must still fit the recorded instruction width.
    if (value < -(1n << (bits - 1n)) || value >= 1n << bits) reject("Memory value exceeds access width");
  }
  if (memory.order && (memory.atomicity !== "atomic" || (event.kind !== "atomicrmw" && (memory.order === "acq-rel" ||
      (event.kind === "valueread" ? memory.order === "release" : ["acquire", "consume"].includes(memory.order)))))) {
    reject("Invalid memory order for access");
  }
}

function validateAtomicRmw(event: TraceEvent): void {
  if (event.kind !== "atomicrmw") {
    if (event.rmw) reject("Unexpected atomic read-modify-write payload");
    return;
  }
  const operation = event.rmw;
  const memory = event.memory;
  if (!operation || !memory || memory.atomicity !== "atomic" || memory.order !== operation.order ||
      event.value === null || event.value.startsWith("-")) reject("Invalid atomic read-modify-write observation");
  const limit = 1n << BigInt(memory.widthBytes * 8);
  const old = BigInt(event.value);
  const operand = BigInt(operation.operand);
  const result = BigInt(operation.result);
  const expected = operation.operation === "exchange" ? operand
    : operation.operation === "fetch-or" ? (old | operand)
    : (old + operand) % limit;
  if (old >= limit || operand >= limit || result >= limit || result !== expected) {
    reject("Invalid atomic read-modify-write result");
  }
}

function validateCompareExchange(event: TraceEvent): void {
  if (event.kind !== "atomiccompareexchange") {
    if (event.atomic) reject("Unexpected atomic operation payload");
    return;
  }
  const operation = event.atomic;
  const memory = event.memory;
  if (!operation || !memory || memory.atomicity !== "atomic" || memory.order !== undefined ||
      event.value !== operation.observedOld ||
      (operation.success && operation.expectedBefore !== operation.observedOld) ||
      (!operation.weak && !operation.success && operation.expectedBefore === operation.observedOld)) {
    reject("Invalid compare-exchange observation");
  }
  const limit = 1n << BigInt(memory.widthBytes * 8);
  if ([operation.expectedBefore, operation.observedOld, operation.desired].some((value) => BigInt(value) >= limit)) {
    reject("Compare-exchange value exceeds access width");
  }
}

function validateCheckPayload(event: TraceEvent): void {
  if (event.kind !== "check" && (event.expected !== null || event.passed !== null)) reject("Unexpected check payload");
  // Scalar recordings contain equality checks when all three fields are known
  if (event.kind === "check" && event.value !== null && event.expected !== null && event.passed !== null && (event.value === event.expected) !== event.passed) reject("Contradictory equality check");
}

function validateControlPayload(event: TraceEvent): void {
  const status = event.kind === "status" || event.kind === "captureend";
  if (!status && event.status !== null) reject("Unexpected status payload");
  if ((event.kind === "joincomplete") !== (event.joinedThreadId !== null)) reject("Invalid joined thread payload");
}

function validateEventPayload(event: TraceEvent): void {
  validateSitePayload(event);
  validateValuePayload(event);
  validateCheckPayload(event);
  validateControlPayload(event);
}

function validateEventCall(event: TraceEvent, indexes: Indexes): void {
  if (event.callId === null) return;
  const call = indexes.calls.get(event.callId);
  if (!call || call.threadId !== event.threadId) reject("Invalid event call reference");
  const site = event.siteId === null ? null : indexes.sites.get(event.siteId);
  if (site?.callableId && site.callableId !== call.callableId) reject("Event site belongs to a different callable");
}

function validateEventReferences(event: TraceEvent, indexes: Indexes): void {
  if (!indexes.threads.has(event.threadId)) reject("Unknown event thread");
  if (event.siteId !== null) {
    const site = indexes.sites.get(event.siteId);
    if (!site) reject("Unknown event site");
    if (event.barrier) {
      const label = event.kind === "barrierinit" ? "barrier-init" : event.kind === "barrierdestroy" ? "barrier-destroy" : "barrier-wait";
      const rustSite = /^g-r-(pthread|rust)-barrier-[0-9]+$/.test(site.id);
      if (site.language !== (rustSite ? "rust" : "c") ||
          site.label !== label) reject("Invalid barrier source site");
    }
    if (site.checkUnsupported) reject("Unsupported check cannot produce a recorded event");
    if (site.checkEncoding && (event.kind !== "check" || !isInt32CheckOperand(event.value) ||
        !isInt32CheckOperand(event.expected) || event.passed === null)) reject("Invalid signed check observation");
  }
  if (event.barrier && event.siteId === null) reject("Invalid barrier source site");
  // A pointer site and its observed object may have different declarations
  if (event.resourceInstanceId !== null && !indexes.instances.has(event.resourceInstanceId)) reject("Unknown event resource instance");
  if (event.joinedThreadId !== null && (!indexes.threads.has(event.joinedThreadId) || event.joinedThreadId === event.threadId)) reject("Invalid joined thread");
  validateEventCall(event, indexes);
}

export function validateEvents(bundle: TraceBundle, indexes: Indexes): void {
  const coveredKinds = new Set(bundle.coverage.eventKinds);
  if (coveredKinds.size !== bundle.coverage.eventKinds.length) reject("Duplicate coverage kind");
  if (bundle.supervisor.completeness === "complete" && (bundle.calls.some((call) => call.parentKnown === false) ||
      bundle.events.some((event) => event.scopeContext))) reject("Unknown scope context in complete recording");
  // Finish each event before checking the next to preserve the first failure
  for (const event of bundle.events) {
    validateEventPayload(event);
    if (event.runId !== bundle.runId || !coveredKinds.has(event.kind)) reject("Event does not match run or coverage");
    validateEventReferences(event, indexes);
  }
  validateLifetimes(bundle.events, bundle.supervisor.completeness === "complete");
}
