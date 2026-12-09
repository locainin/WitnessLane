// What: Tests detector channel/review coverage, native mutex coverage accounting, and retained failed-check validation.
// Why: Protects src/core/coverage/detector, src/core/evidence/failed-checks, and mutex coverage invariants without external services.
// Expected: Channel statuses, mutex counts, and process-bound failed checks classify cleanly; ambiguous or unproved inputs fail closed.

import { describe, expect, test } from "bun:test";
import { detectorChannelStatus } from "../../../src/core/coverage/detector";
import { additionalFailedChecks } from "../../../src/core/evidence/failed-checks";
import { canonicalRecording, readRecording, validateRecording } from "../../../src/core/recording/index";
import { reviewRecording } from "../../../src/core/review/recording";
import { canonicalSiteMap, sha256 } from "../../../src/core/trace";
import { recordingOutcome } from "../../../src/server/capture-outcome";
import { analyzeRawMutexJournal } from "../../fixtures/core/mutex";
import { addFixtureProcessProof, emptyNativeFixture, raceNativeFixture } from "../../fixtures/core/native";

describe("Detector channel and review coverage", () => {
  const clean = { text: "", truncated: false };

  test("Classifies detector channel statuses across exits, reports, missing channels, truncation, and runtime failures", async () => {
    const empty = await emptyNativeFixture();
    for (const [termination, code, expected] of [
      ["exited", "0", "no-report"], ["exited", "1", "incomplete"], ["exited", "66", "incomplete"],
      ["signaled", "9", "incomplete"], ["timeout", null, "incomplete"],
    ] as const) {
      const input = structuredClone(empty);
      Object.assign(input.timeline.supervisor, { termination, code });
      expect(detectorChannelStatus({ ...input, reports: [], observationProfile: "observe-tsan",
        rawChannels: { events: clean, native: clean, tsan: clean } })).toBe(expected);
    }

    expect(detectorChannelStatus({ ...empty, reports: [], observationProfile: "observe", rawChannels: { events: clean, native: clean } })).toBe("disabled");
    expect(detectorChannelStatus({ ...empty, reports: [], observationProfile: "observe-tsan", rawChannels: { events: clean, native: clean } })).toBe("incomplete");

    const { bundle, report } = await raceNativeFixture();
    bundle.timeline.supervisor.code = "66";
    const reported = { ...bundle, reports: [report], observationProfile: "observe-tsan" as const,
      rawChannels: { events: clean, native: clean, tsan: { text: report.raw, truncated: false } } };
    expect(detectorChannelStatus(reported)).toBe("reported");
    expect(detectorChannelStatus({ ...reported, output: { ...reported.output, truncated: { ...reported.output.truncated, stderr: true } } })).toBe("incomplete");
    expect(detectorChannelStatus({ ...reported, output: { ...reported.output, stderr: "FATAL: ThreadSanitizer: startup failed\n" } })).toBe("runtime-failure");
  });

  test("Withholds detector silence for unproved runs while retaining raw reports and runtime failure diagnostics", async () => {
    const empty = await emptyNativeFixture();
    empty.timeline.supervisor = { termination: "exited", code: "0", completeness: "complete", reason: null };
    const claimed = { ...empty, reports: [], observationProfile: "observe-tsan" as const,
      rawChannels: { events: clean, native: clean, tsan: clean } };
    await addFixtureProcessProof(claimed);
    const rev = reviewRecording(await readRecording(JSON.stringify(claimed)));
    if (rev.kind !== "timeline") throw new Error("Expected timeline review");
    expect(rev.coverage.dataRaces).toMatchObject({ authority: "assessed", reported: 0, channel: "incomplete", detector: { channel: "no-report" } });

    const { bundle, report } = await raceNativeFixture();
    bundle.timeline.supervisor.code = "66";
    bundle.output.stderr += "FATAL: ThreadSanitizer: runtime initialization failed\n";
    const fatal = { ...bundle, observationProfile: "observe-tsan" as const,
      rawChannels: { events: clean, native: clean, tsan: { text: report.raw, truncated: false } } };
    await addFixtureProcessProof(fatal);
    const fatalRev = reviewRecording(await readRecording(JSON.stringify(fatal)));
    if (fatalRev.kind !== "timeline") throw new Error("Expected timeline review");
    expect(fatalRev.coverage.dataRaces).toMatchObject({ reported: 1, channel: "incomplete", detector: { channel: "runtime-failure" } });
    expect(fatalRev.findings.filter(({ engine }) => engine === "external-detector")).toEqual([expect.objectContaining({ qualification: "process-unproved" })]);
  });
});

describe("Native mutex coverage", () => {
  type Row = Record<string, string>;
  const sites = new Set(["create", "lock", "unlock", "destroy"]);
  const rec = (kind: string, seq: number, site: string, extra: Row = {}): Row => ({
    kind, seq: String(seq), site, pid: "1", tid: "1", lockId: "1", address: "1024", size: "40", status: "0", ...extra,
  });
  const journal = (...rows: Row[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const create = () => rec("lock-created", 1, "create", { mode: "pthread-errorcheck" });
  const req = () => rec("lock-request", 2, "lock");
  const acq = () => rec("lock-acquired", 3, "lock");

  test("Counts evaluated operations, retains pre-loss findings, and withholds post-loss/unknown/contradictory journals", () => {
    const ok = journal(create(), req(), acq(), rec("lock-release-start", 4, "unlock"), rec("lock-released", 5, "unlock"), rec("lock-destroyed", 6, "destroy"));
    expect(analyzeRawMutexJournal(ok, sites, { pid: "1", truncated: false })).toMatchObject({ evaluatedOperations: 3, findings: [], status: "incomplete" });

    // Pre-loss finding retained; post-loss finding withheld
    const preLoss = journal(create(), req(), acq(), rec("lock-request", 4, "lock"), rec("lock-failed", 5, "lock", { status: "35" }),
      rec("lock-release-start", 6, "unlock"), rec("lock-released", 8, "unlock"));
    expect(analyzeRawMutexJournal(preLoss, sites, { pid: "1", truncated: false }).findings.map((f) => f.subtype)).toEqual(["rejected-relock"]);

    const postLoss = journal(create(), req(), acq(), rec("lock-request", 5, "lock"), rec("lock-failed", 6, "lock", { status: "35" }));
    expect(analyzeRawMutexJournal(postLoss, sites, { pid: "1", truncated: false }).findings).toEqual([]);

    // Unknown mode unassessed; poisoned Rust guard counted; duplicate seq or reused lock ID rejected
    const unk = journal({ ...create(), mode: "pthread-unknown" }, req(), acq(), rec("lock-release-start", 4, "unlock"), rec("lock-released", 5, "unlock"));
    expect(analyzeRawMutexJournal(unk, sites, { pid: "1", truncated: false }).evaluatedOperations).toBe(0);
    const poisoned = journal({ ...create(), mode: "rust-std-mutex" }, req(), { ...acq(), status: "1" }, rec("lock-release-start", 4, "unlock"), rec("lock-released", 5, "unlock"));
    expect(analyzeRawMutexJournal(poisoned, sites, { pid: "1", truncated: false }).evaluatedOperations).toBe(2);
    const dupSeq = journal(create(), req(), acq(), rec("lock-release-start", 4, "unlock"), rec("lock-released", 5, "unlock"), rec("lock-released", 5, "unlock"));
    expect(analyzeRawMutexJournal(dupSeq, sites, { pid: "1", truncated: false }).evaluatedOperations).toBe(0);
  });
});

describe("Retained failed checks", () => {
  async function fixture() {
    const bundle = await emptyNativeFixture();
    const site = bundle.timeline.siteMap.find(({ id }) => bundle.timeline.events.some((e) => e.kind === "check" && e.siteId === id))!;
    site.checkKind = "predicate";
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));
    const line = { kind: "check", site: site.id, tid: "717", seq: "400", ns: "2", scope: "0", parent: "0", value: "0", extra: "1", observationOrder: "901" };
    const ch = { text: "", truncated: true };
    return { bundle: { ...bundle, rawChannels: { events: ch, native: ch, failedChecks: { text: "", truncated: false } } }, line };
  }

  test("Requires bound PID for retained checks, keeps bound rows beside foreign rows, and preserves outcome semantics", async () => {
    const { bundle, line } = await fixture();
    const pid = bundle.timeline.process.nativeId;
    const foreignPid = String(BigInt(pid) + 1n);

    // Matching PID retained cleanly
    bundle.rawChannels.failedChecks.text = JSON.stringify({ ...line, pid }) + "\n";
    const valid = await validateRecording(JSON.stringify(bundle), "supervised");
    if (valid.kind !== "native") throw new Error("Expected native");
    expect(valid.trace.additionalFailedChecks).toEqual([{ site: line.site, pid, tid: "717", seq: "400", value: "0", extra: "1" }]);
    expect(recordingOutcome(canonicalRecording(valid), { kind: "incomplete" })).toEqual({ kind: "incomplete" });

    // Foreign/unbound rows alongside bound row keep the bound check and flag invalidRetainedChecks
    bundle.rawChannels.failedChecks.text = [{ ...line, pid }, line, { ...line, pid: foreignPid, seq: "401" }].map((r) => JSON.stringify(r)).join("\n") + "\n";
    const mixed = await readRecording(JSON.stringify(bundle));
    expect(mixed.native?.additionalFailedChecks).toHaveLength(1);
    expect(mixed.native?.invalidRetainedChecks).toBe(true);
    const rev = reviewRecording(mixed);
    if (rev.kind !== "timeline") throw new Error("Expected timeline");
    expect(rev.coverage.applicationChecks).toMatchObject({ coverage: "incomplete", invalidRetainedChannel: true });
  });

  test("Rejects unsupported/duplicate/ambiguous failed checks, decodes int32 operands, and guards reused thread IDs", async () => {
    const { bundle, line } = await fixture();
    const pid = bundle.timeline.process.nativeId;
    const bound = { ...line, pid };

    for (const bad of [{ ...bound, site: "missing" }, { ...bound, value: "1" }, { ...bound, seq: "0" }]) {
      bundle.rawChannels.failedChecks.text = JSON.stringify(bad) + "\n";
      await expect(validateRecording(JSON.stringify(bundle))).rejects.toThrow("failed check");
    }
    const validLine = JSON.stringify(bound) + "\n";
    bundle.rawChannels.failedChecks.text = validLine.replace('"value":"0"', '"\\u0076alue":"1","value":"0"');
    await expect(readRecording(JSON.stringify(bundle))).rejects.toThrow("Invalid retained failed check");

    // Signed int32 operand decoding
    const eq = { ...bundle.timeline.siteMap.find((s) => s.id === line.site)!, id: "signed-eq", checkKind: "equality" as const, checkEncoding: "int32" as const };
    bundle.timeline.siteMap.push(eq);
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));
    bundle.rawChannels.failedChecks.text = JSON.stringify({ ...bound, site: eq.id, value: "4294967294", extra: "1" }) + "\n";
    const decoded = await validateRecording(JSON.stringify(bundle));
    expect(decoded.kind === "native" && decoded.trace.additionalFailedChecks[0]).toMatchObject({ value: "-2", extra: "1" });

    // Reused native thread ID ambiguity throws
    const nativeId = bundle.timeline.threads[0]!.nativeId;
    const existing = bundle.timeline.events.find((e) => e.threadId === bundle.timeline.threads[0]!.id && e.kind === "check")!;
    const secondThread = { ...bundle.timeline.threads[0]!, id: "reused-native-id" };
    bundle.timeline.threads.push(secondThread);
    const row = { ...bound, site: existing.siteId!, tid: nativeId, seq: existing.sequence, value: "0", extra: "1" };
    bundle.timeline.events = [
      { ...existing, kind: "check", passed: false, value: "0", expected: "1" },
      { ...existing, id: "reused-event", threadId: secondThread.id, kind: "check", passed: true, value: "1", expected: "1" },
    ];
    expect(() => additionalFailedChecks(JSON.stringify(row) + "\n", bundle.timeline, true)).toThrow("ambiguous native thread identity");
  });
});
