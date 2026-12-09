// What: Tests replay authority, qualification cache, prefix replay, value changes, evidence queries, and persistent focus.
// Why: Protects src/core/replay/* invariants against regressions without external services.
// Expected: Replay slices, value deltas, focus navigation, and cache invalidations match exact contracts; invalid inputs fail closed.

import { describe, expect, test } from "bun:test";
import { readRecording, validateRecording } from "../../../src/core/recording/index";
import type { DetectorFrame } from "../../../src/core/recording/native";
import { nextCrossing, replay, visibleEvents } from "../../../src/core/replay/index";
import { addressRangeForObservation, authoredFrame, correlateReportedAccess, memoryObservation, memorySpanMatcher, raceNeighborhood } from "../../../src/core/replay/evidence-query";
import { createFocus, focusHistory, matchesFocus, nextAccess, nextInvocation, previousAccess } from "../../../src/core/replay/focus";
import { replayQualificationCacheInputs } from "../../../src/core/replay/qualification-cache";
import { nextObservedValueChange, observedValueChanges } from "../../../src/core/replay/value-changes";
import { TraceError, type TraceEvent, validateTrace, validateTraceValue } from "../../../src/core/trace";
import { traceIndex } from "../../../src/core/trace/indexing";
import { freezeSnapshot } from "../../../src/core/trace/snapshot";
import { contextRecording, setFixtureCPreflight, setFixtureProcessV2 } from "../../fixtures/core/native";
import { canonical, completeFixture, digest, event, fixture, open, range, unmatchedReturnFixture } from "../../fixtures/core/trace";

describe("Replay authority and qualification cache", () => {
  async function nativeTrace() {
    const { trace: fix } = await contextRecording();
    fix.envelope.timeline.origin = "native-recording";
    await setFixtureCPreflight(fix.envelope);
    await setFixtureProcessV2(fix.envelope);
    const rec = await readRecording(JSON.stringify(fix.envelope));
    return rec.native!;
  }

  test("Keeps imported replay unqualified and invalidates mutable or replaced cache inputs", async () => {
    const native = await nativeTrace();
    const state = replay(native, native.orderedEvents.length);
    expect(state.evidenceQualified).toBe(false);
    expect(state.findings).toEqual([{ eventId: "e10", actual: "1", expected: "2", qualification: "process-unproved" }]);

    // Mutable nested marker is not cacheable until deeply frozen
    const marker = { version: 1 as const, observed: false };
    const env = Object.freeze({ ...native.envelope, processBoundaryMarker: marker });
    const mutTrace = Object.freeze({ ...native, envelope: env });
    expect(replayQualificationCacheInputs(mutTrace).cacheable).toBe(false);
    freezeSnapshot(env);
    expect(replayQualificationCacheInputs(mutTrace).cacheable).toBe(true);

    // Getter-replaced envelope or trace claims invalidate cached inputs
    let current = native.envelope;
    let loss = false;
    const dynamic = Object.freeze({ ...native, get envelope() { return current; }, get hasRepresentedEvidenceLoss() { return loss; } });
    const initial = replayQualificationCacheInputs(dynamic);
    expect(initial.cacheable).toBe(true);
    expect(replayQualificationCacheInputs(dynamic, initial)).toBe(initial);
    loss = true;
    expect(replayQualificationCacheInputs(dynamic, initial)).not.toBe(initial);
    loss = false;
    const nextEnv = { ...native.envelope, processBoundaryMarker: { version: 1 as const, observed: true } };
    freezeSnapshot(nextEnv);
    current = nextEnv;
    expect(replayQualificationCacheInputs(dynamic, initial)).not.toBe(initial);

    // Timeline-only traces are cacheable without native evidence
    const plain = await validateTraceValue(native.bundle);
    const plainCache = replayQualificationCacheInputs(plain);
    expect(plainCache).toMatchObject({ evidence: undefined, cacheable: true });
    expect(replayQualificationCacheInputs(plain, plainCache)).toBe(plainCache);
  });
});

describe("Prefix replay and value changes", () => {
  test("Replays deterministic order, crossings, visibility filters, and completeness on gaps/aborts", async () => {
    const trace = await open(await fixture());
    const ids = trace.orderedEvents.map((i) => i.id);
    expect(ids.indexOf("e5")).toBeLessThan(ids.indexOf("e4"));
    expect(replay(trace, ids.indexOf("e10")).findings).toEqual([]);

    const end = replay(trace, ids.length);
    expect(visibleEvents(end, { threadId: "t1" }).every((i) => i.threadId === "t1")).toBe(true);
    expect(visibleEvents(end, { resourceInstanceId: "r1" }).map((i) => i.id)).toEqual(["e5", "e4", "e9", "e10"]);
    expect(visibleEvents(end, { callTreeId: "c1" }).map((i) => i.id)).toEqual(["e2", "e5", "e6", "e7", "e8"]);

    const first = nextCrossing(replay(trace, 0));
    expect(first).toMatchObject({ eventId: "e2", from: "c", to: "rust", kind: "entry" });
    expect(nextCrossing(replay(trace, first!.cursor))).toMatchObject({ eventId: "e6", from: "rust", to: "c", kind: "entry" });
    const unmatched = await open(await unmatchedReturnFixture());
    expect(nextCrossing(replay(unmatched, unmatched.orderedEvents.findIndex((i) => i.id === "e2") + 1))).toBeNull();

    // Completeness degrades on memory drops, sequence gaps, or aborted scopes
    const complete = await completeFixture();
    expect(replay(await open(complete), complete.events.length).completeness).toBe("complete");
    complete.coverage.memory = { status: "enabled", instrumentedSites: 1, droppedEvents: 1 };
    expect(replay(await open(complete), 0).completeness).toBe("incomplete");

    const aborted = await fixture();
    aborted.events = aborted.events.filter((i) => i.id !== "e8");
    aborted.events.find((i) => i.id === "e11")!.kind = "scopeabort";
    aborted.supervisor.completeness = "incomplete";
    const abState = replay(await open(aborted), aborted.events.length);
    expect(abState.scopes.find((s) => s.id === "c1")?.status).toBe("incomplete");
    expect(abState.scopes.find((s) => s.id === "c0")).toMatchObject({ status: "incomplete", endEventId: "e11" });
    await expect(validateTrace("{")).rejects.toBeInstanceOf(TraceError);
  });

  test("Tracks observed value changes across 64-bit values, bit equivalence, RMW, and sequence gaps", async () => {
    const memory = { address: "4096", widthBytes: 8 as const, phase: "after" as const };
    const reads = async (before: string, after: string) => {
      const b = await fixture();
      Object.assign(b.events.find((i) => i.id === "e4")!, { value: before, memory });
      Object.assign(b.events.find((i) => i.id === "e9")!, { kind: "valueread", value: after, memory });
      return b;
    };

    const trace = await open(await reads("9007199254740993", "9007199254740994"));
    const change = nextObservedValueChange(trace, 0)!;
    expect([change.beforeEventId, change.afterEventId, change.beforeValue, change.afterValue])
      .toEqual(["e4", "e9", "9007199254740993", "9007199254740994"]);
    expect(observedValueChanges(trace, change.afterCursor - 1).total).toBe(0);
    expect(observedValueChanges(trace, change.afterCursor).total).toBe(1);

    // Equivalent two's-complement bits stay equal; distinct address/width separate
    const eqTrace = await open(await reads("-1", "18446744073709551615"));
    expect(observedValueChanges(eqTrace, eqTrace.orderedEvents.length).total).toBe(0);
    const diffAddr = await reads("17", "19");
    diffAddr.events.find((i) => i.id === "e9")!.memory = { ...memory, address: "4104" };
    const diffTrace = await open(diffAddr);
    expect(observedValueChanges(diffTrace, diffTrace.orderedEvents.length).total).toBe(0);

    // Sequence gap stays explicit in value changes
    const gapped = await reads("17", "19");
    gapped.events.find((i) => i.id === "e9")!.sequence = "4";
    gapped.events.find((i) => i.id === "e12")!.sequence = "5";
    gapped.supervisor.completeness = "incomplete";
    const gapTrace = await open(gapped);
    const gappedRes = observedValueChanges(gapTrace, gapTrace.orderedEvents.length);
    expect(gappedRes.captureIncomplete).toBe(true);
    expect(gappedRes.changes[0]).toMatchObject({ beforeValue: "17", afterValue: "19", localSequenceGap: true });
  });
});

describe("Evidence query and replay focus", () => {
  test("Correlates reported accesses, projects authored frames, and matches address ranges", async () => {
    const bundle = await fixture();
    bundle.coverage.memory = { status: "enabled", instrumentedSites: 1 };
    const e4 = bundle.events.find((e) => e.id === "e4")!;
    e4.memory = { address: "4608", widthBytes: 8, phase: "after" };
    const access = { id: "rep", mode: "read" as const, size: 8, address: "0x1200", atomic: false, threadId: "T17",
      nativeThreadId: bundle.threads[1]!.nativeId, frames: [{ sourceId: "source", file: "fixture.c", function: "worker", line: 2, column: 1, range: range(2, 2) }] };
    const trace = await open(bundle);
    expect(correlateReportedAccess(trace, bundle.runId, access)).toMatchObject({ kind: "candidates", events: [{ id: "e4" }] });
    expect(correlateReportedAccess(trace, bundle.runId, { ...access, address: "0x1201" })).toEqual({ kind: "no-match" });
    expect(correlateReportedAccess(trace, "other-run", access)).toMatchObject({ kind: "unavailable" });

    // Detector race neighborhood & legacy memoryObservation
    const nativeRec = await validateRecording(await Bun.file("tests/fixtures/recordings/rust-race-replay.json").text());
    if (nativeRec.kind !== "native") throw new Error("Expected native");
    const report = nativeRec.trace.reports.find((r) => r.kind === "data-race")!;
    expect(raceNeighborhood(report)).toMatchObject({ occurrence: "unresolved", accesses: [expect.any(Object), expect.any(Object)] });
    expect(memoryObservation({ ...e4, memory: undefined })).toEqual({ kind: "read", value: e4.value, span: null, instanceId: e4.resourceInstanceId });

    // Authored frame mapping & address range / overlap matcher
    const src = { id: "original", text: "fn f() {\n    call();\n}\n", sha256: "" };
    const gen = { id: "rust", text: "probe();\n" + src.text, sha256: "" };
    const frame: DetectorFrame = { sourceId: "rust", file: "s.rs", function: "f", line: 3, column: 5, range: { start: 18, end: 29, startLine: 3, endLine: 3 } };
    expect(authoredFrame({ sources: [src, gen] }, frame, [{ sourceId: "rust", spans: [{ originalStart: 0, generatedStart: 9, length: src.text.length }] }]))
      .toMatchObject({ sourceId: "original", range: { startLine: 2 } });

    const ptr: TraceEvent = event("p1", "t1", "1", "10", "pointervalue", "s2", "c1", { value: "4096" });
    expect(addressRangeForObservation(ptr)).toEqual({ start: "0x1000", endExclusive: "0x1001" });
    expect(addressRangeForObservation({ ...ptr, value: "0" })).toBeNull();
    const matches = memorySpanMatcher({ start: "0x12", endExclusive: "0x16" });
    expect(matches({ ...e4, memory: { address: "16", widthBytes: 4, phase: "after" } })).toBe(true);
    expect(matches({ ...e4, memory: { address: "14", widthBytes: 4, phase: "after" } })).toBe(false);
    expect(() => memorySpanMatcher({ start: "0xffffffffffffffff", endExclusive: "0x10000000000000001" })).toThrow(RangeError);
  });

  test("Navigates persistent instance, resource, callable, and call-tree focus with bounds checks", async () => {
    const bundle = await fixture();
    bundle.resources.push({ id: "parameter", name: "pointer", sourceId: "source", range: range(2, 2) });
    bundle.siteMap[1]!.resourceId = "parameter";
    bundle.events.find((i) => i.id === "e9")!.resourceInstanceId = null;
    bundle.instrumentation.siteMapHash = await digest(canonical(bundle.siteMap));
    const trace = await open(bundle);
    const index = traceIndex(trace);

    const inst = createFocus(index, { kind: "instance", instanceId: "r1" });
    expect(nextAccess(index, inst, 0)).toMatchObject({ cursor: 4, event: { id: "e5" } });
    expect(previousAccess(index, inst, 5)?.event.id).toBe("e5");
    expect(focusHistory(index, inst, trace.orderedEvents.length).map((i) => i.id)).toEqual(["e5", "e4", "e10"]);
    expect(() => focusHistory(index, inst, -1)).toThrow(RangeError);

    const param = createFocus(index, { kind: "resource", resourceId: "parameter", instanceId: null });
    expect(matchesFocus(index, param, index.eventsById.get("e9")!)).toBe(true);
    expect(matchesFocus(index, inst, index.eventsById.get("e9")!)).toBe(false);

    const allWorker = createFocus(index, { kind: "callable", callableId: "worker", callId: null });
    const tree = createFocus(index, { kind: "call", callId: "c1" });
    expect(nextInvocation(index, allWorker, 0)?.event.id).toBe("e3");
    expect(matchesFocus(index, tree, index.eventsById.get("e6")!)).toBe(true);
    expect(matchesFocus(index, tree, index.eventsById.get("e4")!)).toBe(false);
    expect(() => createFocus(index, { kind: "call", callId: "unknown" })).toThrow(RangeError);
  });
});
