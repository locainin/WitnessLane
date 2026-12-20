// Barrier candidate validation must match round membership across pthread and borrowed Rust lifetimes
import { z } from "zod";
import { nativeBarrierCandidates } from "../../../../src/core/ordering/barriers";
import type { RawCaptureChannels } from "../../../../src/core/recording/native";
import type { TraceEvent, ValidatedTrace } from "../../../../src/core/trace";
import { event } from "../../../fixtures/core/trace";

export const barrier = z.strictObject({
  mode: z.enum(["pthread", "rust"]),
  scenario: z.enum([
    "one", "two_sequential", "two_overlapped", "two_unsealed",
    "reuse_after", "reuse_live", "three_thread_out_of_order",
  ]),
  serial: z.enum(["unique", "none", "duplicate"]),
  fault: z.enum(["none", "missing_leave", "site_mismatch", "ordinal_gap", "raw_mismatch"]),
});

interface EventDraft {
  id: string;
  threadId: string;
  kind: TraceEvent["kind"];
  siteId: string | null;
  barrier?: NonNullable<TraceEvent["barrier"]>;
}

function buildTrace(drafts: EventDraft[], threadIds: string[], tamperRaw: boolean) {
  const threads = threadIds.map((id, index) => ({ id, nativeId: String(101 + index) }));
  const seq = new Map<string, number>();
  let order = 0;
  const events: TraceEvent[] = [];

  const push = (d: EventDraft) => {
    const nextSeq = (seq.get(d.threadId) ?? 0) + 1;
    seq.set(d.threadId, nextSeq);
    events.push(event(d.id, d.threadId, String(nextSeq), String(++order), d.kind, d.siteId, null,
      d.barrier ? { barrier: d.barrier } : {}));
  };

  for (const id of threadIds) push({ id: `start_${id}`, threadId: id, kind: "threadstart", siteId: null });
  for (const d of drafts) push(d);
  for (const id of threadIds) push({ id: `end_${id}`, threadId: id, kind: "threadend", siteId: null });

  const tids = new Map(threads.map((t) => [t.id, t.nativeId]));
  const rawLines = events.map((ev, index) => {
    const rawBarrier = ev.barrier && tamperRaw && index === threadIds.length
      ? { ...ev.barrier, address: "999" }
      : ev.barrier;
    return JSON.stringify({
      pid: "100",
      tid: tids.get(ev.threadId),
      seq: ev.sequence,
      kind: ev.kind,
      site: ev.siteId,
      ...(rawBarrier ? { barrier: rawBarrier } : {}),
    });
  });

  const trace = {
    bundle: {
      process: { nativeId: "100" },
      supervisor: { completeness: "complete" },
      threads,
      events,
    },
    orderedEvents: events,
    hasRepresentedEvidenceLoss: false,
  } as unknown as ValidatedTrace;
  const channels: RawCaptureChannels = {
    events: { text: rawLines.join("\n") + "\n", truncated: false },
    native: { text: "", truncated: false },
  };
  return { trace, channels };
}

export function checkBarrier({ mode, scenario, serial, fault }: z.infer<typeof barrier>) {
  const isRust = mode === "rust";
  const threadIds = scenario === "two_unsealed" || scenario === "three_thread_out_of_order"
    ? ["t1", "t2", "t3"] : ["t1", "t2"];
  let ordinal = 0;
  const nextOrd = (gap = false) => String(ordinal += gap ? 2 : 1);
  const r1StatusA = serial === "none" ? "0" : "-1";
  const r1StatusB = serial === "duplicate" ? "-1" : "0";
  const drafts: EventDraft[] = [];

  const bInit = (id: string, threadId: string, lifetime: string, participants = "2") => {
    drafts.push({
      id, threadId, kind: "barrierinit", siteId: "init",
      barrier: { address: "100", lifetime, ordinal: nextOrd(), participants, status: "0" },
    });
  };
  const bArrive = (id: string, threadId: string, lifetime: string | null, participants: string | null = isRust ? "2" : null, gap = false) => {
    drafts.push({
      id, threadId, kind: "barrierarrive", siteId: "wait",
      barrier: { address: "100", ...(lifetime ? { lifetime } : {}), ordinal: nextOrd(gap), participants, status: null },
    });
  };
  const bLeave = (id: string, threadId: string, lifetime: string | null, status: string, siteId = "wait") => {
    drafts.push({
      id, threadId, kind: "barrierleave", siteId,
      barrier: { address: "100", ...(lifetime ? { lifetime } : {}), ordinal: nextOrd(), participants: null, status },
    });
  };
  const bDestroy = (id: string, threadId: string, lifetime: string) => {
    drafts.push({
      id, threadId, kind: "barrierdestroy", siteId: "destroy",
      barrier: { address: "100", lifetime, ordinal: nextOrd(), participants: null, status: "0" },
    });
  };

  const life1 = isRust ? null : "1";
  if (!isRust) bInit("init1", "t1", "1");

  if (scenario === "one") {
    bArrive("a1", "t1", life1);
    bArrive("a2", "t2", life1, isRust ? "2" : null, fault === "ordinal_gap");
    bLeave("l1", "t1", life1, r1StatusA, fault === "site_mismatch" ? "other" : "wait");
    if (fault !== "missing_leave") bLeave("l2", "t2", life1, r1StatusB);
    if (!isRust) bDestroy("d1", "t1", "1");
  } else if (scenario === "two_sequential" || scenario === "reuse_after") {
    bArrive("a1", "t1", life1);
    bArrive("a2", "t2", life1);
    bLeave("l1", "t1", life1, r1StatusA);
    bLeave("l2", "t2", life1, r1StatusB);
    const life2 = isRust ? null : scenario === "reuse_after" ? "2" : "1";
    if (!isRust && scenario === "reuse_after") {
      bDestroy("d1", "t1", "1");
      bInit("init2", "t1", "2");
    }
    bArrive("a3", "t1", life2);
    bArrive("a4", "t2", life2);
    bLeave("l3", "t1", life2, "-1");
    bLeave("l4", "t2", life2, "0");
    if (!isRust) bDestroy("d2", "t1", life2!);
  } else if (scenario === "two_overlapped") {
    // Thread t2 leaves round 1 and enters round 2 before t1 returns from round 1
    bArrive("a1", "t1", life1);
    bArrive("a2", "t2", life1);
    bLeave("l2", "t2", life1, r1StatusB);
    bArrive("a3", "t2", life1, isRust ? "2" : null, fault === "ordinal_gap");
    bLeave("l1", "t1", life1, r1StatusA, fault === "site_mismatch" ? "other" : "wait");
    bArrive("a4", "t1", life1);
    bLeave("l3", "t2", life1, "0");
    if (fault !== "missing_leave") bLeave("l4", "t1", life1, "-1");
    if (!isRust) bDestroy("d1", "t1", "1");
  } else if (scenario === "two_unsealed") {
    // Third thread arrives before either round-1 participant departs
    bArrive("a1", "t1", life1);
    bArrive("a2", "t2", life1);
    bArrive("a3", "t3", life1);
    bLeave("l1", "t1", life1, r1StatusA);
    bLeave("l2", "t2", life1, r1StatusB);
  } else if (scenario === "reuse_live") {
    bArrive("a1", "t1", life1);
    if (!isRust) {
      // Second pthread barrier initialized on the same live address before destroy
      bInit("init2", "t2", "2");
      bArrive("a2", "t2", life1);
      bLeave("l1", "t1", life1, r1StatusA);
      bLeave("l2", "t2", life1, r1StatusB);
      bDestroy("d1", "t1", "1");
    } else {
      // Borrowed Rust wait at the same live address with a contradictory participant count
      bArrive("a2", "t2", null, "3");
      bLeave("l1", "t1", null, r1StatusA);
      bLeave("l2", "t2", null, r1StatusB);
    }
  } else {
    // Three threads on a 2-participant barrier where round 2 completes before round 1's slow participant departs
    bArrive("a1", "t1", life1);
    bArrive("a2", "t2", life1);
    bLeave("l2", "t2", life1, r1StatusB);
    bArrive("a3", "t3", life1);
    bArrive("a4", "t2", life1);
    bLeave("l3", "t3", life1, "-1");
    bLeave("l4", "t2", life1, "0");
    bLeave("l1", "t1", life1, r1StatusA);
    if (!isRust) bDestroy("d1", "t1", "1");
  }

  const { trace, channels } = buildTrace(drafts, threadIds, fault === "raw_mismatch");
  const result = nativeBarrierCandidates(trace, channels);

  const expectValid = serial === "unique" && fault === "none" && scenario !== "two_unsealed" && scenario !== "reuse_live";
  if (result.status !== "incomplete") return false;
  if (result.historyValid !== expectValid) return false;
  if (!expectValid) return result.candidates.length === 0;

  if (scenario === "one") {
    return result.candidates.length === 1 &&
      result.candidates[0]!.observedRound === 1 &&
      result.candidates[0]!.arrivals.join(",") === "a1,a2" &&
      result.candidates[0]!.departures.join(",") === "l1,l2";
  }

  if (result.candidates.length !== 2) return false;
  const [first, second] = result.candidates;
  if (scenario === "two_overlapped") {
    return first!.lifetime === second!.lifetime &&
      first!.observedRound === 1 && second!.observedRound === 2 &&
      first!.arrivals.join(",") === "a1,a2" && first!.departures.join(",") === "l2,l1" &&
      second!.arrivals.join(",") === "a3,a4" && second!.departures.join(",") === "l3,l4";
  }
  if (scenario === "three_thread_out_of_order") {
    // Round 2 finishes before round 1's slow thread leaves, keeping each round's exact membership
    return first!.lifetime === second!.lifetime &&
      first!.observedRound === 2 && second!.observedRound === 1 &&
      first!.arrivals.join(",") === "a3,a4" && first!.departures.join(",") === "l3,l4" &&
      second!.arrivals.join(",") === "a1,a2" && second!.departures.join(",") === "l2,l1";
  }
  if (scenario === "two_sequential") {
    const expectedSecondRound = isRust ? 1 : 2;
    const sameLifetime = first!.lifetime === second!.lifetime;
    return sameLifetime === !isRust &&
      first!.observedRound === 1 && second!.observedRound === expectedSecondRound &&
      first!.arrivals.join(",") === "a1,a2" && second!.arrivals.join(",") === "a3,a4";
  }
  // reuse_after
  return first!.lifetime !== second!.lifetime &&
    first!.observedRound === 1 && second!.observedRound === 1 &&
    first!.arrivals.join(",") === "a1,a2" && second!.arrivals.join(",") === "a3,a4";
}
