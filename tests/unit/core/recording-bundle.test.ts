// What: Tests recording JSON parsing, canonical/native/companion envelopes, compiler/detector validation, command audits, and provenance wire checks.
// Why: Protects src/core/recording/{index,input,native,companion,compiler-validation,reports,provenance} without external services.
// Expected: Valid recordings normalize cleanly; duplicate keys, mismatched compiler/detector evidence, or tampered provenance fail closed.

import { describe, expect, test } from "bun:test";
import type { CommandAudit } from "../../../src/core/capture/command-audit";
import { detectorCoverageIncomplete } from "../../../src/core/coverage/detector";
import { processBoundaryCoverageGap } from "../../../src/core/coverage/process-boundary";
import { readRecording, validateRecording } from "../../../src/core/recording/index";
import { readRecordingJson } from "../../../src/core/recording/input";
import { type ProvenanceWireRecord, assessProvenanceWire, provenanceEventsMatchRaw } from "../../../src/core/recording/provenance";
import { reviewRecording } from "../../../src/core/review/recording";
import { canonicalSiteMap, sha256 } from "../../../src/core/trace";
import { provenanceRecording } from "../../fixtures/core/heap";
import { emptyNativeFixture, raceNativeFixture } from "../../fixtures/core/native";
import { companionFixture, event, fixture, readFixtureData, recordingJson } from "../../fixtures/core/trace";

describe("Recording input, canonical forms, and command audit", () => {
  test("Rejects duplicate/escaped JSON keys and enforces canonical recording versions and profiles", async () => {
    const reject = (msg: string): never => { throw new Error(msg); };
    for (const bad of ['{"a":1,"a":2}', '{"outer":{"a":1,"a":1}}', '{"a":1,"\\u0061":2}']) {
      expect(() => readRecordingJson(bad, reject)).toThrow(/duplicate/i);
    }
    expect(readRecordingJson('{"a":{"x":1},"b":{"x":2}}', reject)).toEqual({ a: { x: 1 }, b: { x: 2 } });

    const nativeStr = JSON.stringify(await emptyNativeFixture());
    const dup = nativeStr.replace('"termination":"exited"', '"termination":"timeout","termination":"exited"');
    await expect(readRecording(dup)).rejects.toThrow(/duplicate JSON keys/i);

    const tl = await fixture();
    const tlRec = await readRecording(recordingJson(tl));
    expect(tlRec).toMatchObject({ kind: "timeline", runId: tl.runId, native: null });
    expect(Object.isFrozen(tlRec)).toBe(true);

    // Observer profile ignores stderr detector text but rejects tsan channel or mismatched captureOptions
    const obs = await emptyNativeFixture();
    obs.output.stderr = "FATAL: ThreadSanitizer: sample text";
    const obsRec = await readRecording(JSON.stringify({ ...obs, observationProfile: "observe" }), "supervised");
    expect(obsRec.native?.provenance).toBe("supervised");
    expect(detectorCoverageIncomplete(obsRec.native!.envelope)).toBe(false);
    const empty = { text: "", truncated: false };
    await expect(readRecording(JSON.stringify({ ...obs, observationProfile: "observe", rawChannels: { events: empty, native: empty, tsan: empty } }))).rejects.toThrow(/observer-only/);
    await expect(readRecording(JSON.stringify({ ...obs, observationProfile: "observe", captureOptions: { profile: "observe-tsan" } }))).rejects.toThrow(/profile/);

    // Unsupported v1 and invalid versions fail closed
    const old = JSON.stringify(await readFixtureData("tests/fixtures/recordings/c-host.json"));
    await expect(readRecording(old)).rejects.toThrow(/no supported version/i);
    await expect(readRecording('{"schemaVersion":7}')).rejects.toThrow();
  });

  test("Validates command audits and rejects invalid or oversized audits", async () => {
    const tl = await readFixtureData<{ runId: string; commandAudit?: unknown }>("tests/fixtures/recordings/c-host.json");
    const audit: CommandAudit = { scope: "directly-supervised", runId: tl.runId, commands: [
      { phase: "build", argv: ["cc", "-c", "/tmp/work/source.c"] },
      { phase: "record", argv: ["/tmp/work/instrumented"] },
    ] };
    expect((await validateRecording(recordingJson({ ...tl, commandAudit: audit }))).trace.bundle.commandAudit).toEqual(audit);
    for (const bad of [
      { ...audit, runId: "wrong-run" },
      { ...audit, commands: [] },
      { ...audit, commands: [{ phase: "build", argv: ["cc"], env: { SECRET: "hidden" } }] },
      { ...audit, commands: [{ phase: "build", argv: ["x".repeat(2049)] }] },
    ]) await expect(validateRecording(recordingJson({ ...tl, commandAudit: bad }))).rejects.toThrow();
  });
});

describe("Native compiler and detector envelope validation", () => {
  test("Validates compiler atomic/RMW sites, observer provenance, and rejects inventory mismatches", async () => {
    const bundle = await emptyNativeFixture();
    const pass = { id: "compiler-pass-cpp", text: "observer pass", sha256: await sha256("observer pass") };
    const bridge = { id: "compiler-probe-c", text: "observer bridge", sha256: await sha256("observer bridge") };
    bundle.timeline.sources.push(pass, bridge);
    const site = { id: "g-c-rmwaddr8-1000001", sourceId: "c", language: "c" as const, label: "atomic fetch-add",
      range: { start: 0, end: 1, startLine: 1, endLine: 1 }, original: null, callableId: null, resourceId: null };
    bundle.timeline.siteMap.push(site);
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));
    const ev = bundle.timeline.events.find((i) => i.kind === "valueread")!;
    const rmw = { operation: "fetch-add", operand: "9", result: "16", order: "acq-rel" };
    Object.assign(ev, { siteId: site.id, kind: "atomicrmw", value: "7", rmw, memory: { address: "4096", widthBytes: 8, phase: "after", atomicity: "atomic", order: "acq-rel" } });
    bundle.timeline.coverage.eventKinds.push("atomicrmw");
    const compilerObserver = { llvm: "23.1.5", passSha256: pass.sha256, bridgeSha256: bridge.sha256 };
    const compilerInventory = { sites: [{ id: 1000001, kind: "atomicrmw", operation: "fetch-add", language: "c", functionName: "main",
      line: 1, column: 1, atomic: true, volatile: false, widthBytes: 8, order: "acq_rel" }], skipped: [] };

    await expect(validateRecording(JSON.stringify({ ...bundle, compilerObserver, compilerInventory }))).resolves.toBeDefined();
    // Mismatched RMW result, wrong observer hash, or missing inventory site fails closed
    rmw.result = "17";
    await expect(validateRecording(JSON.stringify({ ...bundle, compilerObserver, compilerInventory }))).rejects.toThrow("Invalid atomic read-modify-write result");
    rmw.result = "16";
    // Bitwise fetch-or validates old | operand and rejects arithmetic mismatches
    site.label = "atomic fetch-or";
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));
    const orRmw = { operation: "fetch-or", operand: "3", result: "7", order: "acq-rel" };
    Object.assign(ev, { value: "5", rmw: orRmw });
    const orInventory = { sites: [{ ...compilerInventory.sites[0]!, operation: "fetch-or" }], skipped: [] };
    await expect(validateRecording(JSON.stringify({ ...bundle, compilerObserver, compilerInventory: orInventory }))).resolves.toBeDefined();
    orRmw.result = "8";
    await expect(validateRecording(JSON.stringify({ ...bundle, compilerObserver, compilerInventory: orInventory }))).rejects.toThrow("Invalid atomic read-modify-write result");
    // Restore fetch-add fixture for observer provenance and missing-site checks
    site.label = "atomic fetch-add";
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));
    Object.assign(ev, { value: "7", rmw });
    await expect(validateRecording(JSON.stringify({ ...bundle, compilerObserver: { ...compilerObserver, passSha256: "0".repeat(64) }, compilerInventory }))).rejects.toThrow("Invalid compiler observer provenance");
    await expect(validateRecording(JSON.stringify({ ...bundle, compilerObserver, compilerInventory: { sites: [], skipped: [] } }))).rejects.toThrow("Compiler site is missing from inventory");
  });

  test("Validates detector reports, dedicated tsan channel, schemaVersion 5 policy, and rejects forged reports", async () => {
    const { bundle, report } = await raceNativeFixture();
    const rec = await validateRecording(JSON.stringify(bundle));
    expect(rec.kind === "native" && rec.trace.reports).toEqual([report]);

    // Forged hash, mode, or missing stderr occurrence fails closed
    const badMode = structuredClone(bundle);
    const firstRep = badMode.reports[0]!;
    if (firstRep.kind === "data-race") firstRep.accesses[0]!.mode = "read";
    await expect(validateRecording(JSON.stringify(badMode))).rejects.toThrow("Detector report does not match its evidence");
    const noStderr = structuredClone(bundle); noStderr.output.stderr = "";
    await expect(validateRecording(JSON.stringify(noStderr))).rejects.toThrow("Detector report has no distinct occurrence in captured stderr");

    // Dedicated tsan channel & schemaVersion 5 haltOnError policy
    const rawChannels = { events: { text: "", truncated: false }, native: { text: "", truncated: false }, tsan: { text: report.raw, truncated: false, haltOnError: true } };
    const v5 = await validateRecording(JSON.stringify({ ...bundle, schemaVersion: 5, output: { ...bundle.output, stderr: "" }, rawChannels }));
    expect(v5.kind === "native" && v5.trace.envelope.rawChannels?.tsan).toEqual(rawChannels.tsan);
    await expect(validateRecording(JSON.stringify({ ...bundle, rawChannels }))).rejects.toThrow();
  });
});

describe("Companion recording and provenance wire", () => {
  test("Retains separate companion, degrades invalid companion without losing primary, and distinguishes failure modes", async () => {
    const input = await companionFixture();
    const rec = await readRecording(JSON.stringify(input));
    expect(rec.kind === "timeline" && rec.companion && "trace" in rec.companion && rec.companion.trace.reports).toHaveLength(1);
    expect(reviewRecording(rec).findings.filter(({ engine }) => engine === "external-detector")).toHaveLength(0);

    // Mismatched companion runId or targetEnv degrades companion to unavailable while keeping primary
    for (const badComp of [
      { ...input.companion, runId: input.primary.timeline.runId },
      { ...input.companion, recording: { ...input.companion.recording, targetEnv: [["WL_INPUT", "different"]] } },
    ]) {
      const degraded = await readRecording(JSON.stringify({ ...input, companion: badComp }));
      expect(degraded.runId).toBe(input.primary.timeline.runId);
      expect(degraded.kind === "timeline" && degraded.companion?.status).toBe("unavailable");
    }

    // Explicit skip
    const skipped = await readRecording(JSON.stringify({ ...input, companion: { status: "skipped", reason: "Disabled" } }));
    expect(skipped.kind === "timeline" && skipped.companion).toEqual({ status: "skipped", reason: "Disabled" });

    // No-report without process proof stays incomplete; runtime-failure + truncation + timeout all recorded
    const noRep = await companionFixture();
    noRep.companion.recording.reports = []; noRep.companion.recording.rawChannels.tsan.text = ""; noRep.companion.recording.output.stderr = "";
    const noRepRec = await readRecording(JSON.stringify({ ...noRep, companion: { ...noRep.companion, status: "no-report" } }));
    if (noRepRec.kind !== "timeline" || !noRepRec.companion || !("trace" in noRepRec.companion)) throw new Error("Expected companion");
    expect(noRepRec.companion.status).toBe("incomplete");
    expect(processBoundaryCoverageGap(noRepRec.companion.trace.envelope, noRepRec.companion.trace)).toBe(true);

    const fatal = await companionFixture();
    fatal.companion.recording.rawChannels.tsan.text += "FATAL: ThreadSanitizer: runtime initialization failed\n";
    fatal.companion.recording.rawChannels.tsan.truncated = true;
    Object.assign(fatal.companion.recording.timeline.supervisor, { termination: "timeout", code: null });
    const fatalRec = await readRecording(JSON.stringify(fatal));
    if (fatalRec.kind !== "timeline" || !fatalRec.companion || !("trace" in fatalRec.companion)) throw new Error("Expected companion");
    expect(fatalRec.companion.status).toBe("runtime-failure");
    expect(fatalRec.companion.detector).toEqual({ channel: "runtime-failure", termination: "timeout", truncated: true });
  });

  test("Validates provenance wire records, symbolic pointer bits, and ambiguous raw rows", async () => {
    const thread = [{ id: "t1", nativeId: "1" }];
    const storage = { thread: "1", sequence: "3", address: "8192", offset: "0", size: "8" };
    const origin = { kind: "load", thread: "1", sequence: "4", offset: "0" } as const;
    const prov = (seq: number, value: ProvenanceWireRecord) =>
      event(`p${seq}`, "t1", String(seq), String(seq), "provenance", "s1", null, { provenance: value, provenanceAnchor: { observationOrder: String(seq) } });
    const history = () => [
      event("start", "t1", "1", "1", "threadstart", "s1", null),
      event("allocation", "t1", "2", "2", "heapallocate", "s1", null, { heap: { allocationId: "allocation", address: "4096", size: "8", allocator: "c-malloc" } }),
      prov(3, { version: 1, phase: "storage-begin", address: "8192", size: "8" }),
      prov(4, { version: 1, phase: "attempt", operation: "load", storage, origin: { kind: "unknown" }, atomicity: "non-atomic" }),
      prov(5, { version: 1, phase: "effect", attemptSequence: "4", bits: "4096" }),
      prov(6, { version: 1, phase: "completion", attemptSequence: "4" }),
      prov(7, { version: 1, phase: "attempt", operation: "store", storage, origin, atomicity: "non-atomic" }),
      prov(8, { version: 1, phase: "effect", attemptSequence: "7", bits: "4096" }),
      prov(9, { version: 1, phase: "completion", attemptSequence: "7" }),
      prov(10, { version: 1, phase: "storage-end", storage: { thread: "1", sequence: "3" } }),
      event("status", "t1", "11", "11", "status", "s1", null, { status: "recorder dropped records: 0" }),
      event("end", "t1", "12", "12", "threadend", "s1", null),
    ];

    expect(assessProvenanceWire(history(), thread, true, null)).toEqual({ status: "retained", records: 8 });
    const mismatchedBits = history();
    mismatchedBits[7] = prov(8, { version: 1, phase: "effect", attemptSequence: "7", bits: "4097" });
    expect(assessProvenanceWire(mismatchedBits, thread, true, null).status).toBe("incomplete");

    const wrongDomain = history();
    wrongDomain[6] = prov(7, { version: 1, phase: "attempt", operation: "store", storage, origin: { kind: "allocation", domain: "rust-global", thread: "1", sequence: "2", offset: "0" }, atomicity: "non-atomic" });
    expect(assessProvenanceWire(wrongDomain, thread, true, null).status).toBe("incomplete");

    // Provenance alone never qualifies checks; duplicate JSON keys fail closed
    const provRec = await provenanceRecording();
    expect(reviewRecording(await readRecording(JSON.stringify(provRec))).findings).toEqual([]);
    const ch = provRec.rawChannels.events;
    expect(provenanceEventsMatchRaw(provRec.timeline, ch)).toBe("valid");
    expect(provenanceEventsMatchRaw(provRec.timeline, { ...ch, text: ch.text.replace('"phase":"storage-begin"', '"phase":"storage-end","\\u0070hase":"storage-begin"') })).toBe("invalid");
    expect(provenanceEventsMatchRaw(provRec.timeline, { text: `${ch.text}{"kind":"provenance"`, truncated: true })).toBe("incomplete");
  });
});
