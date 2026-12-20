// Atomic and fence synchronization must bind edges to fence endpoints and fail closed on ambiguity
import { clockPrecedes } from "../../../../src/core/race/native/coherence";
import { runAtomicSyncFixpoint } from "../../../../src/core/race/recorded/runtime/atomic-sync";
import { addEdge } from "../../../../src/core/race/recorded/runtime/clock-graph";
import type { TraceEvent, ValidatedTrace } from "../../../../src/core/trace";

type ProdOp = "store_rel" | "store_rlx" | "fetch_or_rel" | "fetch_add_rlx" | "cas_ok_rel" | "cas_fail_rel";
type FencePos = "none" | "before" | "after";
type ConsOp = "load_acq" | "load_rlx";
type Interference = "none" | "second_rel" | "competing_rlx" | "same_thread_write" | "release_seq_rmw" | "truncated";

let hasInit = true;
let prodOp: ProdOp = "store_rel";
let relFence: FencePos = "none";
let consOp: ConsOp = "load_acq";
let acqFence: FencePos = "none";
let interference: Interference = "none";

export function omitInit() {
  if (hasInit && interference === "none") hasInit = false;
}

export function chooseProdOp(next: "store_rlx" | "fetch_or_rel" | "fetch_add_rlx" | "cas_ok_rel" | "cas_fail_rel") {
  if (prodOp !== "store_rel" || relFence !== "none") return;
  if (interference !== "none" && next !== "store_rlx" && next !== "fetch_or_rel") return;
  prodOp = next;
}

export function chooseRelFence(next: "before" | "after") {
  if (relFence !== "none") return;
  if (next === "after" && (interference !== "none" || (prodOp !== "store_rlx" && prodOp !== "fetch_add_rlx"))) return;
  if (next === "before") {
    if (interference !== "none" && prodOp !== "store_rlx") return;
    if (prodOp === "fetch_or_rel" || prodOp === "cas_ok_rel") return;
  }
  relFence = next;
}

export function chooseLoadRelaxed() {
  if (consOp === "load_acq" && acqFence === "none") {
    consOp = "load_rlx";
    if (interference !== "none") acqFence = "after";
  }
}

export function chooseAcqFence(next: "before" | "after") {
  if (acqFence !== "none" || interference !== "none") return;
  if (next === "before" && consOp !== "load_rlx") return;
  acqFence = next;
}

export function chooseInterference(next: "second_rel" | "competing_rlx" | "same_thread_write" | "release_seq_rmw" | "truncated") {
  if (interference !== "none" || !hasInit) return;
  if (prodOp !== "store_rel" && prodOp !== "store_rlx" && prodOp !== "fetch_or_rel") return;
  if (relFence === "after" || (relFence === "before" && prodOp !== "store_rlx")) return;
  if (consOp === "load_acq" && acqFence !== "none") return;
  if (consOp === "load_rlx" && acqFence !== "after") return;
  interference = next;
}

const ATOMIC_LOC = { address: "4096", widthBytes: 4, phase: "after", atomicity: "atomic" } as const;

export function satisfiesMemoryModel() {
  const orderedEvents: TraceEvent[] = [];
  const seq = new Map<string, number>();
  let order = 0;

  function push(id: string, threadId: string, kind: TraceEvent["kind"], extra: Partial<TraceEvent> = {}) {
    const nextSeq = (seq.get(threadId) ?? 0) + 1;
    seq.set(threadId, nextSeq);
    orderedEvents.push({
      id, runId: "run", threadId, sequence: String(nextSeq), timestampNs: String(++order),
      kind, siteId: "s1", callId: null, resourceInstanceId: null, joinedThreadId: null,
      value: null, expected: null, passed: null, status: null, ...extra,
    });
  }

  if (hasInit) push("init", "t1", "valuewrite", { value: "0", memory: { ...ATOMIC_LOC, order: "relaxed" } });
  push("pre_rel", "t1", "scopeenter");
  if (relFence === "before") push("f_rel", "t1", "atomicfence", { fenceOrder: "release" });
  push("mid_rel", "t1", "scopeenter");

  if (prodOp === "store_rel") {
    push("prod", "t1", "valuewrite", { value: "1", memory: { ...ATOMIC_LOC, order: "release" } });
  } else if (prodOp === "store_rlx") {
    push("prod", "t1", "valuewrite", { value: "1", memory: { ...ATOMIC_LOC, order: "relaxed" } });
  } else if (prodOp === "fetch_or_rel") {
    push("prod", "t1", "atomicrmw", {
      value: "0", memory: { ...ATOMIC_LOC, order: "release" },
      rmw: { operation: "fetch-or", operand: "1", result: "1", order: "release" },
    });
  } else if (prodOp === "fetch_add_rlx") {
    push("prod", "t1", "atomicrmw", {
      value: "0", memory: { ...ATOMIC_LOC, order: "relaxed" },
      rmw: { operation: "fetch-add", operand: "1", result: "1", order: "relaxed" },
    });
  } else if (prodOp === "cas_ok_rel") {
    push("prod", "t1", "atomiccompareexchange", {
      value: "0", memory: { ...ATOMIC_LOC, order: "release" },
      atomic: {
        operation: "compare-exchange", expectedBefore: "0", observedOld: "0", desired: "1",
        success: true, weak: false, successOrder: "release", failureOrder: "relaxed",
      },
    });
  } else {
    push("prod", "t1", "atomiccompareexchange", {
      value: "0", memory: { ...ATOMIC_LOC, order: "relaxed" },
      atomic: {
        operation: "compare-exchange", expectedBefore: "2", observedOld: "0", desired: "1",
        success: false, weak: false, successOrder: "release", failureOrder: "relaxed",
      },
    });
  }
  if (relFence === "after") push("f_rel_after", "t1", "atomicfence", { fenceOrder: "release" });

  push("start_t2", "t2", "threadstart");
  if (interference === "same_thread_write") {
    push("same_w", "t2", "valuewrite", { value: "1", memory: { ...ATOMIC_LOC, order: "relaxed" } });
  }
  if (interference === "release_seq_rmw") {
    push("seq_rmw", "t2", "atomicrmw", {
      value: "1", memory: { ...ATOMIC_LOC, order: "relaxed" },
      rmw: { operation: "fetch-add", operand: "1", result: "2", order: "relaxed" },
    });
  }
  if (acqFence === "before") push("f_acq_before", "t2", "atomicfence", { fenceOrder: "acquire" });
  const readValue = interference === "release_seq_rmw" ? "2" : "1";
  push("cons", "t2", "valueread", {
    value: readValue, memory: { ...ATOMIC_LOC, order: consOp === "load_acq" ? "acquire" : "relaxed" },
  });
  push("mid_acq", "t2", "scopeenter");
  if (acqFence === "after") push("f_acq", "t2", "atomicfence", { fenceOrder: "acquire" });
  push("post_acq", "t2", "scopeenter");

  const hasT3 = interference === "second_rel" || interference === "competing_rlx";
  if (hasT3) {
    push("start_t3", "t3", "threadstart");
    push("comp_w", "t3", "valuewrite", {
      value: "1", memory: { ...ATOMIC_LOC, order: interference === "second_rel" ? "release" : "relaxed" },
    });
  }

  const nodes = new Map<string, { readonly thread: string }>();
  const threadIndex = new Map<string, number>();
  const edges = new Map<string, Set<string>>();
  const lastByThread = new Map<string, string>();
  for (const ev of orderedEvents) {
    if (!threadIndex.has(ev.threadId)) threadIndex.set(ev.threadId, threadIndex.size);
    nodes.set(ev.id, { thread: ev.threadId });
    const prev = lastByThread.get(ev.threadId);
    if (prev) addEdge(edges, prev, ev.id);
    lastByThread.set(ev.threadId, ev.id);
  }
  if (hasInit) {
    addEdge(edges, "init", "start_t2");
    if (hasT3) addEdge(edges, "init", "start_t3");
  }

  const trace = { orderedEvents } as unknown as ValidatedTrace;
  const result = runAtomicSyncFixpoint(trace, nodes, threadIndex, edges, interference === "truncated");

  const prodWrites = prodOp !== "cas_fail_rel";
  const prodReleaseId = !prodWrites
    ? undefined
    : prodOp === "store_rel" || prodOp === "fetch_or_rel" || prodOp === "cas_ok_rel"
      ? "prod"
      : relFence === "before"
        ? "f_rel"
        : undefined;
  const consAcquireId = consOp === "load_acq" ? "cons" : acqFence === "after" ? "f_acq" : undefined;
  const hasAnyFence = relFence !== "none" || acqFence !== "none";

  const expectUnavailable =
    (interference === "truncated" && (hasAnyFence || consAcquireId !== undefined)) ||
    (interference === "release_seq_rmw" && consAcquireId !== undefined && prodReleaseId !== undefined) ||
    (interference === "second_rel" && consAcquireId !== undefined && prodWrites) ||
    (interference === "competing_rlx" && consAcquireId !== undefined && prodReleaseId !== undefined) ||
    (interference === "same_thread_write" && consAcquireId !== undefined && prodReleaseId !== undefined) ||
    (interference === "none" && !hasInit && consAcquireId !== undefined && prodReleaseId !== undefined);

  if (expectUnavailable) return result.kind === "unavailable";
  if (result.kind !== "converged") return false;

  const expectEdge = interference === "none" && hasInit && prodReleaseId !== undefined && consAcquireId !== undefined;
  if (!expectEdge) {
    return result.edges.length === 0 && !clockPrecedes(result.clocks.get("pre_rel")!, result.clocks.get("post_acq")!);
  }

  if (result.edges.length !== 1) return false;
  const [src, dst] = result.edges[0]!;
  if (src !== prodReleaseId || dst !== consAcquireId) return false;

  const clocks = result.clocks;
  const preToPost = clockPrecedes(clocks.get("pre_rel")!, clocks.get("post_acq")!);
  const midRelToPost = clockPrecedes(clocks.get("mid_rel")!, clocks.get("post_acq")!);
  const preToMidAcq = clockPrecedes(clocks.get("pre_rel")!, clocks.get("mid_acq")!);
  return preToPost && midRelToPost === (prodReleaseId === "prod") && preToMidAcq === (consAcquireId === "cons");
}
