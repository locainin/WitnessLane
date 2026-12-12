// What: Tests finding loop, scene picture, and replay position (Finding loop, Finding picture, Finding position).
// Why: Protects the src/core/heap/recorded/checks, src/core/journal/records, src/core/mutex/native/misuse, and src/web/finding invariants against regressions.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { beforeAll, describe, expect, test } from "bun:test";
import { heapChecks } from "../../../src/core/heap/recorded/checks";
import { decodeNativeJournal } from "../../../src/core/journal/records";
import { analyzeMutexJournal } from "../../../src/core/mutex/native/misuse";
import { readRecording } from "../../../src/core/recording/index";
import { finding } from "../../../src/core/review/check-registry";
import { type ValidatedTrace } from "../../../src/core/trace";
import { traceIndex } from "../../../src/core/trace/indexing";
import { nativeFindingLoop, timelineFindingLoop } from "../../../src/web/finding/loop";
import { nativeFindingPicture } from "../../../src/web/finding/picture";
import { type FindingTarget, journalFindingContexts, sameFinding } from "../../../src/web/finding/position";
import { crossThreadHeapTrace, heapTrace, reusedHeapTrace } from "../../fixtures/core/heap";
import { contextRecording, type RawNativeRow } from "../../fixtures/core/native";
import { canonical, digest, event, journalFindingRecording, open, readFixtureTrace } from "../../fixtures/core/trace";

describe("Finding loop & picture", () => {
  let trace!: ValidatedTrace;
  beforeAll(async () => { trace = await readFixtureTrace("tests/fixtures/recordings/c-host.json"); });

  test("Computes check and witness replay loops and marks missing or cross-thread context", () => {
    const checkIdx = trace.orderedEvents.findIndex((e) => e.kind === "check" && e.passed === false);
    expect(timelineFindingLoop(trace, checkIdx + 1)).toEqual({ start: 1, end: 35 });
    expect(timelineFindingLoop(trace, 0)).toBeNull();

    const first = trace.orderedEvents[4]!;
    const later = trace.orderedEvents[16]!;
    expect(nativeFindingLoop(trace, [later.id, first.id])).toEqual({ start: 4, end: 17 });
    expect(nativeFindingLoop(trace, [first.id, "missing"])).toBeNull();

    const scene = nativeFindingPicture(trace, finding("invalid-free", "alloc", "Invalid release", [first.id, later.id]), () => {});
    expect(scene?.replayPosition?.cursor).toBe(17);
    expect(scene?.lanes.flatMap((l) => l.operations)).toHaveLength(2);

    const partial = nativeFindingPicture(trace, finding("invalid-free", "alloc", "Invalid release", [first.id, "missing"]), () => {});
    expect(partial?.note).toContain("1 supporting event is unavailable");
    expect(nativeFindingPicture(trace, finding("invalid-free", "alloc", "Invalid release", []), () => {})).toBeNull();

    const r1 = trace.orderedEvents.find((e) => e.kind === "valueread")!;
    const r2 = trace.orderedEvents.find((e) => e.threadId !== r1.threadId && e.kind === "valueread")!;
    expect(nativeFindingPicture(trace, finding("invalid-free", "alloc", "Evidence", [r1.id, r2.id]), () => {})?.note)
      .toContain("Replay order alone does not establish cross-thread ordering");
  });

  test("Shows heap allocation roles, anchors attempt, handles missing attempt, and distinguishes double/invalid free", async () => {
    const heap = await open(await heapTrace());
    const uaf = finding("heap-use-after-free", "heap", "Use after free", ["alloc", "free", "done", "use"], {
      detail: { kind: "allocation", generation: "alloc", address: "4096", allocationEventId: "alloc",
        releaseEventId: "free", attemptEventId: "use", reasons: ["released-allocation"] },
    });
    const scene = nativeFindingPicture(heap, uaf, () => {});
    expect(scene).toMatchObject({ object: "Allocation generation alloc", address: "0x1000 to 0x1008 (exclusive)", value: "8 bytes · Release completed" });
    const labels = scene?.lanes.flatMap((l) => l.operations).map((o) => typeof o === "string" ? o : o.label) ?? [];
    expect(labels).toContain("Access after release · Heap access attempt");

    const cross = await crossThreadHeapTrace();
    const crossTrace = await open(cross);
    expect(nativeFindingPicture(crossTrace, uaf, () => {})?.replayPosition?.cursor).toBe(traceIndex(crossTrace).eventPositions.get("use"));

    cross.events = cross.events.filter((item) => item.id !== "use");
    expect(nativeFindingPicture(await open(cross), uaf, () => {})?.replayPosition).toBeUndefined();

    const dbl = await heapTrace();
    const attempt = dbl.events.find((e) => e.id === "use")!;
    attempt.kind = "heapfreeattempt";
    attempt.heap = { allocationId: "alloc", address: "4096", allocator: "c-malloc" };
    const dblScene = nativeFindingPicture(await open(dbl), finding("double-free", "heap", "Double free", ["alloc", "free", "done", "use"], {
      detail: { kind: "allocation", generation: "alloc", address: "4096", allocationEventId: "alloc",
        releaseEventId: "free", attemptEventId: "use", reasons: ["repeated-release"] },
    }), () => {});
    expect(dblScene?.lanes.flatMap((l) => l.operations).map((o) => typeof o === "string" ? o : o.label))
      .toContain("Second release attempt · Heap release attempt");
  });

  test("Separates reused generation, rejects unproven reuse, and keeps source links", async () => {
    const uaf = finding("heap-use-after-free", "heap", "Use after free", ["alloc", "free", "done", "use"], {
      detail: { kind: "allocation", generation: "alloc", address: "4096", allocationEventId: "alloc",
        releaseEventId: "free", attemptEventId: "use", reasons: ["released-allocation"] },
    });
    const selected: string[] = [];
    const scene = nativeFindingPicture(await open(await reusedHeapTrace()), uaf, (e) => selected.push(e.id));
    expect(scene?.relatedObjects).toHaveLength(1);
    expect(scene?.relatedObjects?.[0]?.object).toBe("Same-address allocation · generation reused");
    scene?.relatedObjects?.[0]?.select();
    expect(selected).toEqual(["reused"]);

    const unrelated = await reusedHeapTrace();
    const reuse = unrelated.events.find((e) => e.id === "reused")!;
    if (reuse.heap && "size" in reuse.heap) reuse.heap.address = "8192";
    expect(nativeFindingPicture(await open(unrelated), uaf, () => {})?.relatedObjects ?? []).toHaveLength(0);

    const partial = await heapTrace();
    for (const item of partial.events) if (item.threadId === "t1" && BigInt(item.sequence) >= 8n) item.sequence = String(BigInt(item.sequence) + 1n);
    partial.events.push(event("unresolved-reuse", "t1", "8", "801", "heapallocate", "s1", "c0", {
      heap: { allocationId: "unresolved-reuse", address: "4096", size: "8", allocator: "c-malloc" },
    }));
    const hTrace = await open(partial);
    const witness = heapChecks(hTrace)["heap-use-after-free"]?.findings[0]!;
    const op = nativeFindingPicture(hTrace, witness, () => {})?.lanes.flatMap((l) => l.operations)
      .find((o) => typeof o !== "string" && o.eventId === "use");
    expect(typeof op !== "string" && op?.location).toMatch(/^Original line /);
  });
});

describe("Finding position", () => {
  const witness = finding("invalid-mutex-operation", "mutex", "Mutex operation", [], { detail: {
    kind: "mutex", instance: "1", mode: "pthread-normal", address: "512", tid: "2", operationSite: "s1",
    creationSite: "g-c-pthread-1000001", statusCode: "0", sequence: "4",
  } });
  const context = (trace: Awaited<ReturnType<typeof contextRecording>>["trace"], item = witness) =>
    journalFindingContexts(trace, trace.envelope, [item]).get(item.id) ?? null;

  test("Matches finding target identities", () => {
    const native = { kind: "native", finding: finding("invalid-free", "same-id", "First", ["e5"]), position: 4 } as const;
    for (const [left, right, expected] of [
      [{ kind: "report", index: 1 }, { kind: "report", index: 1, cycleIndex: 0 }, true],
      [{ kind: "report", index: 1 }, { kind: "report", index: 1, cycleIndex: 1 }, false],
      [{ kind: "retained", index: 2 }, { kind: "retained", index: 2, qualification: "process-unproved" }, true],
      [{ kind: "event", position: 4 }, { kind: "event", position: 5 }, false],
      [native, { ...native, position: 9, finding: { ...native.finding, title: "Updated" } }, true],
      [native, { ...native, finding: { ...native.finding, checkId: "double-free" } }, false],
    ] as [FindingTarget, FindingTarget, boolean][]) {
      expect(sameFinding(left, right)).toBe(expected);
    }
  });

  test("Resolves following, preceding, multi-finding, truncated, and post-destroy journal contexts", async () => {
    const { trace, channels } = await contextRecording();
    expect(context(trace)).toEqual({ position: traceIndex(trace).eventPositions.get("e9")!, tid: "2", relation: "after" });

    const events: RawNativeRow[] = channels.events.text.trimEnd().split("\n").map((l) => JSON.parse(l));
    const journal: RawNativeRow[] = channels.native.text.trimEnd().split("\n").map((l) => JSON.parse(l));
    for (const r of events) if (r.tid === "2" && Number(r.seq) >= 3) r.observationOrder = String(Number(r.seq) + 2);
    for (const r of journal) if (r.tid === "2" && Number(r.seq) >= 3) r.observationOrder = String(Number(r.seq) + 4);
    channels.events.text = events.map((r) => JSON.stringify(r)).join("\n") + "\n";
    channels.native.text = journal.map((r) => JSON.stringify(r)).join("\n") + "\n";
    expect(context(trace)).toEqual({ position: traceIndex(trace).eventPositions.get("e12")!, tid: "2", relation: "before" });

    const rec = await readRecording(JSON.stringify(await journalFindingRecording()));
    const findings = ["2", "4"].map((sequence) => finding("invalid-mutex-operation", `journal-${sequence}`, "Rejected unlock", [], { detail: {
      kind: "mutex", instance: "1", mode: "pthread-errorcheck", address: "512", tid: "2", operationSite: "s1",
      creationSite: "g-c-pthread-1000001", statusCode: "1", sequence,
    } }));
    const contexts = journalFindingContexts(rec.timeline!, rec.native!.envelope, findings);
    expect(findings.map((f) => contexts.get(f.id)?.position)).toEqual([
      traceIndex(rec.timeline!).eventPositions.get("e4"), traceIndex(rec.timeline!).eventPositions.get("e9"),
    ]);

    const { trace: dTrace, channels: dChan } = await contextRecording();
    const dRows = dChan.native.text.trimEnd().split("\n").map((l) => JSON.parse(l));
    dChan.native.text = [dRows[0], { ...dRows[1], kind: "lock-destroyed" }, { ...dRows[2], kind: "lock-request" }]
      .map((r) => JSON.stringify(r)).join("\n") + "\n";
    const dEv = dChan.events.text.trimEnd().split("\n").map((l) => JSON.parse(l));
    for (const r of dEv) if (r.tid === "2" && Number(r.seq) >= 3) r.observationOrder = String(Number(r.seq) + 2);
    dChan.events.text = dEv.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const decoded = decodeNativeJournal(dChan.native.text, new Set(dTrace.bundle.siteMap.map((s) => s.id)), false);
    const [item] = analyzeMutexJournal(decoded, { pid: "77", closedLifetimes: new Set(["s1"]) }).findings;
    expect(item?.subtype).toBe("operation-after-destroy");
    const target = finding(item!.checkId, item!.id, item!.title, [], { detail: {
      kind: "mutex", instance: item!.lockId, mode: item!.mode, address: item!.address, tid: item!.tid,
      operationSite: item!.operationSite, creationSite: item!.creationSite, statusCode: item!.statusCode, sequence: item!.sequence,
    } });
    expect(context(dTrace, target)).toEqual({ position: traceIndex(dTrace).eventPositions.get("e4")!, tid: "2", relation: "after" });
  });

  test("Binds signed check values and withholds unbound, tampered, or mismatched contexts", async () => {
    const { bundle, trace: original, channels } = await contextRecording();
    const site = bundle.siteMap.find((i) => i.id === "s4")!;
    site.checkKind = "equality"; site.checkEncoding = "int32";
    bundle.instrumentation.siteMapHash = await digest(canonical(bundle.siteMap));
    const ev = bundle.events.find((i) => i.id === "e9")!;
    delete ev.memory;
    Object.assign(ev, { kind: "check", siteId: "s4", callId: null, value: "-1", expected: "-1", passed: true });
    const rows = channels.events.text.trimEnd().split("\n").map((l) => JSON.parse(l));
    const row = rows.find((i) => i.tid === "2" && i.seq === ev.sequence);
    Object.assign(row, { kind: "check", site: "s4", value: "4294967295" });
    channels.events.text = rows.map((i) => JSON.stringify(i)).join("\n") + "\n";
    const signedTrace = { ...await open(bundle), envelope: { ...original.envelope, timeline: bundle } };
    expect(context(signedTrace)).toEqual({ position: traceIndex(signedTrace).eventPositions.get("e9")!, tid: "2", relation: "after" });
    row.value = "4294967294";
    channels.events.text = rows.map((i) => JSON.stringify(i)).join("\n") + "\n";
    expect(context(signedTrace)).toBeNull();

    for (const damage of ["missing-channels", "foreign-process", "missing-order", "different-mode", "duplicate-order"] as const) {
      const { trace, channels: ch } = await contextRecording();
      if (damage === "missing-channels") delete trace.envelope.rawChannels;
      if (damage === "foreign-process") ch.events.text = ch.events.text.replace('"pid":"77"', '"pid":"78"');
      if (damage === "missing-order") ch.native.text = ch.native.text.replace('"observationOrder":"6"', '"observationOrder":"9"');
      if (damage === "duplicate-order") ch.native.text = ch.native.text.replace('"observationOrder":"6"', '"observationOrder":"7"');
      const item = damage === "different-mode" && witness.detail?.kind === "mutex"
        ? { ...witness, detail: { ...witness.detail, mode: "pthread-recursive" as const } } : witness;
      expect(context(trace, item), damage).toBeNull();
    }
  });
});
