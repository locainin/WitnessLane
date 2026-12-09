// What: Tests standalone input, planning, normalization, privacy, and review (Standalone input, plan, normalize, privacy, review).
// Why: Protects the src/core/recording/index, src/core/recording/native, src/core/review/recording, and tools/standalone invariants against regressions.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readRecording, validateRecording } from "../../../src/core/recording/index";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import { reviewRecording, reviewSummary } from "../../../src/core/review/recording";
import { sha256 } from "../../../src/core/trace";
import { detectorFrameLabel } from "../../../src/web/finding/detector/format";
import { prepareGeneric } from "../../../tools/capture/generic/prepare";
import { tsanReports } from "../../../tools/capture/generic/tsan";
import { normalizeCapture, verifyPlan } from "../../../tools/standalone/normalize";
import { planSource } from "../../../tools/standalone/plan";
import { handleRequest } from "../../../tools/standalone/protocol";
import { addFixtureProcessProof, waitNativeFixture } from "../../fixtures/core/native";
import { nativeWaitFixture } from "../../fixtures/core/waits";

describe("Standalone input & plan", () => {
  const ids = {
    runId: "11111111-1111-4111-8111-111111111111",
    inspectionId: "22222222-2222-4222-8222-222222222222",
  };
  const host = "int add(void);\nint main(void) { return add(); }\n";
  const rust = '#[unsafe(no_mangle)] pub extern "C" fn add() -> i32 { 0 }\n';

  test("Rejects duplicate request fields in CLI protocol", () => {
    const child = spawnSync(process.execPath, ["tools/standalone/main.ts"], {
      input: '{"op":"validate","op":"validate","recording":{}}', encoding: "utf8",
    });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({ ok: false, code: "HELPER_IO", message: expect.stringMatching(/duplicate/i) });
  });

  test("Plans unlabeled embedded source, CRLF normalization, and UTF-8 size limits", async () => {
    const source = `// λ\r\n${host.replaceAll("\n", "\r\n")}/*\r\n${rust.replaceAll("\n", "\r\n")}*/\r\n`;
    const planned = await planSource({ ...ids, source });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.host).toBe("c");
    expect(planned.plan.submittedText).toBe(source);
    expect(planned.plan.canonicalText).toBe(source.replaceAll("\r\n", "\n"));
    expect(planned.plan.units.rust).toContain(rust);

    const prefix = "int main(void) { return 0; }\n//";
    const rem = 65_536 - new TextEncoder().encode(prefix).length;
    const exact = prefix + "λ".repeat(Math.floor(rem / 2)) + (rem % 2 ? "x" : "");
    expect((await planSource({ ...ids, source: exact })).ok).toBe(true);
    const over = await planSource({ ...ids, source: `${exact}x` });
    expect(!over.ok && over.code).toBe("SOURCE_TOO_LARGE");
  });

  test("Prompts for prose boundaries, unlinked code, and multiple regions", async () => {
    const prose = `${host}/* foreign implementation follows\n${rust}end of implementation */\n`;
    const p1 = await planSource({ ...ids, source: prose });
    if (p1.ok || !("regions" in p1)) throw new Error("Expected region choices");
    const trimmed = p1.regions.find((item) => prose.slice(item.range.start, item.range.end) === rust)!;
    const c1 = await planSource({ ...ids, source: prose, selection: trimmed.id });
    expect(c1.ok && c1.plan.units.rust.includes(rust) && !c1.plan.units.rust.includes("foreign implementation")).toBe(true);

    const unlinked = "int main(void) { return 0; }\n/*\nfn example() -> i32 { 3 }\n*/\n";
    const p2 = await planSource({ ...ids, source: unlinked });
    if (p2.ok || !("regions" in p2)) throw new Error("Expected region choices");
    expect(p2.allowNone).toBe(true);
    const hostOnly = await planSource({ ...ids, source: unlinked, selection: "none" });
    expect(hostOnly.ok && hostOnly.plan.units.rust).toBe("");

    const multi = `${host}/*\n${rust}*/\n/*\n${rust.replace("{ 0 }", "{ 1 }")}*/\n`;
    const p3 = await planSource({ ...ids, source: multi });
    if (p3.ok || !("regions" in p3)) throw new Error("Expected region choices");
    expect(p3.regions).toHaveLength(2);
    const chosen = await planSource({ ...ids, source: multi, selection: p3.regions[1]!.id });
    expect(chosen.ok && chosen.plan.units.rust.includes("{ 1 }")).toBe(true);
  });

  test("Revalidates plans and distinguishes timeout, invalid source, size, and hash mismatch", async () => {
    const planned = await planSource({ ...ids, source: "int main(void) { return 0; }\n" });
    if (!planned.ok) throw new Error("Expected valid plan");
    const plan = planned.plan;
    expect(await verifyPlan(plan)).toEqual(plan);

    await expect(verifyPlan({ ...plan, submittedText: "int main(void) {\0 return 0; }\n" })).rejects.toMatchObject({ code: "INVALID_SOURCE" });
    await expect(verifyPlan({ ...plan, submittedText: "λ".repeat(32_769) })).rejects.toMatchObject({ code: "SOURCE_TOO_LARGE" });
    await expect(verifyPlan({ ...plan, sourceHash: "0".repeat(64) })).rejects.toThrow("Source plan does not match");

    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => { now += 5000; return now; });
    try {
      await expect(verifyPlan(plan)).rejects.toMatchObject({ code: "PARSE_TIMEOUT" });
      now = 0;
      expect(await handleRequest({ op: "prepare", plan, mode: "compiler" })).toMatchObject({ ok: false, code: "PARSE_TIMEOUT" });
    } finally { clock.mockRestore(); }
  });
});

describe("Standalone normalize, privacy, and review", () => {
  const source = "int main(void) { return 0; }\n";
  const request = { source, runId: "11111111-1111-4111-8111-111111111111", inspectionId: "22222222-2222-4222-8222-222222222222" };
  const result = {
    command: ["/job/program"],
    execution: { pid: "123", termination: "exited" as const, code: "0", signal: null, elapsedNs: "100" },
    stdout: "actual output\n", stderr: "", raw: "", stdoutTruncated: false, stderrTruncated: false,
    rawTruncated: false, controlledStop: false,
  };
  const report = (file: string, other = file) => `WARNING: ThreadSanitizer: data race (pid=123)\n` +
    `  Write of size 4 at 0x1234 by thread T1:\n    #0 writer ${file}:1:5 (program+0x123)\n\n` +
    `  Previous read of size 4 at 0x1234 by main thread:\n    #0 main ${other}:1:5 (program+0x456)\n\n` +
    `SUMMARY: ThreadSanitizer: data race ${file}:1:5 in writer\n`;

  test("Normalizes sanitizer-only and provenance captures and rejects mismatched sources", async () => {
    const plain = await planSource(request);
    if (!plain.ok) throw new Error("Expected source plan");
    const sanOnly = await normalizeCapture({ plan: plain.plan, mode: "sanitizer-only", runResult: result,
      sources: [{ id: "c", text: source, file: "/job/original-source.c" }], toolchain: "clang test" });
    expect((await validateRecording(JSON.stringify(sanOnly))).kind).toBe("native");
    expect(sanOnly.timeline.coverage.memory).toEqual({ status: "disabled", instrumentedSites: 0 });

    await expect(normalizeCapture({ plan: plain.plan, mode: "sanitizer-only", runResult: result,
      sources: [{ id: "c", text: source.replace("0", "1"), file: "/job/original-source.c" }], toolchain: "clang test" }))
      .rejects.toThrow("Compiled source does not match");

    const planned = await planSource({ ...request, captureOptions: { profile: "observe" } });
    if (!planned.ok) throw new Error("Expected source plan");

    const prepared = await prepareGeneric(planned.plan, "compiler");
    const raw = ["threadstart", "provenance", "provenance", "status", "threadend"].map((kind, i) => JSON.stringify({
      kind, site: "g-c-function-0", pid: "123", tid: "123", seq: String(i + 1), ns: String(i + 1),
      scope: "0", parent: "0", value: "0", extra: "0", observationOrder: String(i + 1),
      ...(i === 1 ? { provenance: { version: 1, phase: "storage-begin", address: "4096", size: "8" } } :
        i === 2 ? { provenance: { version: 1, phase: "storage-end", storage: { thread: "123", sequence: "2" } } } : {}),
    })).join("\n") + "\n";
    const prov = await normalizeCapture({ plan: planned.plan, mode: "compiler", profile: "observe",
      compilerInventory: { sites: [], skipped: [] }, compilerSources: { pass: "pass", bridge: "bridge" },
      sources: [{ id: "c", text: prepared.adapted.source.c, file: "/job/original-source.c" }], toolchain: "clang test",
      runResult: { ...result, raw, native: "" } });
    expect(prov.schemaVersion).toBe(4);
    expect(prov.timeline.events.filter((e) => e.kind === "provenance")).toHaveLength(2);
    expect((await validateRecording(JSON.stringify(prov))).kind).toBe("native");
  });

  test("Retains wait snapshots, detector streams, and redacts host paths in receipts/reports", async () => {
    const hostPath = "/home/example/project/source.c";
    const foreignPath = "/home/other/library.c";
    const rawTsan = report(hostPath, foreignPath);
    const homeSource = 'int main(void) { const char *s = "$HOME"; return s[0] == 0; }\n';
    const planned = await planSource({ ...request, source: homeSource });
    if (!planned.ok) throw new Error("Expected source plan");

    const rec = await normalizeCapture({ plan: planned.plan, mode: "sanitizer-only",
      runResult: { ...result, stdout: "literal $HOME\n", tsan: { text: rawTsan, truncated: false } },
      sources: [{ id: "c", text: homeSource, file: hostPath }], toolchain: "clang test",
      buildCommands: [["/home/example/toolchain/clang", "-c", "/job/source.c", "-o", "/job/program"]],
      buildRoot: "/job", buildDependencies: { "witness.c": "0".repeat(64) }, buildTools: { clang: "1".repeat(64) } });
    expect(rec.timeline.commandAudit).toBeUndefined();
    expect(rec.sourceFiles).toEqual([{ file: "source-c", sourceId: "c", pathSha256: await sha256(hostPath) }]);
    expect(JSON.stringify(rec.sourceFiles)).not.toContain("/home/");
    const diag = rec.reports[0];
    if (!diag || diag.kind !== "data-race") throw new Error("Expected race report");
    expect(detectorFrameLabel(diag.accesses[0]!.frames[0]!)).toBe("writer · source-c:1:5");
    expect(diag.accesses[1]?.frames[0]).toMatchObject({ file: null, sourceId: null, range: null });
    expect((await validateRecording(JSON.stringify(rec))).kind).toBe("native");

    const tampered = structuredClone(rec);
    tampered.sourceFiles[0]!.pathSha256 = await sha256(foreignPath);
    await expect(validateRecording(JSON.stringify(tampered))).rejects.toThrow(/detector/i);

    const hash = await sha256(hostPath);
    const ambig = await tsanReports(rawTsan, request.runId, "compiler",
      [{ id: "c", text: "a\n", sha256: await sha256("a\n") }, { id: "rust", text: "b\n", sha256: await sha256("b\n") }],
      [{ file: "source-c", sourceId: "c", pathSha256: hash }, { file: "source-rust", sourceId: "rust", pathSha256: hash }]);
    expect(ambig[0]?.accesses[0]?.frames[0]).toMatchObject({ file: null, sourceId: null, range: null });

    const adapted = (await prepareGeneric(planned.plan, "full")).adapted;
    const site = adapted.metadata.siteMap[0]!.id;
    const evidence = nativeWaitFixture();
    evidence.probes = evidence.probes.trimEnd().split("\n").map((l) => JSON.stringify({ ...JSON.parse(l), site })).join("\n") + "\n";
    const waitRec = await normalizeCapture({ plan: planned.plan, mode: "instrumented",
      runResult: { ...result, native: evidence.probes, execution: { ...result.execution, pid: "100", termination: "timeout", code: null } },
      sources: [{ id: "c", text: adapted.source.c, file: "/job/original-source.c" }], toolchain: "clang test",
      waitEvidence: JSON.stringify(evidence) });
    expect(waitRec.waitSnapshot?.raw).toBe(JSON.stringify(evidence));
  });

  test("Reviews native wait evidence and distinguishes supervised vs imported provenance", async () => {
    const { bundle, evidence } = await waitNativeFixture();
    const recording: NativeRecordingBundle = { ...bundle, compilerInventory: { sites: [], skipped: [] },
      rawChannels: { events: { text: "", truncated: false }, native: { text: evidence.probes, truncated: false } } };
    await addFixtureProcessProof(recording);
    const req = { op: "review", recording };
    expect(await handleRequest(req)).toEqual({ ok: true, ...reviewSummary(reviewRecording(await readRecording(JSON.stringify(recording)))) });
    expect(await handleRequest({ ...req, models: [] })).toMatchObject({ ok: false, code: "INVALID_REQUEST" });

    const imported = await handleRequest({ op: "review", recording: bundle });
    const supervised = await handleRequest({ op: "review", recording: bundle, provenance: "supervised" });
    expect(JSON.stringify(imported)).toContain("imported recording");
    expect(JSON.stringify(supervised)).not.toContain("imported recording");
  });
});
