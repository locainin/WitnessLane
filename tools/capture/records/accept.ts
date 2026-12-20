// Checks thread order, scopes and compiler-backed observations
// Accepts records only after their context can be tracked

import { decodeCheckOperand } from "../../../src/core/evidence/check-sites";
import { heapAllocationThread, heapSequence } from "../../../src/core/heap/native-records";
import { normalize, recordIds } from "./event";
import type { RawRecord } from "./raw";
import type { State } from "./index";

// Status extra identifies a fatal lock-recorder stop, not a target abort
const lockRecorderFailure = "6290493236964639049";
export const lockRecorderFailureReason = "lock recorder failed; capture stopped";
function validOrder(state: State, raw: RawRecord, ids: ReturnType<typeof recordIds>): boolean {
  const previous = state.sequence.get(ids.thread) ?? 0n;
  const seq = BigInt(raw.seq);
  if (seq <= previous || state.ended.has(ids.thread) || (raw.kind === "threadstart" && state.started.has(ids.thread))) {
    state.reasons.push("native sequence or thread lifetime reused");
    return false;
  }
  if (seq !== previous + 1n) {
    state.reasons.push("thread sequence gap");
    state.scopes.set(ids.thread, { stack: [], knownBase: false });
  }
  state.sequence.set(ids.thread, seq);
  if (raw.kind === "threadstart") state.started.add(ids.thread);
  if (raw.kind === "threadend") state.ended.add(ids.thread);
  return true;
}

function scopeCall(state: State, raw: RawRecord, ids: ReturnType<typeof recordIds>): string | null {
  const site = state.sites.get(raw.site);
  const context = state.scopes.get(ids.thread) ?? { stack: [], knownBase: true };
  state.scopes.set(ids.thread, context);
  const top = context.stack.at(-1) ?? null;
  if (raw.kind === "scopeenter" && ids.call && site?.callableId && !state.calls.has(ids.call)) {
    // A fresh entry can start a fragment, but cannot restore missing ancestry
    const parentKnown = top !== null ? ids.parent === top : context.knownBase && ids.parent === null;
    if (!parentKnown) {
      if (top !== null || context.knownBase) state.reasons.push("scope context lost");
      context.stack.length = 0;
      context.knownBase = false;
    }
    state.calls.set(ids.call, { id: ids.call, callableId: site.callableId, threadId: ids.thread,
      parentId: parentKnown ? ids.parent : null, ...(parentKnown ? {} : { parentKnown: false as const }) });
    context.stack.push(ids.call);
    return ids.call;
  }
  const currentKnown = top !== null || context.knownBase;
  const matches = currentKnown && ids.call === top &&
    (!ids.call || !site?.callableId || state.calls.get(ids.call)?.callableId === site.callableId);
  if (raw.kind !== "scopeenter" && matches &&
      (!(raw.kind === "scopeexit" || raw.kind === "scopeabort") || ids.call !== null)) {
    if (raw.kind === "scopeexit" || raw.kind === "scopeabort") context.stack.pop();
    return ids.call;
  }
  // Never assign a raw scope ID when the transition that made it current is missing
  if (currentKnown) state.reasons.push("scope context lost");
  context.stack.length = 0;
  context.knownBase = false;
  return null;
}

export function accept(state: State, raw: RawRecord): boolean {
  const site = state.sites.get(raw.site);
  // Heap observations must agree with their compiler site and allocation identity
  if (raw.heap) {
    const compiler = state.compilerSites.get(raw.site);
    const token = heapSequence(raw.heap);
    const allocationThread = heapAllocationThread(raw.heap);
    const foreign = allocationThread !== undefined && allocationThread !== raw.tid;
    const isWrapHeap = (raw.site === "wl-wrap-heap-alloc" && raw.kind === "heapallocate") ||
      (raw.site === "wl-wrap-heap-free" && (raw.kind === "heapfreeattempt" || raw.kind === "heapfreecomplete")) ||
      (raw.site === "wl-wrap-heap-access" && raw.kind === "heapaccess");
    const isRuntimeUafAccess = raw.heap.kind === "heapaccess" && compiler !== undefined &&
      (compiler.kind === "valueread" || compiler.kind === "valuewrite" ||
        compiler.kind === "atomicrmw" || compiler.kind === "atomiccompareexchange");
    const expected = raw.kind === "heapallocate" ? "heapallocate" : raw.kind === "heapaccess" ? "heapaccess" : "heapfree";
    const orderInvalid = allocationThread === raw.tid ||
      (foreign ? !state.qualifiedAllocations.has(`event-${allocationThread}-${token}`) :
        !!(token && token !== "0" && BigInt(token) >= BigInt(raw.seq)));
    if (orderInvalid) {
      state.reasons.push("invalid heap observation or compiler site");
      return false;
    }
    if (!isWrapHeap && !isRuntimeUafAccess && (!compiler || compiler.kind !== expected ||
        ((raw.heap.kind === "heapallocate" || raw.heap.kind === "heapfreeattempt") &&
          (compiler.kind === "heapallocate" || compiler.kind === "heapfree") &&
          raw.heap.payload.allocator !== null && raw.heap.payload.allocator !== compiler.allocator) ||
        (raw.heap.kind === "heapfreeattempt" && (compiler.kind !== "heapfree" ||
          raw.heap.payload.provenance !== compiler.provenance)) ||
        (raw.heap.kind === "heapaccess" && (compiler.kind !== "heapaccess" ||
          compiler.widthBytes !== raw.heap.payload.widthBytes || compiler.operation !== raw.heap.payload.mode ||
          raw.heap.payload.atomicity !== (compiler.atomic ? "atomic" : "non-atomic"))))) {
      state.reasons.push("invalid heap observation or compiler site");
      return false;
    }
  }
  // Check compiler-provided details before advancing thread state
  if (raw.kind === "atomicfence" &&
      (state.compilerSites.get(raw.site)?.kind !== "atomicfence" || raw.value !== "0" || raw.extra !== "0")) {
    state.reasons.push("invalid compiler fence");
    return false;
  }
  if (raw.kind === "callsite") {
    const compiler = state.compilerSites.get(raw.site);
    if (!compiler || (compiler.kind !== "callsite" && compiler.kind !== "module-load" && compiler.kind !== "indirect-call") ||
        (compiler.kind === "indirect-call" && raw.extra !== "0") ||
        (compiler.kind === "module-load" && !((raw.extra === "0" && (compiler.operation === "dlmopen" || raw.value === "0")) ||
          (raw.extra === "1" && (raw.value === "0" || raw.value === "1"))))) {
      state.reasons.push("invalid compiler callsite");
      return false;
    }
  }
  if (raw.kind === "comparison") {
    const compiler = state.compilerSites.get(raw.site);
    if (!compiler || compiler.kind !== "comparison" || !raw.comparison ||
        compiler.widthBytes !== raw.comparison.widthBytes || compiler.predicate !== raw.comparison.predicate) {
      state.reasons.push("invalid compiler comparison");
      return false;
    }
  }
  if (raw.kind === "check" && site?.checkEncoding) {
    const value = decodeCheckOperand(raw.value, site.checkEncoding);
    const extra = decodeCheckOperand(raw.extra, site.checkEncoding);
    if (value === null || extra === null) {
      state.reasons.push("invalid signed check operands");
      return false;
    }
    raw = { ...raw, value, extra };
  }
  const ids = recordIds(raw);
  if (!site || !validOrder(state, raw, ids)) {
    state.reasons.push("invalid raw record or scope; remaining raw bytes retained");
    return false;
  }
  const call = scopeCall(state, raw, ids);
  const context = state.scopes.get(ids.thread)!;
  const unknown = call === null && !context.knownBase;
  state.threads.set(ids.thread, { id: ids.thread, nativeId: raw.tid });
  // A fatal recorder stop is distinct from a dropped-record count
  if (raw.kind === "status") {
    state.statusSeen = true;
    if (raw.value !== "0" && raw.extra === lockRecorderFailure) {
      state.recorderFailure = true;
      state.reasons.push(lockRecorderFailureReason);
    } else if (raw.value !== "0") state.reasons.push("recorder reported dropped records");
  }
  const event = normalize(state, raw, ids, call, unknown);
  state.events.push(event);
  if (event.kind === "heapallocate" && event.heap && "size" in event.heap &&
      (event.heap.allocator === "c-malloc" || event.heap.allocator === "rust-global"))
    state.qualifiedAllocations.add(event.id);
  return true;
}

