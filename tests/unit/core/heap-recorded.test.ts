// What: Tests recorded heap checks, raw-event binding, generation replay, and qualification gates.
// Why: Protects src/core/heap/recorded/* invariants against regressions without external services.
// Expected: Verified heap witnesses emit exact findings and bind controls; forged or incomplete evidence fails closed.

import { describe, expect, test } from "bun:test";
import { matchedNativeHeapEvents } from "../../../src/core/heap/recorded/binding";
import { heapChecks } from "../../../src/core/heap/recorded/checks";
import { recordedHeapOperationCandidates, recordedHeapQualification } from "../../../src/core/heap/recorded/qualification";
import { readRecording } from "../../../src/core/recording/index";
import { replay, visibleEvents } from "../../../src/core/replay/index";
import { reviewRecording, reviewTimeline } from "../../../src/core/review/recording";
import { canonicalSiteMap, sha256, validateTraceValue } from "../../../src/core/trace";
import { heapRecording, heapTrace, reusedHeapTrace } from "../../fixtures/core/heap";
import { setFixtureCPreflight, setFixtureProcessV2 } from "../../fixtures/core/native";
import { digest, event, fixture } from "../../fixtures/core/trace";

describe("Recorded heap checks", () => {
  async function boundHeapTrace(relation?: "join" | "barrier") {
    const bundle = await heapTrace();
    const tid = bundle.threads.find(({ id }) => id === "t1")!.nativeId;
    const allocation = `event-${tid}-7`;
    const attempt = `event-${tid}-8`;
    for (const item of bundle.events) {
      if (["alloc", "free", "use"].includes(item.id) && item.heap && "allocationId" in item.heap) {
        item.heap.allocationId = allocation;
        if (item.id === "alloc") item.id = allocation;
        else if (item.id === "free") item.id = attempt;
      } else if (item.id === "done" && item.heap && "attemptId" in item.heap) {
        item.heap.attemptId = attempt;
      }
    }
    if (relation) {
      const use = bundle.events.find(({ id }) => id === "use")!;
      Object.assign(use, { threadId: "t2", sequence: "6", timestampNs: "970", callId: null });
      for (const item of bundle.events) if (item.threadId === "t1" && BigInt(item.sequence) > 10n) item.sequence = String(BigInt(item.sequence) - 1n);
      if (relation === "join") {
        bundle.events.push(event("before", "t1", "12", "950", "threadend", null, null),
          event("after", "t2", "5", "960", "joincomplete", "s1", null, { joinedThreadId: "t1" }));
      } else {
        bundle.instrumentation.name = "reviewed-native-probes";
        bundle.resourceInstances.push({ id: "instance-counter", resourceId: "counter", address: "8192" });
        const gate = { value: "1", resourceInstanceId: "instance-counter" };
        bundle.events.push(event("before", "t1", "12", "950", "barrierarrive", "s2", null, gate),
          event("after", "t2", "5", "960", "barrierleave", "s2", null, gate));
      }
      bundle.relations.push({ beforeId: "before", afterId: "after", kind: relation });
    }
    const trace = await validateTraceValue(bundle);
    const tids = new Map(bundle.threads.map((item) => [item.id, item.nativeId]));
    const ordered = [...trace.orderedEvents].sort((l, r) => {
      const a = tids.get(l.threadId)!, b = tids.get(r.threadId)!;
      return a !== b ? a.localeCompare(b) : BigInt(l.sequence) < BigInt(r.sequence) ? -1 : 1;
    });
    const rows = ordered.map((item) => {
      const heap = item.kind === "heapallocate" && item.heap && "size" in item.heap
        ? { address: item.heap.address, size: item.heap.size, allocator: item.heap.allocator }
        : item.kind === "heapfreeattempt" && item.heap && "allocator" in item.heap
        ? { address: item.heap.address, allocationSequence: "7", allocator: item.heap.allocator }
        : item.kind === "heapfreecomplete" && item.heap && "attemptId" in item.heap
        ? { attemptSequence: "8" }
        : item.heap && "widthBytes" in item.heap
        ? { address: item.heap.address, allocationSequence: "7", widthBytes: item.heap.widthBytes, mode: item.heap.mode, atomicity: item.heap.atomicity, phase: item.heap.phase }
        : undefined;
      if (relation && item.id === "use" && heap) Object.assign(heap, { allocationThread: tid });
      return { pid: bundle.process.nativeId, tid: tids.get(item.threadId)!, seq: item.sequence, kind: item.kind,
        value: item.joinedThreadId ? tids.get(item.joinedThreadId)! : item.value, site: item.siteId, ...(heap ? { heap } : {}) };
    });
    const channels = { events: { text: rows.map((r) => JSON.stringify(r)).join("\n") + "\n", truncated: false }, native: { text: "", truncated: false } };
    return { trace, rows, channels };
  }

  test("Projects UAF, double-free, and interior-free witnesses and rejects unmapped/mismatched sites", async () => {
    const uafTrace = await validateTraceValue(await heapTrace());
    const uaf = heapChecks(uafTrace)["heap-use-after-free"];
    expect(uaf).toMatchObject({
      status: "finding",
      findings: [{ title: "Use after free", siteIds: ["s1"], detail: { kind: "allocation", generation: "alloc", attemptEventId: "use" } }],
    });
    expect(reviewTimeline(uafTrace).checks.find(({ id }) => id === "heap-use-after-free"))
      .toMatchObject({ status: "incomplete", evaluatedOccurrences: 0, findings: [] });
    expect(heapChecks(await validateTraceValue(await fixture()))).toEqual({});

    const dbl = await heapTrace();
    const second = dbl.events.find(({ id }) => id === "use")!;
    second.kind = "heapfreeattempt"; second.heap = { allocationId: "alloc", address: "4096", allocator: "c-malloc" };
    expect(heapChecks(await validateTraceValue(dbl))["double-free"]?.status).toBe("finding");

    const interior = await heapTrace();
    interior.events.find(({ id }) => id === "free")!.heap = { allocationId: "alloc", address: "4100", allocator: "c-malloc" };
    expect(heapChecks(await validateTraceValue(interior))["invalid-free"]?.findings[0]?.detail).toMatchObject({ reasons: ["interior-pointer"] });

    // Missing original source mapping or mismatched completion site withholds finding
    const unmapped = await heapTrace();
    unmapped.siteMap.find(({ id }) => id === "s1")!.original = null;
    unmapped.instrumentation.siteMapHash = await sha256(canonicalSiteMap(unmapped.siteMap));
    expect(heapChecks(await validateTraceValue(unmapped))["heap-use-after-free"]).toMatchObject({ status: "incomplete", findings: [] });

    const mismatched = await heapTrace();
    const s4 = mismatched.siteMap.find(({ id }) => id === "s4")!;
    s4.original = { sourceId: "source", range: s4.range };
    mismatched.instrumentation.siteMapHash = await sha256(canonicalSiteMap(mismatched.siteMap));
    mismatched.events.find(({ id }) => id === "done")!.siteId = s4.id;
    expect(heapChecks(await validateTraceValue(mismatched))["heap-use-after-free"]).toMatchObject({ status: "incomplete", findings: [] });
  });

  test("Binds raw heap rows, keeps verified truncated prefix, and withholds corrupted/ambiguous rows", async () => {
    const { trace, rows, channels } = await boundHeapTrace();
    expect(heapChecks(trace, channels)["heap-use-after-free"]?.status).toBe("finding");

    // Truncated tail after witness preserves finding; corrupted allocationSequence or early access order withholds
    const partial = structuredClone(channels);
    partial.events.truncated = true; partial.events.text += '{"kind":';
    expect(heapChecks(trace, partial)["heap-use-after-free"]?.status).toBe("finding");

    const corrupted = structuredClone(rows);
    const acc = corrupted.find(({ kind }) => kind === "heapaccess")!;
    if (acc.heap && "allocationSequence" in acc.heap) acc.heap.allocationSequence = "6";
    expect(heapChecks(trace, { ...channels, events: { text: corrupted.map((r) => JSON.stringify(r)).join("\n") + "\n", truncated: false } })["heap-use-after-free"])
      .toMatchObject({ status: "incomplete", findings: [] });

    // Duplicate JSON keys fail closed
    const input = await heapRecording("uaf");
    const lines = input.rawChannels!.events.text.trimEnd().split("\n");
    const idx = lines.findIndex((l) => l.includes('"kind":"heapaccess"'));
    for (const key of ["allocationSequence", "\\u0061llocationSequence"]) {
      const changed = [...lines];
      changed[idx] = changed[idx]!.replace('"allocationSequence":"2"', `"${key}":"0","allocationSequence":"2"`);
      input.rawChannels!.events.text = changed.join("\n") + "\n";
      const found = reviewRecording(await readRecording(JSON.stringify(input))).findings
        .filter((f) => f.kind === "native" && f.checkId === "heap-use-after-free");
      expect(found).toHaveLength(0);
    }
  });

  test("Binds join/barrier sync endpoints, rejects overflow bounds, and isolates replayed generations", async () => {
    for (const relation of ["join", "barrier"] as const) {
      const { trace, rows, channels } = await boundHeapTrace(relation);
      expect(matchedNativeHeapEvents(trace, channels.events.text).has("after"), relation).toBe(true);
      const anchor = rows.find(({ kind }) => kind === (relation === "join" ? "joincomplete" : "barrierleave"))!;
      anchor.value = "99";
      channels.events.text = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
      expect(matchedNativeHeapEvents(trace, channels.events.text).has("after"), relation).toBe(false);
    }

    const overflow = await heapTrace();
    const a = overflow.events.find(({ id }) => id === "alloc")!;
    if (a.heap && "size" in a.heap) { a.heap.address = "18446744073709551608"; a.heap.size = "9"; }
    await expect(validateTraceValue(overflow)).rejects.toThrow(/heap allocation/i);

    const reused = await validateTraceValue(await reusedHeapTrace());
    const state = replay(reused, reused.orderedEvents.length);
    expect(visibleEvents(state, { allocationId: "alloc" }).map(({ id }) => id)).toEqual(["alloc", "free", "done", "use"]);
    expect(visibleEvents(state, { allocationId: "reused" }).map(({ id }) => id)).toEqual(["reused"]);
  });
});

describe("Recorded heap qualification", () => {
  async function read(input: Awaited<ReturnType<typeof heapRecording>>) {
    const rec = await readRecording(JSON.stringify(input));
    if (!rec.native || !rec.timeline) throw new Error("Expected native recording");
    return { timeline: rec.timeline, envelope: rec.native.envelope };
  }
  const ops = async (input: Awaited<ReturnType<typeof heapRecording>>, rule: string) => {
    const { timeline, envelope } = await read(input);
    return recordedHeapOperationCandidates(timeline, envelope)?.operations.filter((o) => o.rule === rule) ?? [];
  };

  test("Binds UAF/double-free/invalid-free controls, ignores runtime IDs, and requires independent process proof", async () => {
    for (const [mode, rule] of [["uaf", "heap-use-after-free"], ["double-free", "double-free"], ["invalid-free", "invalid-free"]] as const) {
      const pos = (await ops(await heapRecording(mode), rule)).find((o) => o.finding);
      const ctrls = await ops(await heapRecording("safe"), rule);
      expect(pos).toBeDefined();
      expect(ctrls.find((c) => c.key === pos!.key)).toMatchObject({ rule, finding: false });
    }
    const { timeline, envelope } = await read(await heapRecording("uaf"));
    expect(recordedHeapQualification(timeline, envelope)).toBeNull();

    // Changing source or C preflight changes the qualification key
    const baseline = (await ops(await heapRecording("safe"), "heap-use-after-free"))[0]!;
    const changed = await heapRecording("safe");
    const orig = changed.timeline.sources.find((s) => s.id === "original")!;
    orig.text += "\n"; orig.sha256 = await digest(orig.text);
    await setFixtureCPreflight(changed);
    await setFixtureProcessV2(changed);
    expect((await ops(changed, "heap-use-after-free"))[0]?.key).not.toBe(baseline.key);
  });

  test("Withholds incomplete, unmapped, unresolved-address, and failed-exit controls", async () => {
    const noMaps = await heapRecording("safe"); noMaps.sourceMaps = [];
    expect(await ops(noMaps, "heap-use-after-free")).toEqual([]);

    const truncated = await heapRecording("uaf"); truncated.rawChannels!.events.truncated = true;
    const { timeline, envelope } = await read(truncated);
    expect(recordedHeapOperationCandidates(timeline, envelope)).toBeNull();

    const failedCtrl = await heapRecording("safe"); failedCtrl.timeline.supervisor.code = "1";
    expect(await ops(failedCtrl, "heap-use-after-free")).toEqual([]);

    // Unresolved release at same address withholds, unrelated address preserves
    expect(await ops(await heapRecording("uaf", "4096"), "heap-use-after-free")).toEqual([]);
    expect((await ops(await heapRecording("uaf", "4104"), "heap-use-after-free")).some((o) => o.finding)).toBe(true);
  });
});
