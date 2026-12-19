// What: Tests process boundary coverage, local witness authority, escape containment, and review containment.
// Why: Protects src/core/coverage/process-boundary and fail-closed containment across checks and findings.
// Expected: Complete supervised closure admits checks; missing proof, foreign snapshots, or observed boundaries fail closed.

import { describe, expect, test } from "bun:test";
import type { CompilerInventory } from "../../../src/core/capture/compiler-inventory";
import { detectorStatus } from "../../../src/core/coverage/detector";
import { assessLocalWitnessAuthority, assessProcessBoundaryCoverage, processBoundaryCoverageGap, supervisedLaunchClosed } from "../../../src/core/coverage/process-boundary";
import { recordedHeapQualification } from "../../fixtures/qualification/heap";
import { closedRaceCoverageGap } from "../../../src/core/race/recorded/coverage";
import { LaunchReceiptV2Schema } from "../../../src/core/recording/launch-receipt-v2";
import { readRecording } from "../../../src/core/recording/index";
import { replay } from "../../../src/core/replay/index";
import { recordedFindings, reviewRecording, reviewSummary, reviewTimeline } from "../../../src/core/review/recording";
import { canonicalJson, canonicalSiteMap, sha256 } from "../../../src/core/trace";
import { recordingOutcome } from "../../../src/server/capture-outcome";
import { handleRequest } from "../../../tools/standalone/protocol";
import { heapRecording } from "../../fixtures/core/heap";
import { raceNativeFixture, setFixtureProcessV2, waitNativeFixture } from "../../fixtures/core/native";

describe("Process boundary coverage and local witness authority", () => {
  test("Distinguishes imported vs supervised claims, missing/mismatched evidence, and complete launch closure", async () => {
    const input = await heapRecording("uaf");
    for (const provenance of ["imported", "supervised"] as const) {
      const rec = await readRecording(JSON.stringify(input), provenance);
      expect(rec.native!.semanticConsistency).toBe("consistent");
      expect(assessProcessBoundaryCoverage(rec.native!.envelope, rec.timeline!)).toEqual({
        status: "incomplete", reasons: provenance === "imported" ? ["unknown-producer", "unverified-launch"] : ["unverified-launch"],
      });
      expect(recordedHeapQualification(rec.timeline!, rec.native!.envelope)).toBeNull();
      const rev = reviewRecording(rec);
      expect(rev.findings).toEqual([expect.objectContaining({ kind: "native", checkId: "heap-use-after-free", qualification: "process-unproved" })]);
      expect(rev.checks.find(({ id }) => id === "heap-use-after-free")).toMatchObject({ status: "incomplete", findings: [] });
    }

    // Mismatched validated snapshot fails closed
    const first = await readRecording(JSON.stringify(input), "supervised");
    const second = await readRecording(JSON.stringify(input), "supervised");
    expect(assessProcessBoundaryCoverage(undefined, first.timeline!)).toEqual({ status: "incomplete", reasons: ["missing-recording"] });
    expect(assessProcessBoundaryCoverage(second.native!.envelope, first.timeline!)).toEqual({ status: "incomplete", reasons: ["mismatched-recording"] });
    expect(reviewTimeline(first.timeline!, second.native!.envelope).findings).toEqual([]);

    // Missing marker / profile / build proof / truncated channel report explicit reasons
    for (const [mutate, reason] of [
      [(x: typeof input) => { delete x.processBoundaryMarker; }, "missing-marker"],
      [(x: typeof input) => { delete x.compilerInventory!.processBoundaryProfilesV2; }, "missing-profile"],
      [(x: typeof input) => { delete x.buildProofV2; }, "missing-build-proof"],
      [(x: typeof input) => { x.buildProofV2!.manifest.runId = "other"; }, "inconsistent-build-proof"],
      [(x: typeof input) => { x.rawChannels!.events.truncated = true; }, "incomplete-recording"],
    ] as const) {
      const copy = structuredClone(input); mutate(copy);
      const rec = await readRecording(JSON.stringify(copy), "supervised");
      expect(assessProcessBoundaryCoverage(rec.native!.envelope, rec.timeline!).reasons).toContain(reason);
    }
  });

  test("Admits locally proved supervised findings with prelaunchIdentity and closes process boundary with launchReceipt", async () => {
    const uaf = await heapRecording("uaf");
    uaf.prelaunchIdentity = { version: 1, runId: uaf.timeline.runId, executableSha256: uaf.binarySha256!,
      interpreter: { kind: "dynamic", sha256: "a".repeat(64), buildId: "a".repeat(40), profileSha256: null }, complete: false };

    const sup = await readRecording(JSON.stringify(uaf), "supervised");
    expect(assessLocalWitnessAuthority(sup.native!.envelope, sup.timeline!)).toEqual({ qualified: true, reasons: [] });
    const rev = reviewRecording(sup);
    expect(rev.findings[0]?.qualification).toBeUndefined();
    expect(rev.checks.find(({ id }) => id === "heap-use-after-free")).toMatchObject({ status: "finding", evaluatedOccurrences: 1 });
    expect(rev.checks.find(({ id }) => id === "double-free")?.status).toBe("incomplete");

    // Imported provenance still withholds; observed boundary overrides local authority even when supervised
    const imp = await readRecording(JSON.stringify(uaf), "imported");
    expect(assessLocalWitnessAuthority(imp.native!.envelope, imp.timeline!)).toEqual({ qualified: false, reasons: ["unknown-producer"] });
    const esc = structuredClone(uaf); esc.processBoundaryMarker = { version: 1, observed: true };
    const escRec = await readRecording(JSON.stringify(esc), "supervised");
    expect(assessLocalWitnessAuthority(escRec.native!.envelope, escRec.timeline!)).toEqual({ qualified: false, reasons: ["observed-boundary"] });
    expect(reviewRecording(escRec).findings).toEqual([]);

    // Full supervised prelaunch + expectedLaunch + launchReceipt closes process boundary
    const safe = await heapRecording("safe");
    const proof = safe.buildProofV2!;
    const executable = { role: "executable" as const, sha256: safe.binarySha256!, required: true };
    const interpreter = { role: "interpreter" as const, sha256: "a".repeat(64), required: true };
    proof.expectedLaunch = { version: 2, runId: safe.timeline.runId, planSha256: proof.manifest.launch, objects: [executable, interpreter], complete: false };
    proof.manifest.expectedLaunch = await sha256(canonicalJson(proof.expectedLaunch));
    safe.captureResources!.buildEvidence!.manifest = await sha256(canonicalJson(proof.manifest));
    safe.prelaunchIdentity = { version: 1, runId: safe.timeline.runId, executableSha256: safe.binarySha256!,
      interpreter: { kind: "dynamic", sha256: interpreter.sha256, buildId: "a".repeat(40), profileSha256: null }, complete: false };
    safe.launchReceipt = { version: 2, runId: safe.timeline.runId, pid: safe.timeline.process.nativeId,
      executableSha256: safe.binarySha256!, objects: [executable, interpreter], channelSha256: "f".repeat(64),
      vdso: { sha256: "b".repeat(64), kernel: "6.1.0-test" }, complete: false };
    // Only a bounded, unique thread history containing the launched process is admissible
    const pid = safe.launchReceipt.pid;
    const receipt = (threads: string[]) => ({ ...safe.launchReceipt, taskHistory: { version: 1, producer: "linux-perf", threads } });
    expect(LaunchReceiptV2Schema.safeParse(receipt([pid])).success).toBe(true);
    for (const invalid of [[], [pid, pid], ["0", pid], [String(Number(pid) + 1)]]) {
      expect(LaunchReceiptV2Schema.safeParse(receipt(invalid)).success).toBe(false);
    }
    const closed = await readRecording(JSON.stringify(safe), "supervised");
    expect(assessProcessBoundaryCoverage(closed.native!.envelope, closed.timeline!)).toEqual({ status: "complete", reasons: [] });
    expect(supervisedLaunchClosed(closed.native!.envelope, closed.timeline!)).toBe(true);
    expect(processBoundaryCoverageGap(closed.native!.envelope, closed.timeline!)).toBe(false);
  });
});

describe("Process escape and review containment", () => {
  const skippedBoundary: Pick<CompilerInventory, "sites" | "skipped"> = {
    sites: [], skipped: [{ language: "c", functionName: "main", line: 0, column: 0, operation: "process-boundary", reason: "unsupported-operation" }],
  };

  test("Withholds heap, wait, race, and check findings after an observed boundary while keeping raw diagnostics", async () => {
    const uaf = await heapRecording("uaf");
    const observed = { ...uaf, processBoundaryMarker: { version: 1 as const, observed: true } };
    const rec = await readRecording(JSON.stringify(observed));
    expect(rec.timeline?.bundle.events).toEqual([]);
    const rev = reviewRecording(rec);
    expect(rev.checks.every((c) => c.status === "incomplete" && c.findings.length === 0 && /process boundary was observed/i.test(c.reason ?? ""))).toBe(true);
    expect(rev.findings).toEqual([]);

    // Wait cycle report demotes to diagnosticReports after observed boundary
    const { bundle, evidence, report } = await waitNativeFixture();
    const pass = { id: "compiler-pass-cpp", text: "pass", sha256: await sha256("pass") };
    const bridge = { id: "compiler-probe-c", text: "bridge", sha256: await sha256("bridge") };
    bundle.timeline.sources.push(pass, bridge);
    const waitObs = await readRecording(JSON.stringify({
      ...bundle, compilerObserver: { llvm: "23.1.5", passSha256: pass.sha256, bridgeSha256: bridge.sha256 },
      compilerInventory: { sites: [], skipped: [] }, rawChannels: { events: { text: "", truncated: false }, native: { text: evidence.probes, truncated: false } },
      processBoundaryMarker: { version: 1, observed: true },
    }));
    expect(waitObs.native?.envelope.reports).toEqual([]);
    expect(waitObs.native?.diagnosticReports).toEqual([{ producer: "linux-futex-snapshot", text: report.raw }]);

    // Detector runtime failure still detected alongside observed boundary; race admission blocked
    const safe = await heapRecording("safe");
    safe.compilerInventory!.skipped = skippedBoundary.skipped;
    await setFixtureProcessV2(safe);
    const tsanRec = await readRecording(JSON.stringify({
      ...safe, observationProfile: "observe-tsan", captureOptions: { profile: "observe-tsan" },
      rawChannels: { ...safe.rawChannels!, tsan: { text: "FATAL: ThreadSanitizer: failed", truncated: false } },
      processBoundaryMarker: { version: 1, observed: true },
    }));
    expect(detectorStatus(tsanRec.native!.envelope, tsanRec.timeline!)).toBe("runtime-failure");
    expect(closedRaceCoverageGap(tsanRec.timeline!, tsanRec.native!.envelope.compilerInventory!, "closed-c", tsanRec.native!.envelope)).toContain("process boundary");

    // Malformed marker receipts fail closed
    for (const bad of [
      { processBoundaryMarker: { version: 2, observed: false } },
      { processBoundaryMarker: { version: 1, observed: false }, compilerObserver: undefined },
      { compilerInventory: { ...safe.compilerInventory!, processBoundaryProfiles: ["c"], processBoundaryProfilesV2: ["c"] } },
    ]) await expect(readRecording(JSON.stringify({ ...safe, ...bad }))).rejects.toThrow();
  });

  test("Retains recorded checks and external reports with process gap identically across provenance", async () => {
    const { bundle, report } = await raceNativeFixture();
    const check = bundle.timeline.events.find((i) => i.kind === "check")!;
    Object.assign(check, { passed: false, value: "0", expected: "1" });
    bundle.timeline.siteMap.find((i) => i.id === check.siteId)!.checkKind = "predicate";
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));

    const bytes = JSON.stringify(bundle);
    const impRec = await readRecording(bytes, "imported");
    const supRec = await readRecording(bytes, "supervised");
    const impRev = reviewRecording(impRec);
    const supRev = reviewRecording(supRec);
    if (impRev.kind !== "timeline" || supRev.kind !== "timeline") throw new Error("Expected timeline");

    expect(impRev.findings).toEqual(supRev.findings);
    expect(recordedFindings(impRec.timeline!, impRec.native!.envelope)).toEqual(impRev.findings);
    expect(impRev.findings).toContainEqual({ kind: "check", origin: "recorded-check", engine: "witnesslane", eventId: check.id, qualification: "process-unproved" });
    expect(impRev.findings).toContainEqual({ kind: "detector", origin: "detector-report", engine: "external-detector", family: "data-race", reportId: report.id, index: 0, qualification: "process-unproved" });
    expect(replay(impRec.timeline!, impRec.timeline!.orderedEvents.length).findings).toContainEqual({ eventId: check.id, actual: "0", expected: "1", qualification: "process-unproved" });
    expect(reviewSummary(impRev)).toMatchObject({ findings: 2, checkFailures: 1, externalFindings: 1, independentFindings: 0, evidenceIncomplete: true });
    expect(recordingOutcome(impRec, { kind: "incomplete" })).toEqual({ kind: "incomplete" });
    expect(await handleRequest({ op: "review", recording: bundle })).toEqual({ ok: true, ...reviewSummary(impRev) });
  });
});
