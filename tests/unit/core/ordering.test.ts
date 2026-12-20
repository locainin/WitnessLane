// What: Tests happens-before barrier ordering (Finds observed barrier cohort, Rejects missing barrier evidence, Rejects changed barrier marker).
// Why: Protects the src/core/ordering/barriers, src/core/trace invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { expect, test } from "bun:test";
import { nativeBarrierCandidates } from "../../../src/core/ordering/barriers";
import type { ValidatedTrace } from "../../../src/core/trace";
import { canonical, digest, event, fixture, open, range } from "../../fixtures/core/trace";

function rawFor(trace: ValidatedTrace): string {
  const tids = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  return trace.bundle.events.map((item) => JSON.stringify({ pid: trace.bundle.process.nativeId, tid: tids.get(item.threadId), seq: item.sequence,
    kind: item.kind, site: item.siteId, ...(item.barrier ? { barrier: item.barrier } : {}) })).join("\n") + "\n";
}

async function history(reenter = false) {
  const bundle = await fixture();
  bundle.siteMap = [
    { id: "init", sourceId: "source", range: range(0, 1), original: null, language: "c", label: "barrier-init", callableId: null, resourceId: null },
    { id: "wait", sourceId: "source", range: range(2, 2), original: null, language: "c", label: "barrier-wait", callableId: null, resourceId: null },
    { id: "destroy", sourceId: "source", range: range(4, 3), original: null, language: "c", label: "barrier-destroy", callableId: null, resourceId: null },
  ];
  bundle.instrumentation.siteMapHash = await digest(canonical(bundle.siteMap));
  bundle.callables = [];
  bundle.calls = [];
  bundle.relations = [];
  bundle.resources = [];
  bundle.resourceInstances = [];
  bundle.coverage.eventKinds = ["threadstart", "threadend", "barrierinit", "barrierarrive", "barrierleave", "barrierdestroy"];
  const barrier = (ordinal: string, participants: string | null, status: string | null) =>
    ({ address: "100", lifetime: "1", ordinal, participants, status });
  bundle.events = [
    event("s1", "t1", "1", "1", "threadstart", null, null),
    event("init", "t1", "2", "2", "barrierinit", "init", null, { barrier: barrier("1", "2", "0") }),
    event("a1", "t1", "3", "3", "barrierarrive", "wait", null, { barrier: barrier("2", null, null) }),
    event("l1", "t1", "4", "6", "barrierleave", "wait", null, { barrier: barrier("5", null, "0") }),
    event("destroy", "t1", "5", "7", "barrierdestroy", "destroy", null, { barrier: barrier("6", null, "0") }),
    event("e1", "t1", "6", "8", "threadend", null, null),
    event("s2", "t2", "1", "1", "threadstart", null, null),
    event("a2", "t2", "2", "4", "barrierarrive", "wait", null, { barrier: barrier("3", null, null) }),
    event("l2", "t2", "3", "5", "barrierleave", "wait", null, { barrier: barrier("4", null, "-1") }),
    event("e2", "t2", "4", "9", "threadend", null, null),
  ];
  if (reenter) {
    // Thread two re-enters while the first thread is still returning from round one
    const at = (id: string) => bundle.events.find((item) => item.id === id)!;
    at("l1").barrier!.ordinal = "6";
    at("destroy").barrier!.ordinal = "10";
    at("destroy").sequence = "7";
    at("e1").sequence = "8";
    at("e2").sequence = "6";
    bundle.events.push(
      event("a3", "t2", "4", "5", "barrierarrive", "wait", null, { barrier: barrier("5", null, null) }),
      event("a4", "t1", "5", "6", "barrierarrive", "wait", null, { barrier: barrier("7", null, null) }),
      event("l3", "t2", "5", "7", "barrierleave", "wait", null, { barrier: barrier("8", null, "0") }),
      event("l4", "t1", "6", "7", "barrierleave", "wait", null, { barrier: barrier("9", null, "-1") }),
    );
  }
  const trace = await open(bundle);
  const channels = { events: { text: rawFor(trace), truncated: false }, native: { text: "", truncated: false } };
  return { trace, channels };
}

test("Finds observed barrier cohort", async () => {
  const { trace, channels } = await history();
  const result = nativeBarrierCandidates(trace, channels);
  expect(result.status).toBe("incomplete");
  expect(result.historyValid).toBe(true);
  expect(result.reason).toContain("call coverage");
  expect(result.candidates).toMatchObject([{ lifetime: "1", participants: 2,
    arrivals: ["a1", "a2"], departures: ["l2", "l1"] }]);
});

test("Rejects missing barrier evidence", async () => {
  const { trace, channels } = await history();
  channels.events.truncated = true;
  expect(nativeBarrierCandidates(trace, channels)).toMatchObject({ status: "incomplete", candidates: [], historyValid: false });
});

test("Rejects changed barrier marker", async () => {
  const { trace, channels } = await history();
  channels.events.text = channels.events.text.replace('"ordinal":"3"', '"ordinal":"9"');
  expect(nativeBarrierCandidates(trace, channels)).toMatchObject({ status: "incomplete", candidates: [] });
});

test("Rejects ambiguous barrier rows", async () => {
  const { trace, channels } = await history();
  expect(nativeBarrierCandidates(trace, channels).historyValid).toBe(true);
  for (const key of ['"ordinal"', '"\\u006frdinal"']) {
    const changed = structuredClone(channels);
    changed.events.text = changed.events.text.replace('"ordinal":"3"', `"ordinal":"9",${key}:"3"`);
    expect(nativeBarrierCandidates(trace, changed)).toMatchObject({ historyValid: false, candidates: [] });
  }
});

test("Rejects foreign process events", async () => {
  const { trace, channels } = await history();
  channels.events.text = channels.events.text.replace(`"pid":"${trace.bundle.process.nativeId}"`, '"pid":"99"');
  expect(nativeBarrierCandidates(trace, channels)).toMatchObject({ status: "incomplete", candidates: [] });
});

test("Rejects duplicate barrier marker", async () => {
  const { trace, channels } = await history();
  const row = trace.bundle.events.find((item) => item.id === "a2");
  if (!row?.barrier) throw new Error("Expected barrier observation");
  const tampered = structuredClone(trace.bundle);
  tampered.events.find((item) => item.id === "a2")!.barrier!.ordinal = "2";
  const altered = await open(tampered);
  channels.events.text = channels.events.text.replace('"ordinal":"3"', '"ordinal":"2"');
  expect(nativeBarrierCandidates(altered, channels)).toMatchObject({ status: "incomplete", candidates: [] });
});

test("Rejects partial lifetime markers", async () => {
  const { trace } = await history();
  const incomplete = structuredClone(trace.bundle);
  delete incomplete.events.find((item) => item.id === "a2")!.barrier!.ordinal;
  await expect(open(incomplete)).rejects.toThrow();
  const noLifetime = structuredClone(trace.bundle);
  delete noLifetime.events.find((item) => item.id === "a2")!.barrier!.lifetime;
  await expect(open(noLifetime)).rejects.toThrow();
  const zero = structuredClone(trace.bundle);
  zero.events.find((item) => item.id === "a2")!.barrier!.lifetime = "0";
  await expect(open(zero)).rejects.toThrow();
});

test("Retains overlapping barrier returns", async () => {
  const { trace, channels } = await history(true);
  expect(nativeBarrierCandidates(trace, channels)).toMatchObject({ status: "incomplete", candidates: [
    { observedRound: 1, arrivals: ["a1", "a2"], departures: ["l2", "l1"] },
    { observedRound: 2, arrivals: ["a3", "a4"], departures: ["l3", "l4"] },
  ] });
});

async function rustRounds() {
  const { trace } = await history(true);
  const bundle = structuredClone(trace.bundle);
  const site = { ...bundle.siteMap[1]!, id: "g-r-rust-barrier-2000001", language: "rust" as const };
  bundle.siteMap = [site];
  bundle.instrumentation.siteMapHash = await digest(canonical(bundle.siteMap));
  // Rust supplies the count on each wait, without a pthread init or destroy
  bundle.events = bundle.events.filter((row) => row.id !== "init" && row.id !== "destroy");
  for (const row of bundle.events) {
    if (row.threadId === "t1" && row.id !== "s1") row.sequence = String(Number(row.sequence) - (row.id === "e1" ? 2 : 1));
    if (!row.barrier) continue;
    row.siteId = site.id;
    delete row.barrier.lifetime;
    row.barrier.ordinal = String(Number(row.barrier.ordinal) - 1);
    if (row.kind === "barrierarrive") row.barrier.participants = "2";
  }
  return bundle;
}

test("Keeps Rust waits separate across overlapping returns", async () => {
  const trace = await open(await rustRounds());
  const channels = { events: { text: rawFor(trace), truncated: false }, native: { text: "", truncated: false } };
  expect(nativeBarrierCandidates(trace, channels)).toMatchObject({ historyValid: true, candidates: [
    { arrivals: ["a1", "a2"], departures: ["l2", "l1"] },
    { arrivals: ["a3", "a4"], departures: ["l3", "l4"] },
  ] });
});

test("Rejects conflicting Rust wait counts, addresses and leaders", async () => {
  for (const change of [{ id: "a2", participants: "3" }, { id: "l1", address: "101" }, { id: "l1", status: "-1" }]) {
    const bundle = await rustRounds();
    const { id, ...fields } = change;
    Object.assign(bundle.events.find((row) => row.id === id)!.barrier!, fields);
    const trace = await open(bundle);
    const channels = { events: { text: rawFor(trace), truncated: false }, native: { text: "", truncated: false } };
    expect(nativeBarrierCandidates(trace, channels)).toMatchObject({ historyValid: false, candidates: [] });
  }
});

test("A later Rust barrier can reuse storage after all returns", async () => {
  const bundle = await rustRounds();
  const at = (id: string) => bundle.events.find((row) => row.id === id)!.barrier!;
  at("l1").ordinal = "4";
  at("a3").ordinal = "5";
  const trace = await open(bundle);
  const channels = { events: { text: rawFor(trace), truncated: false }, native: { text: "", truncated: false } };
  const { candidates } = nativeBarrierCandidates(trace, channels);
  expect(candidates.map((round) => round.lifetime)).toEqual(["rust:1", "rust:5"]);
});

test("Rejects unfinished barrier rounds", async () => {
  const { trace, channels } = await history();
  const tampered = structuredClone(trace.bundle);
  tampered.events.find((item) => item.id === "l1")!.barrier!.ordinal = "6";
  tampered.events.find((item) => item.id === "destroy")!.barrier!.ordinal = "7";
  tampered.events.find((item) => item.id === "e2")!.sequence = "5";
  tampered.events.push(event("a3", "t2", "4", "5", "barrierarrive", "wait", null,
    { barrier: { address: "100", lifetime: "1", ordinal: "5", participants: null, status: null } }));
  const altered = await open(tampered);
  channels.events.text = rawFor(altered);
  expect(nativeBarrierCandidates(altered, channels)).toMatchObject({ status: "incomplete", candidates: [] });
});

test("Rejects re-entry before return", async () => {
  const { trace, channels } = await history(true);
  const bundle = structuredClone(trace.bundle);
  const departure = bundle.events.find((item) => item.id === "l2")!;
  const reentry = bundle.events.find((item) => item.id === "a3")!;
  [departure.barrier!.ordinal, reentry.barrier!.ordinal] = [reentry.barrier!.ordinal, departure.barrier!.ordinal];
  [departure.sequence, reentry.sequence] = [reentry.sequence, departure.sequence];
  const altered = await open(bundle);
  channels.events.text = rawFor(altered);
  expect(nativeBarrierCandidates(altered, channels)).toMatchObject({
    candidates: [], reason: "A thread entered a barrier twice before returning.",
  });
});
