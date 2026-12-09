// What: Tests indirect calls, native access lock contexts, TSan parsing, atomics, barriers, and diagnostic boundary contracts.
// Why: Protects src/core/evidence/* and recording evidence integrity invariants without external services.
// Expected: Valid evidence reconstructs exact contexts/reports; ambiguous, malformed, or boundary-violating inputs fail closed.

import { describe, expect, test } from "bun:test";
import { validIndirectCallRaw } from "../../../src/core/evidence/indirect-calls";
import { accessLockContexts, nativeAccessEvidence } from "../../../src/core/evidence/native-access-context";
import { parseTsanReport, splitTsanReports } from "../../../src/core/evidence/tsan-report";
import { readRecording, validateRecording } from "../../../src/core/recording/index";
import { replay } from "../../../src/core/replay/index";
import { reviewRecording, reviewSummary, reviewTimeline } from "../../../src/core/review/recording";
import { BarrierObservationSchema, canonicalSiteMap, sha256, validateTrace, validateTraceValue } from "../../../src/core/trace";
import { memoryRangePicture } from "../../../src/web/interaction/memory-range";
import { heapRecording } from "../../fixtures/core/heap";
import { deadlockRecording, mutexRecording } from "../../fixtures/core/mutex";
import { contextRecording, emptyNativeFixture, type RawNativeRow } from "../../fixtures/core/native";
import { abstractRecording } from "../../fixtures/core/race";
import { digest, fixture, open, sourceText } from "../../fixtures/core/trace";

describe("Indirect calls and native access context", () => {
  const rawLockContexts = (...args: Parameters<typeof accessLockContexts>) => nativeAccessEvidence(...args)?.contexts ?? null;

  test("Rejects ambiguous indirect-call raw JSON keys", async () => {
    const original = await open(await fixture());
    const ev = { ...original.bundle.events[0]!, kind: "callsite" as const, indirectCall: { target: "4096" } };
    const trace = { ...original, bundle: { ...original.bundle, events: [ev] } };
    const raw = JSON.stringify({ pid: trace.bundle.process.nativeId, tid: trace.bundle.threads.find((t) => t.id === ev.threadId)!.nativeId,
      seq: ev.sequence, kind: "callsite", site: ev.siteId, value: "4096", extra: "0" });
    expect(validIndirectCallRaw(trace, raw)).toBe(true);
    for (const key of ['"value"', '"\\u0076alue"']) {
      const changed = raw.replace('"value":"4096"', `"value":"999",${key}:"4096"`);
      expect(validIndirectCallRaw(trace, changed)).toBe(false);
    }
  });

  test("Reconstructs held lock contexts, pending phases, custody receipts, and caches immutable evidence", async () => {
    const { trace, channels } = await contextRecording();
    expect(rawLockContexts(trace, channels)?.get("e4")).toEqual([{ lockId: "1", address: "512", size: "40", mode: "pthread-normal", acquisitionSite: "s1" }]);
    expect(rawLockContexts(trace, channels)?.get("e9")).toEqual([]);
    // Imported context without process proof stays withheld in accessLockContexts
    const rec = await readRecording(JSON.stringify(trace.envelope));
    expect(accessLockContexts(rec.timeline!, rec.native!.envelope.rawChannels)).toBeNull();

    // Immutable caching
    const frozen = Object.freeze({ events: Object.freeze({ ...channels.events }), native: Object.freeze({ ...channels.native }) });
    const env = Object.freeze({ ...trace.envelope, rawChannels: frozen });
    const attached = Object.freeze({ ...trace, envelope: env });
    expect(nativeAccessEvidence(attached, frozen, env)).toBe(nativeAccessEvidence(attached, frozen, env));

    // Pending acquisition / release phase withholds uncertain context on e4
    const events = channels.events.text.trimEnd().split("\n").map((l) => JSON.parse(l) as RawNativeRow);
    const journal = channels.native.text.trimEnd().split("\n").map((l) => JSON.parse(l) as RawNativeRow);
    events.find((i) => i.tid === "2" && i.seq === "2")!.observationOrder = "3";
    journal.find((i) => i.kind === "lock-acquired")!.observationOrder = "4";
    const pendingCtx = rawLockContexts(trace, {
      events: { text: events.map((i) => JSON.stringify(i)).join("\n") + "\n", truncated: false },
      native: { text: journal.map((i) => JSON.stringify(i)).join("\n") + "\n", truncated: false },
    });
    expect(pendingCtx?.has("e4")).toBe(false);
    expect(pendingCtx?.get("e9")).toEqual([]);

    // Truncated channel or altered site/extra fails closed
    expect(rawLockContexts(trace, { ...channels, native: { ...channels.native, truncated: true } })).toBeNull();
    expect(rawLockContexts(trace, { ...channels, events: { ...channels.events, text: channels.events.text.replace('"extra":"1000"', '"extra":"1001"') } })).toBeNull();
  });

  test("Validates root custody provider receipts and rejects ambiguous keys", async () => {
    const evidence = await abstractRecording();
    const trace = await open(evidence.timeline);
    const channels = evidence.rawChannels!;
    const rows: RawNativeRow[] = channels.events.text.trimEnd().split("\n").map((l) => JSON.parse(l));
    const root = rows.find((r) => r.kind === "threadstart" && r.tid === r.pid)!;
    const snap = () => ({ ...channels, events: { ...channels.events, text: rows.map((r) => JSON.stringify(r)).join("\n") + "\n" } });
    expect(nativeAccessEvidence(trace, snap())?.rootCThreadCustodyProvider).toBe(false);
    root.cThreadCustodyProvider = "glibc";
    expect(nativeAccessEvidence(trace, snap())?.rootCThreadCustodyProvider).toBe(true);
    root.cThreadCustodyProvider = "other";
    expect(nativeAccessEvidence(trace, snap())).toBeNull();

    for (const key of ["libcThreadProvider", "\\u006cibcThreadProvider"]) {
      const text = channels.events.text.replace('"libcThreadProvider":"glibc"', `"${key}":"other","libcThreadProvider":"glibc"`);
      expect(nativeAccessEvidence(trace, { ...channels, events: { ...channels.events, text } })).toBeNull();
    }
  });
});

describe("TSan reports, CAS, and barrier evidence", () => {
  const report = `==================
WARNING: ThreadSanitizer: data race (pid=91)
  Write of size 4 at 0x1234 by thread T1:
    #0 c_worker /work/job/source.c:12:9 (program+0x123)
    #1 <null> <null> (program+0x456)

  Previous atomic read of size 4 at 0x1234 by main thread:
    #0 core::ptr::read_volatile /work/job/source.rs:27:5 (program+0x789)

  Thread T1 (tid=95, running) created by main thread at:
    #0 pthread_create /runtime/tsan.cpp:11:3 (program+0x555)

SUMMARY: ThreadSanitizer: data race /work/job/source.c:12:9 in c_worker
==================
`;

  test("Parses and splits TSan reports, rejecting non-overlapping, atomic-only, or truncated reports", () => {
    const parsed = parseTsanReport(report);
    expect(parsed?.accesses).toMatchObject([
      { mode: "write", size: 4, address: "0x1234", atomic: false, threadId: "T1", nativeThreadId: "95" },
      { mode: "read", size: 4, address: "0x1234", atomic: true, threadId: "main", nativeThreadId: "91" },
    ]);
    expect(splitTsanReports(`head\n${report}\nmid\n${report.replace("pid=91", "pid=101")}tail\n`)).toHaveLength(2);
    expect(parseTsanReport(report.slice(0, report.indexOf("SUMMARY:")))).toBeNull();
    expect(parseTsanReport(report.replace("Write of", "Read of"))).toBeNull();
    expect(parseTsanReport(report.replace("Write of", "Atomic write of"))).toBeNull();
    expect(parseTsanReport(report.replace("size 4 at 0x1234 by thread", "size 4 at 0x2234 by thread"))).toBeNull();
    expect(parseTsanReport("x".repeat(262_145))).toBeNull();
  });

  test("Validates atomic compare-exchange replay, spurious weak failure, and invalid CAS", async () => {
    const bundle = await fixture();
    const idx = bundle.events.findIndex((i) => i.id === "e4");
    const atomic = { operation: "compare-exchange" as const, expectedBefore: "9007199254740993", observedOld: "9007199254740993",
      desired: "18446744073709551615", success: true, weak: false, successOrder: "acq-rel" as const, failureOrder: "acquire" as const };
    const make = (overrides: Record<string, unknown> = {}) => ({
      ...bundle,
      coverage: { ...bundle.coverage, eventKinds: [...bundle.coverage.eventKinds, "atomiccompareexchange"] },
      events: bundle.events.map((item, pos) => pos === idx
        ? { ...item, kind: "atomiccompareexchange", value: atomic.observedOld, atomic, memory: { address: "4096", widthBytes: 8, phase: "after", atomicity: "atomic" }, ...overrides }
        : item),
    });

    const trace = await validateTrace(JSON.stringify(make()));
    const pos = trace.orderedEvents.findIndex((e) => e.id === "e4");
    expect(replay(trace, pos + 1).observations.find((e) => e.id === "e4")?.atomic?.desired).toBe("18446744073709551615");

    // Weak spurious CAS failure succeeds and writes nothing; strong spurious failure rejects
    const weak = await validateTrace(JSON.stringify(make({ atomic: { ...atomic, weak: true, success: false } })));
    const pic = memoryRangePicture(replay(weak, pos + 1), () => {}, { start: "0x1000", endExclusive: "0x1008" });
    expect(pic.value).toContain("no write");
    await expect(validateTrace(JSON.stringify(make({ atomic: { ...atomic, weak: false, success: false } })))).rejects.toThrow("Invalid compare-exchange");
    await expect(validateTrace(JSON.stringify(make({ atomic: { ...atomic, failureOrder: "release" } })))).rejects.toThrow();
  });

  test("Validates barrier relations, sites, and numeric schemas", async () => {
    const bundle = await emptyNativeFixture();
    const before = bundle.timeline.events.find((e) => e.kind === "barrierarrive")!;
    const after = bundle.timeline.events.find((e) => e.kind === "barrierleave" && e.threadId === before.threadId)!;
    const site = { ...bundle.timeline.siteMap.find((s) => s.sourceId === "c")!, id: "c-barrier-test", label: "barrier-wait", language: "c" as const, callableId: null, resourceId: null };
    bundle.timeline.siteMap.push(site);
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));
    Object.assign(before, { value: null, resourceInstanceId: null, siteId: site.id, barrier: { address: "4096", participants: null, status: null } });
    Object.assign(after, { value: null, resourceInstanceId: null, siteId: site.id, barrier: { address: "4096", participants: null, status: "0" } });
    bundle.timeline.relations = [];
    await expect(validateRecording(JSON.stringify(bundle))).resolves.toBeDefined();
    bundle.timeline.relations.push({ beforeId: before.id, afterId: after.id, kind: "barrier" });
    await expect(validateRecording(JSON.stringify(bundle))).rejects.toThrow("Invalid barrier relation");
    expect(BarrierObservationSchema.safeParse({ address: "1", participants: "broken", status: "0" }).success).toBe(false);
  });
});

describe("Recording boundary and diagnostic contracts", () => {
  test("Rejects malformed recordings, memory overflow, and altered copied source spans", async () => {
    const tl = await fixture();
    const base = { schemaVersion: 3, timeline: tl, reports: [], sourceFiles: [], output: { stdout: "", stderr: "", truncated: { stdout: false, stderr: false } } };
    expect((await readRecording(JSON.stringify(base))).runId).toBe(tl.runId);
    for (const bad of ["", "{", '{"schemaVersion":4}']) await expect(readRecording(bad)).rejects.toThrow();

    const overflow = structuredClone(tl);
    overflow.events.find((e) => e.kind === "valueread")!.memory = { address: "18446744073709551613", widthBytes: 4, phase: "after" };
    await expect(validateTraceValue(overflow)).rejects.toThrow(/address range/i);

    const spanned = structuredClone(base);
    spanned.timeline.sources.push({ id: "original", text: sourceText, sha256: await digest(sourceText) });
    const generated = "prefix\n" + sourceText + "\nsuffix";
    spanned.timeline.sources.push({ id: "generated", text: generated, sha256: await digest(generated) });
    const withMap = { ...spanned, sourceMaps: [{ sourceId: "generated", spans: [{ originalStart: 0, generatedStart: 7, length: sourceText.length }] }] };
    expect((await readRecording(JSON.stringify(withMap))).native?.envelope.sourceMaps).toHaveLength(1);
    const edited = structuredClone(withMap);
    const gen = edited.timeline.sources.find((s) => s.id === "generated")!;
    gen.text = gen.text.slice(0, 7) + "z" + gen.text.slice(8);
    gen.sha256 = await digest(gen.text);
    await expect(readRecording(JSON.stringify(edited))).rejects.toThrow(/source span/i);
  });

  test("Retains native diagnostics as process-unproved and withholds after observed boundaries or foreign evidence", async () => {
    for (const [load, checkId] of [
      [() => heapRecording("uaf"), "heap-use-after-free"],
      [() => mutexRecording(true), "invalid-mutex-operation"],
      [() => deadlockRecording([1, 0, null, null]), "mutex-deadlock"],
    ] as const) {
      const input = await load();
      const rec = await readRecording(JSON.stringify(input), "imported");
      const rev = reviewRecording(rec);
      expect(rev.checks.every((c) => c.status === "incomplete" && c.findings.length === 0)).toBe(true);
      expect(rev.findings).toContainEqual(expect.objectContaining({
        engine: "witnesslane", qualification: "process-unproved",
        ...(checkId === "mutex-deadlock" ? { family: "active-wait-cycle" } : { kind: "native", checkId }),
      }));
      expect(reviewSummary(rev)).toMatchObject({ processStatus: "incomplete" });

      input.processBoundaryMarker = { version: 1, observed: true };
      const bounded = await readRecording(JSON.stringify(input), "imported");
      expect(bounded.timeline!.orderedEvents).toEqual([]);
      expect(reviewRecording(bounded).findings.some((f) => f.kind === "native" || (f.kind === "detector" && f.engine === "witnesslane"))).toBe(false);
    }

    const safeA = await readRecording(JSON.stringify(await heapRecording("safe")));
    const safeB = await readRecording(JSON.stringify(await heapRecording("safe")));
    expect(reviewTimeline(safeA.timeline!, safeB.native!.envelope).findings.filter(({ origin }) => origin === "native-analysis")).toEqual([]);
  });
});
