// What: Tests recorded deadlock, mutex operation, provider receipt, and source boundary qualification.
// Why: Protects src/core/mutex/recorded/qualification/* invariants without external services.
// Expected: Qualified cycles and operations match controls; damaged, unproved, or ambiguous evidence fails closed.

import { describe, expect, test } from "bun:test";
import { recordedMutexJournalAnalysis } from "../../../src/core/mutex/recorded/journal";
import { recordedDeadlockCandidates, recordedDeadlockQualification } from "../../../src/core/mutex/recorded/qualification/deadlock";
import { mappedBoundary, providerReceipt } from "../../../src/core/mutex/recorded/qualification/evidence";
import { recordedMutexOperationCandidates, recordedMutexQualification } from "../../../src/core/mutex/recorded/qualification/operations";
import { readRecording } from "../../../src/core/recording/index";
import { type RecordedSourceMap, assessRetainedNativeWaitSample } from "../../../src/core/recording/native";
import { recordedSystemChecks } from "../../../src/core/review/checks";
import { reviewRecording } from "../../../src/core/review/recording";
import { setFixtureCPreflight, setFixtureProcessV2, type RawNativeRow } from "../../fixtures/core/native";
import { deadlockRecording, mixedDeadlockRecording, mutexRecording } from "../../fixtures/core/mutex";
import { canonical, digest } from "../../fixtures/core/trace";

describe("Deadlock qualification", () => {
  type Input = Awaited<ReturnType<typeof deadlockRecording>>;
  async function read(input: Input) {
    const recording = await readRecording(JSON.stringify(input));
    if (!recording.timeline || !recording.native) throw new Error("Expected native recording");
    return { timeline: recording.timeline, envelope: recording.native.envelope };
  }
  const candidates = async (input: Input) => {
    const { timeline, envelope } = await read(input);
    return recordedDeadlockCandidates(timeline, envelope);
  };
  const qualification = async (input: Input) => {
    const { timeline, envelope } = await read(input);
    return recordedDeadlockQualification(timeline, envelope);
  };

  async function useSnapshot(input: Input, version: 1 | 2) {
    const attachment = input.reports[0] ?? input.waitSample;
    if (!attachment) throw new Error("Expected wait evidence");
    const snapshot = JSON.parse(attachment.raw);
    if (version === 2) {
      delete snapshot.probes;
      snapshot.schemaVersion = 2;
      snapshot.journalBytes = new TextEncoder().encode(input.rawChannels!.native.text).length;
      snapshot.journalSha256 = await digest(input.rawChannels!.native.text);
    }
    const raw = JSON.stringify(snapshot);
    input.waitSnapshot = { runId: input.timeline.runId, producer: "linux-futex-snapshot", producerVersion: "1",
      raw, sha256: await digest(raw) };
    input.reports = [];
    delete input.waitSample;
  }

  function changeEvents(input: Input, change: (rows: Record<string, unknown>[]) => void) {
    const channel = input.rawChannels!.events;
    const rows = channel.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    change(rows);
    channel.text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  }

  test("Keeps canonical v1/v2 cycle and control, requires validated envelope, and rejects duplicate attachments", async () => {
    for (const version of [1, 2] as const) {
      const positive = await deadlockRecording([1, 0, null, null]);
      const control = await deadlockRecording([1, null, null, null]);
      const legacyCycle = await candidates(positive);
      const legacyControl = await candidates(control);
      expect(legacyCycle?.cycles).toHaveLength(1);
      expect(legacyControl?.controls).toHaveLength(1);
      await useSnapshot(positive, version);
      await useSnapshot(control, version);
      expect(await candidates(positive)).toEqual(legacyCycle);
      expect(await candidates(control)).toEqual(legacyControl);
      expect(await qualification(positive)).toBeNull();
    }

    const dup = await deadlockRecording([1, 0, null, null]);
    const legacy = { reports: dup.reports, waitSample: dup.waitSample };
    await useSnapshot(dup, 1);
    dup.reports = legacy.reports;
    if (legacy.waitSample) dup.waitSample = legacy.waitSample;
    await expect(readRecording(JSON.stringify(dup))).rejects.toThrow("Contradictory wait snapshot evidence");

    const detached = await deadlockRecording([1, null, null, null]);
    await useSnapshot(detached, 2);
    const { timeline, envelope } = await read(detached);
    expect(assessRetainedNativeWaitSample(envelope)?.kind).toBe("sampled");
    expect(recordedDeadlockCandidates(timeline, { ...envelope })).toBeNull();
  });

  test("Matches directed edge controls, ignores runtime IDs, and separates independent cycles", async () => {
    const positive = (await candidates(await deadlockRecording([1, 0, null, null])))!;
    const first = (await candidates(await deadlockRecording([1, null, null, null], 100)))!;
    const second = (await candidates(await deadlockRecording([null, 0, null, null], 200)))!;
    const crossed = (await candidates(await deadlockRecording([2, null, null, null])))!;
    expect(positive.cycles[0]!.edges).toHaveLength(2);
    expect(positive.cycles[0]!.edges.every((e) => first.controls.includes(e))).toBe(false);
    expect(positive.cycles[0]!.edges.every((e) => [...first.controls, ...second.controls].includes(e))).toBe(true);
    expect(positive.cycles[0]!.edges.some((e) => crossed.controls.includes(e))).toBe(false);

    const dual = await candidates(await deadlockRecording([1, 0, 3, 2]));
    expect(dual?.cycles.map(({ edges }) => edges.length)).toEqual([2, 2]);
  });

  test("Binds source, toolchain, and C preflight identity", async () => {
    const baseline = (await candidates(await deadlockRecording([1, null, null, null])))!.controls[0];
    expect(baseline).toBeDefined();
    for (const mutate of [
      async (input: Input) => {
        const src = input.timeline.sources.find((s) => s.id === "original")!;
        src.text += "\n"; src.sha256 = await digest(src.text);
        await setFixtureCPreflight(input);
        await setFixtureProcessV2(input);
      },
      async (input: Input) => { input.timeline.toolchain = "another compiler"; },
      async (input: Input) => { input.cPreflight!.dependenciesSha256 = "9".repeat(64); await setFixtureProcessV2(input); },
    ]) {
      const changed = await deadlockRecording([1, null, null, null]);
      await mutate(changed);
      const control = (await candidates(changed))?.controls[0];
      expect(control).toBeDefined();
      expect(control).not.toBe(baseline);
    }
  });

  test("Withholds damaged events, truncated channels, duplicate sites, and process boundaries", async () => {
    const eventMutations: Array<(rows: Record<string, unknown>[]) => void> = [
      (rows) => { rows[0]!["site"] = "unrelated"; },
      (rows) => { rows.splice(1, 1); },
      (rows) => { rows[1]!["observationOrder"] = "2"; },
    ];
    for (const mutate of eventMutations) {
      const input = await deadlockRecording([1, 0, null, null]);
      changeEvents(input, mutate);
      expect(await candidates(input)).toBeNull();
    }

    const truncated = await deadlockRecording([1, 0, null, null]);
    truncated.rawChannels!.native.truncated = true;
    expect(await candidates(truncated)).toBeNull();

    const dupSite = await deadlockRecording([1, null, null, null]);
    dupSite.compilerInventory!.sites.push({ ...dupSite.compilerInventory!.sites[8]!, id: 1000013 });
    dupSite.timeline.siteMap.push({ ...dupSite.timeline.siteMap.find(({ id }) => id === "g-c-pthread-1000009")!, id: "g-c-pthread-1000013" });
    dupSite.timeline.instrumentation.siteMapHash = await digest(canonical(dupSite.timeline.siteMap));
    await setFixtureProcessV2(dupSite);
    expect(await candidates(dupSite)).toBeNull();

    const observed = await deadlockRecording([1, 0, null, null]);
    observed.processBoundaryMarker = { version: 1, observed: true };
    expect(await qualification(observed)).toBeNull();
  });

  test("Enforces C custody for C/mixed edges while allowing Rust-only edges without C custody", async () => {
    const cOnly = await deadlockRecording([1, 0, null, null]);
    cOnly.rawChannels!.events.text = cOnly.rawChannels!.events.text.replace(',"cThreadCustodyProvider":"glibc"', "");
    expect(await candidates(cOnly)).toBeNull();

    const rustOnly = await mixedDeadlockRecording([1, 0, null, null], [0, 1, 2, 3]);
    rustOnly.rawChannels!.events.text = rustOnly.rawChannels!.events.text.replace(',"cThreadCustodyProvider":"glibc"', "");
    expect((await candidates(rustOnly))?.cycles).toHaveLength(1);

    const mixed = await mixedDeadlockRecording([1, 0, null, null], [1]);
    expect((await candidates(mixed))?.cycles).toHaveLength(1);
    mixed.rawChannels!.events.text = mixed.rawChannels!.events.text.replace(',"cThreadCustodyProvider":"glibc"', "");
    expect(await candidates(mixed)).toBeNull();

    const mixedNoPreflight = await mixedDeadlockRecording([1, null, null, null], [1]);
    mixedNoPreflight.rawChannels!.events.text = mixedNoPreflight.rawChannels!.events.text.replace(',"cThreadCustodyProvider":"glibc"', "");
    delete mixedNoPreflight.cPreflight;
    mixedNoPreflight.timeline.sources = mixedNoPreflight.timeline.sources.filter(({ id }) => id !== "c-original");
    expect(await candidates(mixedNoPreflight)).toBeNull();
  });
});

describe("Mutex operation, provider receipt, and source boundary qualification", () => {
  type OpInput = Awaited<ReturnType<typeof mutexRecording>>;
  const opCandidates = async (input: OpInput) => {
    const rec = await readRecording(JSON.stringify(input));
    if (!rec.timeline || !rec.native) throw new Error("Expected native recording");
    return { rec, candidates: recordedMutexOperationCandidates(rec.timeline, rec.native.envelope) };
  };
  const targetOp = (result: ReturnType<typeof recordedMutexOperationCandidates>, finding: boolean) =>
    result?.operations.find((op) => op.finding === finding && op.kind === "pthread_mutex_unlock" && op.key.includes("1000004"));

  test("Binds positive and control mutex operations, requires process proof, and withholds gaps", async () => {
    const { rec: posRec, candidates: pos } = await opCandidates(await mutexRecording(true));
    const { candidates: ctrl } = await opCandidates(await mutexRecording(false));
    const posOp = targetOp(pos, true);
    const ctrlOp = targetOp(ctrl, false);
    expect(posOp).toBeDefined();
    expect(ctrlOp?.key).toBe(posOp?.key);
    expect(recordedMutexQualification(posRec.timeline!, posRec.native!.envelope)).toBeNull();

    // Missing source maps, TSan profile, observed process boundary, or truncated journal withhold
    const noMaps = await mutexRecording(false); noMaps.sourceMaps = [];
    expect((await opCandidates(noMaps)).candidates).toBeNull();
    const observed = await mutexRecording(false); observed.processBoundaryMarker!.observed = true;
    expect((await opCandidates(observed)).candidates).toBeNull();
    const truncated = await mutexRecording(true); truncated.rawChannels!.native.truncated = true;
    expect((await opCandidates(truncated)).candidates).toBeNull();

    // Signaled finding is retained without qualifying controls
    const signaled = await mutexRecording(true);
    signaled.timeline.supervisor.termination = "signaled"; signaled.timeline.supervisor.code = "6";
    const sigRes = (await opCandidates(signaled)).candidates;
    expect(targetOp(sigRes, true)).toBeDefined();
    expect(sigRes?.operations.some(({ finding }) => !finding)).toBe(false);

    // Reused mutex generation withholds
    const reused = await mutexRecording(false);
    const rows = reused.rawChannels!.native.text.trimEnd().split("\n").map((l) => JSON.parse(l) as RawNativeRow);
    const extra = rows.map((item, i) => ({ ...item, seq: String(rows.length + i + 1), observationOrder: String(rows.length + i + 2), lockId: "2" }));
    reused.rawChannels!.native.text = [...rows, ...extra].map((r) => JSON.stringify(r)).join("\n") + "\n";
    expect((await opCandidates(reused)).candidates).toBeNull();
  });

  test("Validates provider receipts and replays malformed receipts without qualifying", async () => {
    const input = await mutexRecording(false);
    const rec = await readRecording(JSON.stringify(input));
    const raw = input.rawChannels!.events.text;
    expect(providerReceipt(rec.timeline!, raw)).toEqual({
      buildId: "0123456789abcdef0123456789abcdef01234567", cThreadCustody: true,
    });
    for (const key of ['"libcThreadProvider"', '"\\u006cibcThreadProvider"']) {
      const changed = raw.replace('"libcThreadProvider":"glibc"', `"libcThreadProvider":"other",${key}:"glibc"`);
      expect(providerReceipt(rec.timeline!, changed)).toBeNull();
    }

    const malformed = await mutexRecording(true);
    const events = malformed.rawChannels!.events.text.trimEnd().split("\n").map((l) => JSON.parse(l));
    events[0].libcThreadProviderBuildId = "not-a-build-id";
    malformed.rawChannels!.events.text = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const malformedRec = await readRecording(JSON.stringify(malformed));
    expect(reviewRecording(malformedRec).checks.find(({ id }) => id === "invalid-mutex-operation"))
      .toMatchObject({ status: "incomplete", evaluatedOccurrences: 0, findings: [] });
    const journal = recordedSystemChecks(malformedRec.timeline!, malformedRec.native!.envelope, false).journal;
    expect(recordedMutexJournalAnalysis(malformedRec.timeline!, malformedRec.native!.envelope, journal ?? undefined).findings).toHaveLength(1);
    expect(recordedMutexOperationCandidates(malformedRec.timeline!, malformedRec.native!.envelope)).toBeNull();
  });

  test("Validates mapped source boundaries and rejects missing or conflicting spans", () => {
    const map = (spans: RecordedSourceMap["spans"]): RecordedSourceMap => ({ sourceId: "c", spans });
    expect(mappedBoundary(12, 22, map([{ generatedStart: 10, originalStart: 20, length: 4 }, { generatedStart: 14, originalStart: 24, length: 3 }]))).toBe(true);
    expect(mappedBoundary(15, 25, map([{ generatedStart: 10, originalStart: 20, length: 4 }, { generatedStart: 16, originalStart: 26, length: 3 }]))).toBe(false);
    expect(mappedBoundary(14, 24, map([{ generatedStart: 10, originalStart: 20, length: 4 }, { generatedStart: 14, originalStart: 25, length: 3 }]))).toBe(false);
  });
});
