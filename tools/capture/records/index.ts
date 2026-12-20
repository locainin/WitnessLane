// Shared capture record state and raw event normalization

import type { TraceBundle, TraceEvent } from "../../../src/core/trace";
import type { CompilerSite } from "../../../src/core/capture/compiler-inventory";
import { assessProvenanceWire, rawHasProvenance } from "../../../src/core/recording/provenance";
import type { RunResult } from "../supervisor";
import { accept } from "./accept";
import { parseLine, supported, validNumber } from "./raw";

export interface State {
  runId: string;
  sites: Map<string, TraceBundle["siteMap"][number]>;
  threads: Map<string, TraceBundle["threads"][number]>;
  calls: Map<string, TraceBundle["calls"][number]>;
  events: TraceEvent[];
  qualifiedAllocations: Set<string>;
  sequence: Map<string, bigint>;
  scopes: Map<string, { stack: string[]; knownBase: boolean }>;
  started: Set<string>;
  ended: Set<string>;
  reasons: string[];
  statusSeen: boolean;
  recorderFailure: boolean;
  provenanceSeen: boolean;
  provenanceOrderIssue: boolean;
  observationOrders: Map<string, bigint>;
  compilerSites: ReadonlyMap<string, CompilerSite>;
}

export { lockRecorderFailureReason } from "./accept";

export interface CollectionPolicy {
  expectedParticipants?: number | null;
  requireStatus?: boolean;
  inferBarrierRelations?: boolean;
  compilerSites?: ReadonlyMap<string, CompilerSite>;
}

function collectLines(state: State, raw: string, processId: string | null): void {
  const lines = raw.split("\n");
  const tail = lines.pop();
  // A partial tail is reported before any complete records are processed
  if (tail !== "") {
    state.reasons.push("partial raw record");
    if (tail && rawHasProvenance(tail)) state.provenanceSeen = true;
  }
  for (const line of lines) {
    const record = parseLine(line, state);
    if (!record) {
      state.reasons.push("malformed raw record; remaining raw bytes retained");
      break;
    }
    // Check process identity only after the whole wire row is valid
    if (record.pid !== undefined && processId !== null && record.pid !== processId) {
      state.reasons.push("unexpected native process");
      continue;
    }
    // Provenance needs a rising observation order for each thread
    const order = record.observationOrder;
    if (record.pid === undefined || processId === null || !validNumber(order) || order === "0" ||
        BigInt(order) <= (state.observationOrders.get(record.tid) ?? 0n)) {
      state.provenanceOrderIssue = true;
    } else state.observationOrders.set(record.tid, BigInt(order));
    if (!accept(state, record)) break;
  }
}

function noteLimits(state: State, result: RunResult): void {
  if (result.rawTruncated) state.reasons.push(result.processBoundaryMarker?.observed
    ? "raw output incomplete after a process boundary" : "raw output limit reached");
  if (result.stdoutTruncated || result.stderrTruncated) state.reasons.push("process output limit reached");
  if (result.execution.termination === "timeout" || result.execution.termination === "unknown") state.reasons.push("process outcome incomplete");
}

function noteParticipants(state: State, policy: CollectionPolicy): void {
  if (policy.expectedParticipants === null && [...state.threads.keys()].some((id) => !state.started.has(id))) state.reasons.push("thread start missing");
  const expected = policy.expectedParticipants === undefined ? 2 : policy.expectedParticipants;
  if (state.started.size === 0 || (expected !== null && state.started.size !== expected)) state.reasons.push("expected native participants not fully observed");
}

function noteLifetimes(state: State, policy: CollectionPolicy): void {
  if ((policy.requireStatus ?? true) && !state.statusSeen) state.reasons.push("recorder status missing");
  if ([...state.scopes.values()].some((scope) => scope.stack.length)) state.reasons.push("unfinished operation scopes");
  if ([...state.started].some((id) => !state.ended.has(id))) state.reasons.push("thread end missing");
  noteParticipants(state, policy);
}

function finish(state: State, result: RunResult, policy: CollectionPolicy): string | null {
  noteLimits(state, result);
  noteLifetimes(state, policy);
  return state.reasons.length ? [...new Set(state.reasons)].join("; ") : null;
}

function relations(events: TraceEvent[], inferBarrierRelations: boolean): TraceBundle["relations"] {
  const edges: TraceBundle["relations"] = [];
  const arrivals = events.filter((event) => event.kind === "barrierarrive");
  const leaves = events.filter((event) => event.kind === "barrierleave");
  // The reviewed barrier probe supplies the instance and generation
  if (inferBarrierRelations) {
    for (const arrival of arrivals) for (const leave of leaves) {
      if (arrival.resourceInstanceId !== null && arrival.value !== null &&
          arrival.resourceInstanceId === leave.resourceInstanceId && arrival.value === leave.value) {
        edges.push({ beforeId: arrival.id, afterId: leave.id, kind: "barrier" });
      }
    }
  }
  for (const join of events.filter((event) => event.kind === "joincomplete")) {
    const end = events.find((event) => event.kind === "threadend" && event.threadId === join.joinedThreadId);
    if (end) edges.push({ beforeId: end.id, afterId: join.id, kind: "join" });
  }
  return edges;
}

export function collectRecords(runId: string, sites: Map<string, TraceBundle["siteMap"][number]>, result: RunResult, policy: CollectionPolicy = {}) {
  const state: State = { runId, sites, threads: new Map(), calls: new Map(), events: [], qualifiedAllocations: new Set(), sequence: new Map(), scopes: new Map(), started: new Set(), ended: new Set(), reasons: [], statusSeen: false, recorderFailure: false, provenanceSeen: false, provenanceOrderIssue: false, observationOrders: new Map(),
    compilerSites: policy.compilerSites ?? new Map() };
  if (result.processBoundaryMarker?.observed) state.reasons.push("process boundary observed; application events withheld");
  else collectLines(state, result.raw, result.execution.pid);
  if (state.provenanceSeen && state.provenanceOrderIssue) state.reasons.push("provenance observation order is missing or invalid");
  const reason = finish(state, result, policy);
  const provenance = assessProvenanceWire(state.events, [...state.threads.values()], state.provenanceSeen, reason);
  return {
    coverage: { eventKinds: supported.filter((kind) => kind === "atomicfence" ?
      [...sites.keys()].some((id) => /^g-[cr]-fence-\d+$/.test(id)) : kind === "atomiccompareexchange" ?
      [...sites.keys()].some((id) => /^g-[cr]-casaddr[128]?-\d+$/.test(id)) : kind === "atomicrmw" ?
      [...sites.keys()].some((id) => /^g-[cr]-rmwaddr[128]?-\d+$/.test(id)) : kind === "comparison" ?
      [...sites.keys()].some((id) => /^g-[cr]-comparison-\d+$/.test(id)) : kind === "callsite" ?
      [...sites.keys()].some((id) => /^g-[cr]-(?:callsite|module-load|indirect-call)-\d+$/.test(id)) : kind === "heapallocate" ?
      [...sites.keys()].some((id) => /^g-[cr]-heap-alloc-\d+$/.test(id) || id === "wl-wrap-heap-alloc") : kind === "heapaccess" ?
      [...sites.keys()].some((id) => /^g-[cr]-heap-access-\d+$/.test(id) || id === "wl-wrap-heap-access") : kind === "heapfreeattempt" || kind === "heapfreecomplete" ?
      [...sites.keys()].some((id) => /^g-[cr]-heap-free-\d+$/.test(id) || id === "wl-wrap-heap-free") : kind === "provenance" ? state.provenanceSeen : true), notes: policy.inferBarrierRelations === false
      ? "Syntax-selected observations are incomplete and barrier generations are not established"
      : "Reviewed sites only; these observations are not all executed instructions or a total memory order" },
    threads: [...state.threads.values()], calls: [...state.calls.values()], events: state.events,
    relations: relations(state.events, policy.inferBarrierRelations ?? true), reason, provenance,
    recorderFailure: state.recorderFailure,
  };
}
