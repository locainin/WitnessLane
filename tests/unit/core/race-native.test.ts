// What: Tests native data-race analysis, atomic coherence, synchronization ordering, and pair selection.
// Why: Protects src/core/race/native/{analyze,coherence,model,order,pairs} invariants without external services.
// Expected: Concurrent conflicting accesses produce exact findings; synchronized, atomic-only, or malformed histories behave accurately.

import { describe, expect, test } from "bun:test";
import { analyzeNativeRaces } from "../../../src/core/race/native/analyze";
import type { NativeAccess, NativeRaceInput } from "../../../src/core/race/native/model";
import { forEachRacePair, racePairOverlap } from "../../../src/core/race/native/pairs";

describe("Native race analysis", () => {
  const access = (id: string, thread: string, sequence: string, address = "100", width = 4): NativeAccess => ({
    kind: "access", id, thread, sequence, address, width, storage: "allocation-1", mode: "write",
    atomicity: "non-atomic", order: null, readFrom: null, site: `site-${id}`,
  });

  const history = (): NativeRaceInput => ({
    runId: "run-1", processInstance: "process-1", rootThread: "root",
    coverage: { memory: true, synchronization: true, storage: true, threads: true, atomics: true },
    events: [
      { kind: "thread-start", id: "start-root", thread: "root", sequence: "1" },
      { kind: "thread-create", id: "create", thread: "root", sequence: "2", target: "worker", success: true },
      access("left", "root", "3"),
      { kind: "thread-end", id: "end-root", thread: "root", sequence: "4" },
      { kind: "thread-start", id: "start-worker", thread: "worker", sequence: "1" },
      access("right", "worker", "2", "102"),
      { kind: "thread-end", id: "end-worker", thread: "worker", sequence: "3" },
    ],
  });

  test("Finds overlapping writes, counts evaluated pairs, preserves 64-bit addresses, and ignores input order", () => {
    const input = history();
    const res = analyzeNativeRaces(input);
    expect(res).toMatchObject({
      status: "findings", evaluatedPairs: 1,
      findings: [{ engine: "witnesslane-native-reference", firstEventId: "left", secondEventId: "right", overlapStart: "102", overlapEnd: "104" }],
    });
    const reversed = history();
    reversed.events.reverse();
    expect(analyzeNativeRaces(reversed)).toEqual(res);

    const hi = history();
    hi.events[2] = access("left", "root", "3", "18446744073709551612", 4);
    hi.events[5] = access("right", "worker", "2", "18446744073709551614", 2);
    expect(analyzeNativeRaces(hi).findings[0]).toMatchObject({ overlapStart: "18446744073709551614", overlapEnd: "18446744073709551616" });

    // Joined threads produce no-witness with 1 evaluated pair
    const joined = history();
    joined.events[2] = { kind: "thread-join", id: "join", thread: "root", sequence: "3", target: "worker", success: true };
    joined.events.splice(3, 0, access("left", "root", "4"));
    joined.events[4] = { kind: "thread-end", id: "end-root", thread: "root", sequence: "5" };
    expect(analyzeNativeRaces(joined)).toMatchObject({ status: "no-witness", evaluatedPairs: 1 });
  });

  test.each<[string, (input: NativeRaceInput) => void, "findings" | "no-witness" | "incomplete" | "invalid"]>([
    ["distinct storage", (i) => { i.events[5] = { ...access("right", "worker", "2", "102"), storage: "allocation-2" }; }, "no-witness"],
    ["adjacent ranges", (i) => { i.events[5] = access("right", "worker", "2", "104"); }, "no-witness"],
    ["read-read pair", (i) => { i.events[2] = { ...access("left", "root", "3"), mode: "read" }; i.events[5] = { ...access("right", "worker", "2"), mode: "read" }; }, "no-witness"],
    ["atomic-atomic pair", (i) => {
      i.events[2] = { ...access("left", "root", "3"), atomicity: "atomic", order: "relaxed" };
      i.events[5] = { ...access("right", "worker", "2"), atomicity: "atomic", order: "relaxed" };
    }, "no-witness"],
    ["mixed atomicity", (i) => { i.events[5] = { ...access("right", "worker", "2"), atomicity: "atomic", order: "relaxed" }; }, "findings"],
    ["thread-create ordering", (i) => {
      i.events[1] = access("left", "root", "2");
      i.events[2] = { kind: "thread-create", id: "create", thread: "root", sequence: "3", target: "worker", success: true };
    }, "no-witness"],
    ["missing coverage", (i) => { i.coverage.synchronization = false; }, "incomplete"],
    ["missing storage", (i) => { i.events[5] = { ...access("right", "worker", "2"), storage: null }; }, "incomplete"],
    ["sequence gap", (i) => { i.events[5] = access("right", "worker", "3"); i.events[6] = { kind: "thread-end", id: "end-worker", thread: "worker", sequence: "4" }; }, "incomplete"],
    ["duplicate event id", (i) => { i.events[5] = access("left", "worker", "2"); }, "invalid"],
    ["address overflow", (i) => { i.events[5] = access("right", "worker", "2", "18446744073709551615", 2); }, "invalid"],
    ["mixed-width overlapping atomics", (i) => {
      i.events[2] = { ...access("left", "root", "3", "104", 8), atomicity: "atomic", order: "relaxed" };
      i.events[5] = { ...access("right", "worker", "2", "108", 4), atomicity: "atomic", order: "relaxed" };
    }, "incomplete"],
    ["duplicate RMW predecessor", (i) => {
      i.events[2] = { ...access("left", "root", "3"), atomicity: "atomic", mode: "read-write", order: "relaxed", readFrom: "initial" };
      i.events[5] = { ...access("right", "worker", "2"), atomicity: "atomic", mode: "read-write", order: "relaxed", readFrom: "initial" };
    }, "incomplete"],
  ])("Conflict rule: %s", (_name, mutate, expected) => {
    const input = history();
    mutate(input);
    const res = analyzeNativeRaces(input);
    expect(res.status).toBe(expected);
    if (expected !== "findings") expect(res.findings).toEqual([]);
  });

  test("Honors mutex handoff, barrier generations, and atomic release-acquire / SC coherence", () => {
    // Mutex handoff orders writes; missing predecessor token fails closed
    const mtx = history();
    mtx.events = [
      { kind: "thread-start", id: "s1", thread: "root", sequence: "1" },
      { kind: "thread-create", id: "c", thread: "root", sequence: "2", target: "worker", success: true },
      { kind: "mutex-acquire", id: "la", thread: "root", sequence: "3", mutex: "m", predecessor: null, success: true },
      access("left", "root", "4"),
      { kind: "mutex-release", id: "ua", thread: "root", sequence: "5", mutex: "m", token: "tok1", success: true },
      { kind: "thread-end", id: "e1", thread: "root", sequence: "6" },
      { kind: "thread-start", id: "s2", thread: "worker", sequence: "1" },
      { kind: "mutex-acquire", id: "lb", thread: "worker", sequence: "2", mutex: "m", predecessor: "tok1", success: true },
      access("right", "worker", "3"),
      { kind: "mutex-release", id: "ub", thread: "worker", sequence: "4", mutex: "m", token: "tok2", success: true },
      { kind: "thread-end", id: "e2", thread: "worker", sequence: "5" },
    ];
    expect(analyzeNativeRaces(mtx).status).toBe("no-witness");
    if (mtx.events[7]?.kind === "mutex-acquire") mtx.events[7].predecessor = "missing";
    expect(analyzeNativeRaces(mtx).status).toBe("incomplete");

    // Barrier orders across generation while keeping peers unordered on each side
    const bar = history();
    bar.events = [
      { kind: "thread-start", id: "s1", thread: "root", sequence: "1" },
      { kind: "thread-create", id: "c", thread: "root", sequence: "2", target: "worker", success: true },
      access("b1", "root", "3", "10"), access("o1", "root", "4", "100"),
      { kind: "barrier-arrive", id: "ba1", thread: "root", sequence: "5", barrier: "b", generation: "1", participants: 2 },
      { kind: "barrier-leave", id: "bl1", thread: "root", sequence: "6", barrier: "b", generation: "1", success: true },
      { kind: "thread-end", id: "e1", thread: "root", sequence: "7" },
      { kind: "thread-start", id: "s2", thread: "worker", sequence: "1" },
      access("b2", "worker", "2", "10"),
      { kind: "barrier-arrive", id: "ba2", thread: "worker", sequence: "3", barrier: "b", generation: "1", participants: 2 },
      { kind: "barrier-leave", id: "bl2", thread: "worker", sequence: "4", barrier: "b", generation: "1", success: true },
      access("o2", "worker", "5", "100"),
      { kind: "thread-end", id: "e2", thread: "worker", sequence: "6" },
    ];
    expect(analyzeNativeRaces(bar).findings.map((f) => [f.firstEventId, f.secondEventId])).toEqual([["b1", "b2"]]);

    // Release-acquire orders via readFrom; impossible SC cycle is rejected
    const ra = history();
    ra.events = [
      { kind: "thread-start", id: "s1", thread: "root", sequence: "1" },
      { kind: "thread-create", id: "c", thread: "root", sequence: "2", target: "worker", success: true },
      access("left", "root", "3"),
      { ...access("rel", "root", "4", "200"), atomicity: "atomic", order: "release" },
      { kind: "thread-end", id: "e1", thread: "root", sequence: "5" },
      { kind: "thread-start", id: "s2", thread: "worker", sequence: "1" },
      { ...access("acq", "worker", "2", "200"), atomicity: "atomic", mode: "read", order: "acquire", readFrom: "rel" },
      access("right", "worker", "3"),
      { kind: "thread-end", id: "e2", thread: "worker", sequence: "4" },
    ];
    expect(analyzeNativeRaces(ra).status).toBe("no-witness");
    if (ra.events[6]?.kind === "access") ra.events[6].readFrom = "initial";
    expect(analyzeNativeRaces(ra).status).toBe("findings");

    const sc = history();
    sc.events = [
      { kind: "thread-start", id: "s1", thread: "root", sequence: "1" },
      { kind: "thread-create", id: "c", thread: "root", sequence: "2", target: "worker", success: true },
      { ...access("sx", "root", "3", "100"), atomicity: "atomic", order: "seq-cst" },
      { ...access("ly", "root", "4", "200"), atomicity: "atomic", mode: "read", order: "seq-cst", readFrom: "initial" },
      { kind: "thread-end", id: "e1", thread: "root", sequence: "5" },
      { kind: "thread-start", id: "s2", thread: "worker", sequence: "1" },
      { ...access("sy", "worker", "2", "200"), atomicity: "atomic", order: "seq-cst" },
      { ...access("lx", "worker", "3", "100"), atomicity: "atomic", mode: "read", order: "seq-cst", readFrom: "initial" },
      { kind: "thread-end", id: "e2", thread: "worker", sequence: "4" },
    ];
    expect(analyzeNativeRaces(sc).status).toBe("incomplete");
    if (sc.events[3]?.kind === "access") sc.events[3].readFrom = "sy";
    expect(analyzeNativeRaces(sc).status).toBe("no-witness");
  });

  test("Enforces finding pair bound and deterministic pair iteration", () => {
    const bounded = history();
    bounded.events = [bounded.events[0]!, bounded.events[1]!];
    for (let i = 0; i < 34; i++) bounded.events.push(access(`a-${i}`, "root", String(i + 3)));
    bounded.events.push({ kind: "thread-end", id: "end-root", thread: "root", sequence: "37" });
    bounded.events.push({ kind: "thread-start", id: "start-worker", thread: "worker", sequence: "1" });
    for (let i = 0; i < 34; i++) bounded.events.push(access(`b-${i}`, "worker", String(i + 2)));
    bounded.events.push({ kind: "thread-end", id: "end-worker", thread: "worker", sequence: "36" });
    const res = analyzeNativeRaces(bounded);
    expect(res).toMatchObject({ status: "incomplete", reason: expect.stringContaining("bound") });
    expect(res.findings).toHaveLength(1024);

    // racePairOverlap & forEachRacePair deterministic order
    const left = access("left", "a", "1", "100", 4);
    const right: NativeAccess = { ...left, id: "right", thread: "b", address: "102", mode: "read" };
    expect(racePairOverlap(left, right)).toEqual({ start: 102n, end: 104n });
    expect(racePairOverlap(left, { ...right, thread: "a" })).toBeNull();
    expect(racePairOverlap({ ...left, mode: "read" }, right)).toBeNull();

    const pairs: string[] = [];
    expect(forEachRacePair([right, left], (a, b) => { pairs.push(`${a.id}:${b.id}`); return true; })).toBe(true);
    expect(pairs).toEqual(["left:right"]);
  });
});
