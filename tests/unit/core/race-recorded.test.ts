// What: Tests recorded data-race analysis, runtime vector-clock engine, address pairs, ordering, and qualification.
// Why: Protects src/core/race/recorded/* invariants against regressions without external services.
// Expected: Verified synchronization orders accesses cleanly; races are detected and qualified; damaged or unproved evidence fails closed.

import { describe, expect, test } from "bun:test";
import { orderedAddressPairs } from "../../../src/core/race/recorded/address-pairs";
import { analyzeRecordedDataRaces } from "../../../src/core/race/recorded/analyze";
import { raceCoverageCandidateGap } from "../../../src/core/race/recorded/coverage";
import { buildRaceOrdering, raceOrderingCandidate } from "../../../src/core/race/recorded/ordering";
import { raceQualificationCandidate, recordedRaceQualification } from "../../fixtures/qualification/race";
import { analyzeRuntimeDataRaces } from "../../../src/core/race/recorded/runtime-race";
import { qualifiedStaticStorage, staticStorageCandidates } from "../../../src/core/race/recorded/storage";
import { readRecording } from "../../../src/core/recording/index";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import { reviewRecording } from "../../../src/core/review/recording";
import { canonicalSiteMap, sha256, type TraceBundle, type TraceEvent } from "../../../src/core/trace";
import { raceNativeFixture, setFixtureCPreflight, setFixtureProcessV2 } from "../../fixtures/core/native";
import { abstractRecording, candidateRaceModel, qualifiedRaceRecording } from "../../fixtures/core/race";
import { canonical, completeFixture, digest, fixture, open } from "../../fixtures/core/trace";
import { raceReference } from "../../fixtures/tools/qualification/capture";

describe("Address pairs & recorded race analysis", () => {
  test("Evaluates address pairs across supported vs unsupported paths and enforces fan-out bound", async () => {
    const rec = await readRecording(JSON.stringify(await abstractRecording(true)));
    const trace = rec.timeline!;
    expect(orderedAddressPairs(trace, {
      anchors: new Map(),
      edges: new Map([["root-write", [{ kind: "thread-create", to: "mid" }]], ["mid", [{ kind: "mutex-handoff", to: "child-write" }]]]),
    })).toEqual({ count: 1, exhausted: false, mutexOrdered: true });

    expect(orderedAddressPairs(trace, {
      anchors: new Map(),
      edges: new Map([["root-write", [{ kind: "thread-create", to: "mid" }]], ["mid", [{ kind: "barrier", to: "child-write" }]]]),
    }).count).toBe(0);

    expect(orderedAddressPairs(trace, {
      anchors: new Map(),
      edges: new Map([["root-write", [
        ...Array.from({ length: 250_000 }, (_, i) => ({ kind: "thread" as const, to: `a-${i}` })),
        { kind: "thread-join" as const, to: "child-write" },
      ]]]),
    })).toEqual({ count: 0, exhausted: true, mutexOrdered: false });
  });

  test("Reports memory coverage states, deadline vs drops, and rejects mismatched/truncated evidence", async () => {
    const unknown = await fixture();
    unknown.coverage.memory = { status: "enabled", instrumentedSites: 2 };
    for (const id of ["e4", "e9"]) unknown.events.find((e) => e.id === id)!.memory = { address: "4096", widthBytes: 8, phase: "after", atomicity: "non-atomic" };
    expect(analyzeRecordedDataRaces(await open(unknown))).toMatchObject({ status: "incomplete", observedAccesses: 3, evaluatedOccurrences: 0, findings: [] });

    const disabled = await fixture(); disabled.coverage.memory = { status: "disabled", instrumentedSites: 0 };
    expect(analyzeRecordedDataRaces(await open(disabled)).status).toBe("not-run");

    const unsupported = await fixture(); unsupported.coverage.memory = { status: "unsupported", instrumentedSites: 0 };
    expect(analyzeRecordedDataRaces(await open(unsupported)).status).toBe("unsupported");

    const timedOut = await completeFixture();
    timedOut.events = timedOut.events.filter((e) => e.kind !== "threadend");
    timedOut.supervisor = { termination: "timeout", code: null, completeness: "incomplete", reason: "thread end missing" };
    timedOut.coverage.memory = { status: "incomplete", instrumentedSites: 2 };
    expect(analyzeRecordedDataRaces(await open(timedOut)).reason).toMatch(/deadline/i);

    const mismatched = await fixture();
    const foreignEvidence: NativeRecordingBundle = {
      schemaVersion: 3, timeline: { ...mismatched, runId: "different-run" }, reports: [], sourceFiles: [],
      output: { stdout: "", stderr: "", truncated: { stdout: false, stderr: false } },
    };
    expect(analyzeRecordedDataRaces(await open(mismatched), foreignEvidence)).toMatchObject({ status: "incomplete", reason: expect.stringMatching(/different recording/i) });
  });
});

describe("Recorded native model, ordering, and qualification", () => {
  test("Reports static race, orders join, persists ordering witness, and rejects forged/unqualified ordering", async () => {
    const positive = await qualifiedRaceRecording(false);
    const ref = raceReference(positive);
    expect(ref.analysis).toMatchObject({ status: "finding", evaluatedOccurrences: 1, findings: [expect.objectContaining({ firstEventId: "child-write", secondEventId: "root-write" })] });
    expect(ref.ordering).toBeDefined();
    expect(raceReference({ ...positive, raceOrdering: ref.ordering }).storedOrdering).toEqual(ref.ordering);

    // Forged ordering fails closed
    const forged = structuredClone(ref.ordering!);
    forged.handoffs[0]!.token = "99";
    expect(() => raceReference({ ...positive, raceOrdering: forged })).toThrow(/ordering/i);

    // Joined recording omits ordering and produces no findings
    const joined = await qualifiedRaceRecording(true);
    expect(raceReference(joined).analysis).toMatchObject({ status: "incomplete", evaluatedOccurrences: 1, findings: [] });
    expect(raceReference(joined).ordering).toBeUndefined();
    const joinedRec = await readRecording(JSON.stringify(joined));
    expect(buildRaceOrdering(joinedRec.timeline!, joinedRec.native!.envelope)).toBeUndefined();

    // Unqualified saved ordering remains inert in review
    const saved = await abstractRecording();
    saved.timeline.origin = "native-recording";
    const src = saved.timeline.sources.find(({ id }) => id === "c")!;
    saved.timeline.sources.push({ ...src, id: "original" });
    await setFixtureCPreflight(saved);
    await setFixtureProcessV2(saved);
    const savedOrdering = raceReference(saved).ordering!;
    saved.raceOrdering = savedOrdering;
    const imported = await readRecording(JSON.stringify(saved), "imported");
    expect(imported.native?.envelope.raceOrdering).toBeUndefined();
    expect(imported.native?.unqualifiedRaceOrdering).toEqual(savedOrdering);
    expect(reviewRecording(imported).checks.find(({ id }) => id === "data-race")).toMatchObject({ status: "incomplete", findings: [] });
  });

  test("Keeps detector evidence independent, withholds skipped atomics/missing capabilities, and requires root libc receipt", async () => {
    const base = await qualifiedRaceRecording();
    base.observationProfile = "observe-tsan"; base.captureOptions = { profile: "observe-tsan" };
    const { report } = await raceNativeFixture();
    report.runId = base.timeline.runId;
    for (const a of report.accesses) for (const f of a.frames) { f.sourceId = null; f.range = null; }
    base.reports = [report];
    base.rawChannels!.tsan = { text: report.raw, truncated: false };
    const tsanRev = raceReference(base);
    expect(tsanRev.checks.find(({ id }) => id === "data-race")).toMatchObject({ status: "incomplete", findings: [] });
    expect(tsanRev.findings.filter(({ engine }) => engine === "external-detector")).toHaveLength(1);

    // Skipped atomic op withholds; ordinary non-integer skip preserves finding
    const skippedAtomic = await qualifiedRaceRecording();
    skippedAtomic.compilerInventory!.skipped.push({ language: "c", functionName: "work", line: 1, column: 1, operation: "atomic-rmw", reason: "unsupported-operation" });
    await setFixtureProcessV2(skippedAtomic);
    expect(raceReference(skippedAtomic).analysis).toMatchObject({ status: "incomplete", findings: [], reason: expect.stringMatching(/atomic.*not.*qualified/i) });

    // Coverage gap explanations
    const rec = await readRecording(JSON.stringify(await qualifiedRaceRecording()));
    const inv = structuredClone(rec.native!.envelope.compilerInventory!);
    inv.skipped.push({ language: "c", functionName: "work", line: 1, column: 1, operation: "atomic-fence", reason: "unsupported-operation" });
    expect(raceCoverageCandidateGap(rec.timeline!, inv)).toMatch(/fence.*not.*modeled/i);

    // Missing root libc receipt withholds
    const noReceipt = await qualifiedRaceRecording();
    noReceipt.rawChannels!.events.text = noReceipt.rawChannels!.events.text.replace(',"libcThreadProvider":"glibc"', "");
    await setFixtureProcessV2(noReceipt);
    expect(raceReference(noReceipt).analysis.findings).toHaveLength(0);
  });

  test("Binds positive and control race qualification pairs and builds static storage candidates", async () => {
    const prepare = async (joined: boolean) => {
      const ev = await abstractRecording(joined);
      ev.timeline.origin = "native-recording";
      const src = ev.timeline.sources.find(({ id }) => id === "c")!;
      ev.timeline.sources.push({ ...src, id: "original" }, { ...src, id: "c-original" });
      ev.cPreflight = { version: 1, sourceSha256: src.sha256, compilerSha256: "1".repeat(64), invocationSha256: "2".repeat(64),
        dependenciesSha256: "3".repeat(64), baselineSha256: "4".repeat(64), sourceRange: { start: 0, end: src.text.length }, nakedSymbols: [], protectedFunctions: [] };
      ev.sourceMaps = [{ sourceId: "c", spans: [{ originalStart: 0, generatedStart: 0, length: src.text.length }] }];
      for (const s of ev.timeline.siteMap) if (s.id.startsWith("g-c-writeaddr")) s.original = { sourceId: "original", range: { ...s.range } };
      ev.timeline.instrumentation.siteMapHash = await digest(canonical(ev.timeline.siteMap));
      await setFixtureProcessV2(ev);
      const rec = await readRecording(JSON.stringify(ev));
      const model = candidateRaceModel(rec.timeline!, rec.native!.envelope);
      return { rec, candidate: model && !("coverageGap" in model) ? raceQualificationCandidate(rec.timeline!, rec.native!.envelope, model) : null };
    };
    const pos = await prepare(false);
    const ctrl = await prepare(true);
    expect(pos.candidate?.pairs).toMatchObject([{ finding: true, ordered: false, firstEventId: "child-write", secondEventId: "root-write" }]);
    expect(ctrl.candidate?.pairs).toMatchObject([{ finding: false, ordered: true, key: pos.candidate!.pairs[0]!.key }]);
    expect(recordedRaceQualification(pos.rec.timeline!, pos.rec.native!.envelope)).toBeNull();

    const qEv = await qualifiedRaceRecording();
    const qRec = await readRecording(JSON.stringify(qEv));
    expect(staticStorageCandidates(qRec.timeline!, qEv.compilerInventory!, qEv.rawChannels!.events.text).size).toBe(2);
    expect(qualifiedStaticStorage(qRec.timeline!, qRec.native!.envelope).size).toBe(0);
    const model = candidateRaceModel(qRec.timeline!, qRec.native!.envelope);
    expect(model && !("coverageGap" in model) ? raceOrderingCandidate(model.input, model.handoffs)?.findings : []).toHaveLength(1);
  });
});

describe("Runtime vector-clock race analysis", () => {
  type AtomicOrder = "relaxed" | "acquire" | "release" | "acq-rel" | "seq-cst";
  interface BuiltEvent { event: TraceEvent; raw: Record<string, unknown>; }

  class Cursor {
    seq = 0; jSeq = 0; obs = 0;
    constructor(readonly tid: string) {}
    ev(ts: number, siteId: string, kind: TraceEvent["kind"], fields: Partial<TraceEvent> = {}, rawExtra: Record<string, unknown> = {}): BuiltEvent {
      const seq = String(++this.seq), order = String(++this.obs);
      const event: TraceEvent = {
        id: `event-${this.tid}-${seq}`, runId: "11111111-1111-4111-8111-111111111111", threadId: `thread-${this.tid}`,
        sequence: seq, timestampNs: String(ts), siteId, callId: null, resourceInstanceId: null, joinedThreadId: null,
        kind, value: fields.value ?? null, expected: null, passed: null, status: fields.status ?? null, ...fields,
      };
      const raw: Record<string, unknown> = {
        pid: "100", tid: this.tid, seq, observationOrder: order, kind, site: siteId, value: event.value,
        ...(event.memory ? { extra: event.memory.address } : {}),
        ...(event.atomic ? { atomic: { expectedBefore: event.atomic.expectedBefore, desired: event.atomic.desired, success: event.atomic.success, weak: event.atomic.weak, successOrder: event.atomic.successOrder, failureOrder: event.atomic.failureOrder } } : {}),
        ...(event.barrier ? { barrier: event.barrier } : {}),
        ...rawExtra,
      };
      return { event, raw };
    }
    j(site: string, kind: string, fields: Record<string, unknown> = {}) {
      return { kind, site, pid: "100", tid: this.tid, seq: String(++this.jSeq), status: "0", observationOrder: String(++this.obs), ...fields };
    }
    start(ts: number) { return this.ev(ts, "wl-wrap-thread-create", "threadstart"); }
    end(ts: number) { return this.ev(ts, "wl-wrap-thread-create", "threadend"); }
    write(ts: number, site: string, address: string, value = "1", widthBytes: 4 | 8 = 4) {
      return this.ev(ts, site, "valuewrite", { value, memory: { address, widthBytes, phase: "after", atomicity: "non-atomic" } });
    }
    read(ts: number, site: string, address: string, value = "1", widthBytes: 4 | 8 = 4) {
      return this.ev(ts, site, "valueread", { value, memory: { address, widthBytes, phase: "after", atomicity: "non-atomic" } });
    }
    aWrite(ts: number, address: string, value: string, order: AtomicOrder, widthBytes: 4 | 8 = 4) {
      return this.ev(ts, "site-sync", "valuewrite", { value, memory: { address, widthBytes, phase: "after", atomicity: "atomic", order } });
    }
    aRead(ts: number, address: string, value: string, order: AtomicOrder, widthBytes: 4 | 8 = 4) {
      return this.ev(ts, "site-sync", "valueread", { value, memory: { address, widthBytes, phase: "after", atomicity: "atomic", order } });
    }
    alloc(ts: number, address: string, size: string) {
      const e = this.ev(ts, "site-heap", "heapallocate", { heap: { allocationId: "x", address, size, allocator: "c-malloc" } }, { heap: { address, size, allocator: "c-malloc" } });
      e.event.heap = { allocationId: e.event.id, address, size, allocator: "c-malloc" };
      return e;
    }
  }

  async function build(threads: string[], events: BuiltEvent[], journal: Record<string, unknown>[], rawNativeOverride?: string) {
    const src = "int main(void) { return 0; }\n";
    const hash = await sha256(src);
    const siteMap = ["wl-wrap-thread-create", "site-a", "site-b", "site-sync", "site-heap",
      "g-r-mutex-borrow-2000001", "g-r-mutex-borrow-2000002"].map((id) => ({
      id, sourceId: "c", language: "c" as const, label: id,
      range: { start: 0, end: 3, startLine: 1, endLine: 1 },
      original: { sourceId: "original", range: { start: 0, end: 3, startLine: 1, endLine: 1 } },
      callableId: null, resourceId: null,
    }));
    const bundle: TraceBundle = {
      schemaVersion: 1, origin: "native-recording", runId: "11111111-1111-4111-8111-111111111111",
      process: { id: "process-100", nativeId: "100" }, recorder: { name: "witness-c-abi", version: "1" },
      toolchain: "test", instrumentation: { name: "llvm-observer", version: "1", siteMapHash: await sha256(canonicalSiteMap(siteMap)) },
      coverage: { eventKinds: [...new Set(events.map(({ event }) => event.kind))], notes: "test", memory: { status: "enabled", instrumentedSites: 4, droppedEvents: 0 } },
      sources: [{ id: "original", text: src, sha256: hash }, { id: "c", text: src, sha256: hash }],
      siteMap, callables: [], resources: [], threads: threads.map((tid) => ({ id: `thread-${tid}`, nativeId: tid })),
      resourceInstances: [], calls: [], events: events.map(({ event }) => event), relations: [],
      supervisor: { termination: "exited", code: "0", completeness: "complete", reason: null },
    };
    const evidence: NativeRecordingBundle = {
      schemaVersion: 3, observationProfile: "observe",
      compilerObserver: { llvm: "23.1.5", passSha256: "a".repeat(64), bridgeSha256: "b".repeat(64) },
      timeline: bundle, reports: [], sourceFiles: [],
      output: { stdout: "", stderr: "", truncated: { stdout: false, stderr: false } },
      rawChannels: {
        events: { text: events.map(({ raw }) => JSON.stringify(raw)).join("\n") + "\n", truncated: false },
        native: { text: rawNativeOverride ?? (journal.map((r) => JSON.stringify(r)).join("\n") + (journal.length ? "\n" : "")), truncated: false },
      },
    };
    return { trace: await open(bundle), evidence };
  }

  test("distinguishes a complete disjoint scan from no usable evidence", async () => {
    const a = new Cursor("100"), b = new Cursor("101");
    const { trace, evidence } = await build(["100", "101"], [a.start(1), b.start(2),
      a.write(3, "site-a", "8192"), b.write(4, "site-b", "8196"), a.end(5), b.end(6)], []);
    expect(analyzeRecordedDataRaces(trace, evidence)).toMatchObject({
      status: "incomplete", evaluatedOccurrences: 0, disjointAccesses: 2, findings: [],
    });
    evidence.rawChannels!.events.truncated = true;
    expect(analyzeRecordedDataRaces(trace, evidence).disjointAccesses).toBeUndefined();
    const single = new Cursor("100");
    const local = await build(["100"], [single.start(1), single.write(2, "site-a", "8192"),
      single.write(3, "site-b", "8196"), single.end(4)], []);
    expect(analyzeRecordedDataRaces(local.trace, local.evidence).disjointAccesses).toBeUndefined();
  });

  test("An idle Rust mutex can resume under a new ID without ordering unrelated writes", async () => {
    // The same address can also hold a different mutex, so continuity is possible but unproved
    for (const reused of [true, false]) {
      const first = new Cursor("100"), second = new Cursor("101");
      const events = [first.start(1), second.start(2)];
      const journal: Record<string, unknown>[] = [];
      for (const [index, thread] of [first, second].entries()) {
        const lock = { lockId: String(index + 1), address: index && !reused ? "20480" : "16384", size: "4" };
        const site = index ? "site-b" : "site-a";
        journal.push(thread.j(site, "lock-created", { ...lock, mode: "rust-std-mutex" }),
          thread.j(site, "lock-request", lock), thread.j(site, "lock-acquired", lock));
        events.push(thread.write(3 + index * 3, site, "8192"));
        journal.push(thread.j(site, "lock-release-start", lock), thread.j(site, "lock-released", lock),
          thread.j(site, "lock-observation-end", lock));
        events.push(thread.write(4 + index * 3, "site-sync", "8200"), thread.end(5 + index * 3));
      }
      const { trace, evidence } = await build(["100", "101"], events, journal);
      const result = analyzeRuntimeDataRaces(trace, evidence);
      expect(result?.findings.map(({ overlapStart }) => overlapStart)).toEqual(reused ? ["8200"] : ["8192", "8200"]);
      expect(result?.evaluatedPairs).toBe(reused ? 1 : 2);
    }
  });

  test("An immutable mutex borrow must cover both critical sections", async () => {
    for (const mode of ["complete", "unwound", "other-address", "late", "reused"] as const) {
      const parent = new Cursor("100"), worker = new Cursor("101");
      const events = [parent.start(1)];
      const begin = () => parent.ev(2, "g-r-mutex-borrow-2000001", "pointervalue", { value: "16384" });
      const end = () => parent.ev(9, "g-r-mutex-borrow-2000002", "pointervalue",
        { value: mode === "other-address" ? "20480" : "16384" });
      if (mode !== "late") events.push(begin());
      const child = { threadToken: "1", targetTid: "101", parentTid: "100" };
      const journal = [parent.j("wl-wrap-thread-create", "thread-create-start", { ...child, targetTid: "0" }),
        worker.j("wl-wrap-thread-create", "thread-start", child)];
      if (mode === "late") events.push(begin());
      events.push(worker.start(3));
      for (const [index, thread] of [parent, worker].entries()) {
        const lock = { lockId: String(index + 1), address: "16384", size: "4" };
        const site = index ? "site-b" : "site-a";
        journal.push(thread.j(site, "lock-created", { ...lock, mode: "rust-std-mutex" }),
          thread.j(site, "lock-request", lock), thread.j(site, "lock-acquired", lock));
        events.push(thread.write(4 + index, site, "8192"));
        journal.push(thread.j(site, "lock-release-start", lock), thread.j(site, "lock-released", lock),
          thread.j(site, "lock-observation-end", lock));
        events.push(thread.write(6 + index, "site-sync", "8200"));
      }
      events.push(worker.end(8));
      journal.push(parent.j("wl-wrap-thread-create", "join-end", child));
      if (mode !== "unwound") events.push(end());
      if (mode === "reused") events.push(begin(), end());
      events.push(parent.end(10));
      const { trace, evidence } = await build(["100", "101"], events, journal);
      const result = analyzeRuntimeDataRaces(trace, { ...evidence, compilerInventory: {
        skipped: [], sites: (["begin", "end"] as const).map((operation, i) => ({
          id: 2000001 + i, kind: "mutex-borrow" as const, language: "rust" as const, functionName: "main",
          line: 4, column: 5, atomic: false as const, volatile: false as const, operation,
        })),
      } });
      expect(result?.uncertainPairs).toBe(mode === "complete" ? 0 : 1);
      expect(result?.findings.map(({ overlapStart }) => overlapStart)).toEqual(["8200"]);
    }
  });

  test("Detects heap race, orders token-paired mutexes & initialized release-acquire, and classifies CAS", async () => {
    // Heap race with skewed observationOrder
    const h1 = new Cursor("100"), h2 = new Cursor("101");
    const hEvents = [h1.start(10), h1.ev(15, "site-sync", "status", { status: "pad" }), h1.alloc(50, "65536", "64")];
    const hJournal = [h1.j("wl-wrap-thread-create", "thread-create-start", { threadToken: "1", targetTid: "0", parentTid: "100" }),
      h2.j("wl-wrap-thread-create", "thread-start", { threadToken: "1", targetTid: "101", parentTid: "100" })];
    hEvents.push(h1.write(70, "site-a", "65536", "1"), h2.start(60), h2.write(75, "site-b", "65536", "2"), h2.end(85), h1.end(95));
    const hRes = await build(["100", "101"], hEvents, hJournal);
    expect(analyzeRuntimeDataRaces(hRes.trace, hRes.evidence)?.findings).toMatchObject([{ overlapStart: "65536" }]);

    // Token-paired pthread mutex orders protected address while catching unprotected race
    const m1 = new Cursor("100"), m2 = new Cursor("101");
    const mEvents: BuiltEvent[] = [m1.start(10)];
    const mJournal = [
      m1.j("site-sync", "lock-created", { lockId: "1", address: "16384", size: "40", mode: "pthread-default", handoff: "normal-private-v1" }),
      m1.j("wl-wrap-thread-create", "thread-create-start", { threadToken: "1", targetTid: "0", parentTid: "100" }),
      m1.j("site-sync", "lock-acquired", { lockId: "1", address: "16384", size: "40", predecessorToken: "0" }),
    ];
    mEvents.push(m1.write(50, "site-a", "8192", "42"));
    mJournal.push(
      m1.j("site-sync", "lock-release-start", { lockId: "1", address: "16384", size: "40", releaseToken: "1" }),
      m1.j("site-sync", "lock-released", { lockId: "1", address: "16384", size: "40", releaseToken: "1" }),
      m2.j("wl-wrap-thread-create", "thread-start", { threadToken: "1", targetTid: "101", parentTid: "100" }),
    );
    mEvents.push(m1.write(80, "site-a", "8200", "99"), m1.end(100), m2.start(35));
    mJournal.push(m2.j("site-sync", "lock-acquired", { lockId: "1", address: "16384", size: "40", predecessorToken: "1" }));
    mEvents.push(m2.read(70, "site-b", "8192", "42"));
    mJournal.push(
      m2.j("site-sync", "lock-release-start", { lockId: "1", address: "16384", size: "40", releaseToken: "2" }),
      m2.j("site-sync", "lock-released", { lockId: "1", address: "16384", size: "40", releaseToken: "2" }),
    );
    mEvents.push(m2.write(85, "site-b", "8200", "100"), m2.end(95));
    const mRes = await build(["100", "101"], mEvents, mJournal);
    expect(analyzeRuntimeDataRaces(mRes.trace, mRes.evidence)?.findings).toMatchObject([{ overlapStart: "8200" }]);

    // Initialized release-acquire orders plain accesses
    const a1 = new Cursor("100"), a2 = new Cursor("101");
    const aEvents = [a1.start(10), a1.write(12, "site-sync", "12288", "0")];
    const aJournal = [a1.j("wl-wrap-thread-create", "thread-create-start", { threadToken: "1", targetTid: "0", parentTid: "100" }),
      a2.j("wl-wrap-thread-create", "thread-start", { threadToken: "1", targetTid: "101", parentTid: "100" })];
    aEvents.push(a1.write(20, "site-a", "8192", "42"), a1.aWrite(25, "12288", "1", "release"), a1.end(40),
      a2.start(15), a2.aRead(30, "12288", "1", "acquire"), a2.read(35, "site-b", "8192", "42"), a2.end(45));
    const aRes = await build(["100", "101"], aEvents, aJournal);
    expect(analyzeRuntimeDataRaces(aRes.trace, aRes.evidence)?.findings).toHaveLength(0);

    // Failed CAS is read-only; succeeded CAS is read-write
    for (const [success, expected] of [[false, 0], [true, 1]] as const) {
      const c1 = new Cursor("100"), c2 = new Cursor("101");
      const cRes = await build(["100", "101"], [
        c1.start(10), c1.read(20, "site-a", "8192", "5"), c1.end(40),
        c2.start(15), c2.ev(25, "site-b", "atomiccompareexchange", {
          value: "5", memory: { address: "8192", widthBytes: 4, phase: "after", atomicity: "atomic" },
          atomic: { operation: "compare-exchange", expectedBefore: success ? "5" : "0", desired: "9", observedOld: "5", success, weak: false, successOrder: "relaxed", failureOrder: "relaxed" },
        }), c2.end(45),
      ], []);
      expect(analyzeRuntimeDataRaces(cRes.trace, cRes.evidence)?.findings).toHaveLength(expected);
    }
  });

  test("Fails closed on corrupt journal, ambiguous/uninitialized release-acquire, mixed-size atomics, and unresolved join", async () => {
    const t1 = new Cursor("100"), t2 = new Cursor("101");
    const base = [t1.start(10), t1.write(20, "site-a", "8192", "1"), t1.end(30), t2.start(15), t2.write(25, "site-b", "8192", "2"), t2.end(35)];
    const corrupt = await build(["100", "101"], base, [], "{corrupt\n");
    expect(analyzeRuntimeDataRaces(corrupt.trace, corrupt.evidence)).toBeNull();

    const j1 = new Cursor("100"), j2 = new Cursor("101");
    const badJoin = await build(["100", "101"], [j1.start(10), j1.write(30, "site-a", "8192", "1"), j1.end(40), j2.start(15), j2.write(25, "site-b", "8192", "2"), j2.end(35)],
      [j1.j("wl-wrap-thread-create", "join-end", { threadToken: "99", targetTid: "101", parentTid: "100" })]);
    expect(analyzeRuntimeDataRaces(badJoin.trace, badJoin.evidence)).toBeNull();

    const m1 = new Cursor("100"), m2 = new Cursor("101");
    const mixed = await build(["100", "101"], [m1.start(10), m1.aWrite(20, "12288", "1", "release", 8), m1.end(30), m2.start(15), m2.aRead(25, "12288", "1", "acquire", 4), m2.end(35)], []);
    expect(analyzeRuntimeDataRaces(mixed.trace, mixed.evidence)).toBeNull();

    // Uninitialized release-acquire (no causally preceding write) fails closed
    const u1 = new Cursor("100"), u2 = new Cursor("101");
    const uninit = await build(["100", "101"], [
      u1.start(10), u1.write(20, "site-a", "8192", "42"), u1.aWrite(25, "12288", "0", "release"), u1.end(40),
      u2.start(15), u2.aRead(30, "12288", "0", "acquire"), u2.read(35, "site-b", "8192", "42"), u2.end(45),
    ], []);
    expect(analyzeRuntimeDataRaces(uninit.trace, uninit.evidence)).toBeNull();
  });
});
