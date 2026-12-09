// What: Tests core review checks, journal decoding reuse, module coverage, wait sampling explanations, and review summaries.
// Why: Protects src/core/review/{assessments,checks,coverage,findings,recording} and src/core/coverage/module without external services.
// Expected: All six automatic checks report exact statuses, explanations, and findings; unverified or foreign evidence fails closed.

import { describe, expect, spyOn, test } from "bun:test";
import { type CompilerInventory, RUST_PTHREAD_CUSTODY_PROFILE, compilerSiteId } from "../../../src/core/capture/compiler-inventory";
import { moduleCoverage } from "../../../src/core/coverage/module";
import { decodeNativeJournal } from "../../../src/core/journal/records";
import { recordedMutexJournalAnalysis } from "../../../src/core/mutex/recorded/journal";
import { readRecording } from "../../../src/core/recording/index";
import type { DetectorReport, NativeRecordingBundle, RawCaptureChannels } from "../../../src/core/recording/native";
import { recordedSystemChecks } from "../../../src/core/review/checks";
import { assessAnalyses } from "../../../src/core/review/coverage";
import { reviewRecording, reviewSummary, reviewTimeline } from "../../../src/core/review/recording";
import { canonicalSiteMap, sha256, validateTrace } from "../../../src/core/trace";
import { heapRecording } from "../../fixtures/core/heap";
import { addFixtureProcessProof, emptyNativeFixture, raceNativeFixture, waitNativeFixture } from "../../fixtures/core/native";
import { canonical, digest, event, readFixtureData, readFixtureTrace } from "../../fixtures/core/trace";

describe("Review checks, coverage, and module verification", () => {
  const fixtureUrl = new URL("../../fixtures/recordings/c-host.json", import.meta.url);

  async function withProof(bundle: Awaited<ReturnType<typeof emptyNativeFixture>>, reports: DetectorReport[],
    rawChannels: RawCaptureChannels, inventory: CompilerInventory = { sites: [], skipped: [] }): Promise<NativeRecordingBundle> {
    const result: NativeRecordingBundle = { ...bundle, reports, rawChannels, compilerInventory: inventory };
    await addFixtureProcessProof(result);
    return result;
  }

  test("Lists six automatic checks, preserves frozen summaries, and parses native journal once", async () => {
    const trace = await readFixtureTrace(fixtureUrl);
    const rev = reviewTimeline(trace);
    expect(rev.checks.map(({ id }) => id)).toEqual([
      "heap-use-after-free", "double-free", "invalid-free", "data-race", "invalid-mutex-operation", "mutex-deadlock",
    ]);
    expect(rev.analyses.map(({ id }) => id)).toEqual(["application-checks", "external-data-races"]);
    expect(Object.isFrozen(rev.checks)).toBe(true);

    // Journal rows parsed only once during review
    const bundle = await emptyNativeFixture();
    const pid = bundle.timeline.process.nativeId;
    const [init, unlock] = [bundle.timeline.siteMap[0]!.id, bundle.timeline.siteMap[1]!.id];
    const mutex = { pid, tid: pid, address: "1024", size: "40", lockId: "2" };
    const rows = [
      { ...mutex, kind: "lock-created", seq: "1", site: init, status: "0", mode: "pthread-errorcheck" },
      { ...mutex, kind: "lock-release-start", seq: "2", site: unlock, status: "0" },
      { ...mutex, kind: "lock-release-failed", seq: "3", site: unlock, status: "1" },
    ].map((r) => JSON.stringify(r));
    const rawChannels = { events: { text: "", truncated: true }, native: { text: rows.join("\n") + "\n", truncated: false } };
    const rec = await readRecording(JSON.stringify({ ...bundle, observationProfile: "observe", rawChannels }));
    const decoded = decodeNativeJournal(rawChannels.native.text, new Set(bundle.timeline.siteMap.map(({ id }) => id)), false);
    expect(recordedMutexJournalAnalysis(rec.timeline!, rec.native!.envelope, decoded).findings).toHaveLength(1);
    const spy = spyOn(JSON, "parse");
    try {
      reviewRecording(rec);
      expect(spy.mock.calls.filter(([raw]) => rows.includes(raw)).length).toBe(rows.length);
    } finally { spy.mockRestore(); }
  });

  test("Retains check & external detector counts with incomplete process coverage and rejects foreign evidence", async () => {
    const { bundle, report } = await raceNativeFixture();
    const check = bundle.timeline.events.find((e) => e.kind === "check")!;
    bundle.timeline.siteMap.find((s) => s.id === check.siteId)!.checkKind = "predicate";
    check.passed = false;
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));
    const clean = { text: "", truncated: false };
    const rec = await readRecording(JSON.stringify({ ...bundle, observationProfile: "observe-tsan",
      rawChannels: { events: clean, native: clean, tsan: { text: report.raw, truncated: false } } }));

    expect(assessAnalyses(rec.timeline!, rec.native!.envelope)).toMatchObject({
      applicationChecks: { authority: "assessed", observations: 1, failed: 1, coverage: "incomplete" },
      dataRaces: { authority: "assessed", reported: 1, channel: "incomplete" },
    });
    expect(reviewSummary(reviewRecording(rec))).toMatchObject({ processStatus: "incomplete", checkFailures: 1, externalFindings: 1 });

    // Foreign supplemental evidence rejected
    const foreign = reviewTimeline(rec.timeline!, { ...rec.native!.envelope, timeline: { ...rec.timeline!.bundle, runId: "unrelated-run" } });
    expect(foreign.findings.some(({ kind }) => kind === "detector")).toBe(false);
    expect(foreign.coverage.dataRaces).toMatchObject({ reported: 0, channel: "unavailable" });

    // Disabled detector reported explicitly
    const obsBundle = await withProof(await emptyNativeFixture(), [], { events: clean, native: clean });
    const obsRev = reviewRecording(await readRecording(JSON.stringify({ ...obsBundle, observationProfile: "observe" })));
    if (obsRev.kind !== "timeline") throw new Error("Expected timeline");
    expect(obsRev.coverage.dataRaces.channel).toBe("disabled");
    expect(obsRev.analyses).toContainEqual(expect.objectContaining({ id: "external-data-races", status: "not-assessed" }));

    // Plain timeline review without native envelope still retains failed check
    const rawTimeline = await readFixtureData(fixtureUrl);
    const fail = rawTimeline.events.find((e) => e.kind === "check")!;
    fail.passed = false; fail.value = fail.expected === "0" ? "1" : "0";
    const tlRev = reviewTimeline(await validateTrace(JSON.stringify(rawTimeline)));
    expect(tlRev.findings).toContainEqual(expect.objectContaining({ kind: "check", eventId: fail.id, qualification: "process-unproved" }));
  });

  test("Verifies dynamic module loads against raw events and rejects ambiguous JSON keys", async () => {
    const rec = await heapRecording("safe");
    delete rec.compilerInventory!.processBoundaryProfilesV2;
    rec.compilerInventory!.processBoundaryProfiles = ["c"];
    const siteId = "g-c-module-load-1000005";
    rec.compilerInventory!.sites.push({ id: 1000005, language: "c", kind: "module-load", functionName: "work", line: 1, column: 1, atomic: false, volatile: false, operation: "dlopen" });
    rec.timeline.siteMap.push({ ...rec.timeline.siteMap[0]!, id: siteId, label: "dynamic module load" });
    rec.timeline.instrumentation.siteMapHash = await digest(canonical(rec.timeline.siteMap));
    rec.timeline.coverage.eventKinds.push("callsite");
    rec.timeline.events.pop();
    const seq = rec.timeline.events.length + 1;
    rec.timeline.events.push(
      event(`event-77-${seq}`, "t1", String(seq), String(seq), "callsite", siteId, null, { moduleLoad: { phase: "attempt" } }),
      event(`event-77-${seq + 1}`, "t1", String(seq + 1), String(seq + 1), "callsite", siteId, null, { moduleLoad: { phase: "result", succeeded: true } }),
      event(`event-77-${seq + 2}`, "t1", String(seq + 2), String(seq + 2), "threadend", null, null),
    );
    const lines = rec.rawChannels!.events.text.trim().split("\n");
    lines.pop();
    lines.push(
      JSON.stringify({ pid: "77", tid: "77", seq: String(seq), kind: "callsite", site: siteId, value: "0", extra: "0" }),
      JSON.stringify({ pid: "77", tid: "77", seq: String(seq + 1), kind: "callsite", site: siteId, value: "1", extra: "1" }),
      JSON.stringify({ pid: "77", tid: "77", seq: String(seq + 2), kind: "threadend", site: null, value: null }),
    );
    rec.rawChannels!.events.text = `${lines.join("\n")}\n`;
    const imported = await readRecording(JSON.stringify(rec));
    expect(moduleCoverage(imported.timeline!, imported.native!.envelope)?.verifiedSuccessfulLoad).toBe(true);
    const dup = structuredClone(imported.native!.envelope);
    dup.rawChannels!.events.text = dup.rawChannels!.events.text.replace('"value":"1","extra":"1"', '"value":"0","\\u0076alue":"1","extra":"1"');
    expect(moduleCoverage(imported.timeline!, dup)?.verifiedSuccessfulLoad).toBe(false);
    expect(reviewSummary(reviewRecording(imported)).verifiedModuleLoad).toBe(false);
  });
});

describe("Mutex and wait sampling review explanations", () => {
  test("Explains skipped mutex/condvar sites, unobserved sites, and wait sampling failure stages", async () => {
    const bundle = await emptyNativeFixture();
    const skippedInv = { sites: [], skipped: [{ language: "c", functionName: "worker", line: 1, column: 1, operation: "pthread_mutex_unlock", reason: "unsupported-control-flow" }] };
    const empty = { events: { text: "", truncated: false }, native: { text: "", truncated: false } };
    const skippedRec = await readRecording(JSON.stringify({ ...bundle, compilerInventory: skippedInv, rawChannels: empty }));
    expect(reviewRecording(skippedRec).checks.find(({ id }) => id === "invalid-mutex-operation"))
      .toMatchObject({ status: "incomplete", findings: [], reason: expect.stringContaining("pthread_mutex_unlock") });

    for (const [failure, phrase] of [
      ["sample-failed", "candidate wait cycle"],
      ["no-futex-sleeper", "sleeping in a futex"],
      ["no-candidate-cycle", "did not contain a candidate wait cycle"],
      ["snapshot-rejected", "did not verify a supported mutex wait cycle"],
      ["no-mutex-records", "No mutex records"],
      ["no-qualified-wait", "sampling stage is unknown"],
    ] as const) {
      const rec = await readRecording(JSON.stringify({ ...bundle, rawChannels: empty, waitSamplingFailure: failure }));
      expect(reviewRecording(rec).checks.find(({ id }) => id === "mutex-deadlock")?.reason, failure).toContain(phrase);
    }

    // Contradictory wait sampling failure on a witnessed cycle rejects
    const { bundle: witnessed } = await waitNativeFixture();
    await expect(readRecording(JSON.stringify({ ...witnessed, waitSamplingFailure: "sample-failed" }))).rejects.toThrow(/contradictory wait sampling/i);
  });

  test("Verifies rejected mutex custody details against retained journal and rejects contradictory custody claims", async () => {
    const bundle = await emptyNativeFixture();
    const pid = bundle.timeline.process.nativeId;
    const site = bundle.timeline.siteMap[0]!.id;
    const custody = { mutexes: [{ pid: Number(pid), lockId: "1", address: "4096", site, reason: "missing-custody-proof", reasonSite: site }], omitted: 0 };
    const creation = { kind: "lock-created", pid, tid: pid, seq: "1", status: "0", lockId: "1", address: "4096", site, size: "40", mode: "pthread-default" };

    // Verified custody rejection renders mutex details
    const ok = await readRecording(JSON.stringify({ ...bundle, waitSamplingFailure: "snapshot-custody-unqualified", waitCustodyRejection: custody,
      rawChannels: { events: { text: "", truncated: false }, native: { text: JSON.stringify(creation) + "\n", truncated: false } } }));
    const okReason = reviewRecording(ok).checks.find(({ id }) => id === "mutex-deadlock")?.reason;
    expect(okReason).toContain(`mutex 1 (process ${pid}, address 4096, site ${site})`);

    // Unverified (wrong address or truncated) withholds details
    const wrong = await readRecording(JSON.stringify({ ...bundle, waitSamplingFailure: "candidate-custody-unqualified", waitCustodyRejection: custody,
      rawChannels: { events: { text: "", truncated: false }, native: { text: JSON.stringify({ ...creation, address: "8192" }) + "\n", truncated: false } } }));
    expect(reviewRecording(wrong).checks.find(({ id }) => id === "mutex-deadlock")?.reason).toContain("could not be verified from the retained journal");

    // Unbound evidence fails closed in recordedSystemChecks
    const rustOps = ["pthread_mutex_init", "pthread_mutex_lock", "pthread_mutex_unlock", "pthread_mutex_destroy"] as const;
    const rustSites = [1, 2].flatMap((g) => rustOps.map((op, i) => ({ id: 2000000 + g * 4 + i, kind: "pthread" as const, language: "rust" as const,
      functionName: "w", line: 1, column: g * 4 + i, atomic: false as const, volatile: false as const, operation: op, abi: "c" as const, rustPthreadCustody: g })));
    for (const s of rustSites) bundle.timeline.siteMap.push({ ...bundle.timeline.siteMap[0]!, id: compilerSiteId(s) });
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));
    const trace = await validateTrace(JSON.stringify(bundle.timeline));
    const unbound = { ...bundle, reports: [], compilerInventory: { sites: rustSites, skipped: [], rustPthreadCustodyProfile: RUST_PTHREAD_CUSTODY_PROFILE },
      compilerObserver: { llvm: "23.1.5" as const, passSha256: "a".repeat(64), bridgeSha256: "b".repeat(64) },
      rawChannels: { events: { text: "", truncated: false }, native: { text: "", truncated: false } },
      waitSamplingFailure: "candidate-custody-unqualified" as const,
      waitCustodyRejection: { mutexes: [{ pid: Number(pid), lockId: "1", address: "4096", site: compilerSiteId(rustSites[0]!), reason: "operation-mismatch" as const, reasonSite: compilerSiteId(rustSites[5]!) }], omitted: 0 } };
    expect(recordedSystemChecks(trace, unbound, false).checks.find(({ id }) => id === "mutex-deadlock")?.reason).toContain("not bound to this validated recording");

    // Contradictory custody attachment rejects
    await expect(readRecording(JSON.stringify({ ...bundle, waitSamplingFailure: "snapshot-custody-unqualified" }))).rejects.toThrow(/custody rejection/i);
    await expect(readRecording(JSON.stringify({ ...bundle, waitSamplingFailure: "snapshot-rejected", waitCustodyRejection: custody }))).rejects.toThrow(/custody rejection/i);
  });
});
