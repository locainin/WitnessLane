// What: Tests guest requests, supervisor lifecycle, raw streams, records, and TSan external (Archive supervisor, Guest environment/request, Native output, Raw stream, Capture records, Serial output, Supervisor, TSan external).
// Why: Protects the src/core/recording/index, src/core/recording/raw-stream, src/core/review/recording, and tools/capture invariants against regressions.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { closeSync, openSync, writeSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { readRecording } from "../../../../src/core/recording/index";
import { rawChunkBytes } from "../../../../src/core/recording/raw-stream";
import { reviewRecording } from "../../../../src/core/review/recording";
import type { TraceBundle } from "../../../../src/core/trace";
import { tsanReports } from "../../../../tools/capture/generic/tsan";
import { drainSerial, finishSerialResult, guestEnvironment, readGuestRequest, retryInterruptedDrain, tsanHaltOnError } from "../../../../tools/capture/guest-support";
import { nativeOutput, outputText } from "../../../../tools/capture/io/native-output";
import { RawStream } from "../../../../tools/capture/io/streams";
import { collectRecords } from "../../../../tools/capture/records/index";
import { type ProcessObservation, type RunResult, run } from "../../../../tools/capture/supervisor";
import { handleRequest } from "../../../../tools/standalone/protocol";
import { externalTsanFixture } from "../../../fixtures/core/trace";

describe("Guest environment, request, and serial output", () => {
  test("Configures TSan guest options and parses halt_on_error policy", () => {
    expect(guestEnvironment("/scratch", "observe-tsan").TSAN_OPTIONS?.split(":")).toContain("halt_on_error=0");
    expect(guestEnvironment("/scratch", "observe").TSAN_OPTIONS).toBeUndefined();
    expect(tsanHaltOnError(undefined)).toBeUndefined();
    expect(tsanHaltOnError("halt_on_error=1:halt_on_error=0")).toBe(false);
    expect(tsanHaltOnError("halt_on_error=0:halt_on_error=1")).toBe(true);
    expect(tsanHaltOnError("halt_on_error=unknown")).toBeUndefined();
  });

  test("Validates guest request bounds, symlinks, archive budget, and build evidence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "witness-request-test-"));
    try {
      const file = join(dir, "request.json");
      const runId = crypto.randomUUID();
      const plan = { runId, inspectionId: crypto.randomUUID(), sourceHash: "a".repeat(64), submittedText: "x",
        canonicalText: "x", host: "c", units: { c: "x", rust: "" }, adapter: "source",
        unitRanges: { c: null, rust: null }, captureOptions: { archiveBytes: 32 } };
      await writeFile(file, JSON.stringify({ runId, plan, archiveBytes: 16, buildEvidence: { purpose: "release", budgetBytes: 1024 } }));
      expect(await readGuestRequest(file)).toMatchObject({ archiveBytes: 16, buildEvidence: { purpose: "release", budgetBytes: 1024 } });

      const link = join(dir, "link");
      await symlink(file, link);
      await expect(readGuestRequest(link)).rejects.toThrow();

      for (const bad of [
        { runId, plan: { ...plan, adapter: "source-v3" } },
        { runId, plan, archiveBytes: 33 },
        { runId, plan, buildEvidence: { purpose: "capture", budgetBytes: 1 } },
        { runId, plan, buildEvidence: { purpose: "release", budgetBytes: 0 } },
      ]) {
        await writeFile(file, JSON.stringify(bad));
        await expect(readGuestRequest(file)).rejects.toThrow();
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("Drains serial after write, retries EINTR, and rejects non-terminal fds", async () => {
    const events: string[] = [];
    await finishSerialResult(async () => { events.push("write"); }, () => { events.push("drain"); });
    expect(events).toEqual(["write", "drain"]);
    await expect(finishSerialResult(() => Promise.reject(new Error("write failed")), () => { events.push("never"); })).rejects.toThrow("write failed");
    expect(events).toEqual(["write", "drain"]);

    let calls = 0;
    retryInterruptedDrain(() => ++calls === 1 ? -1 : 0, () => constants.errno.EINTR);
    expect(calls).toBe(2);
    expect(() => retryInterruptedDrain(() => -1, () => constants.errno.EIO)).toThrow("EIO");

    const fd = openSync("/dev/null", "w");
    try { expect(() => drainSerial(fd)).toThrow("ENOTTY"); } finally { closeSync(fd); }
  });
});

describe("Native output, text decoding, and raw streams", () => {
  test("Caches unchanged native journal and refreshes overwrites", async () => {
    const output = await nativeOutput();
    try {
      writeSync(output.fd, "first\n");
      const first = output.read();
      expect(first.text).toBe("first\n");
      expect(output.read()).toBe(first);
      writeSync(output.fd, "other\n", 0);
      expect(output.read().text).toBe("other\n");
    } finally { output.close(); }
  });

  test("Decodes bounded UTF-8 text safely", () => {
    const bytes = Buffer.concat([Buffer.alloc(65_535, 97), Buffer.from("é")]).subarray(0, 65_536);
    const decoded = outputText(bytes, 65_536);
    expect(Buffer.byteLength(decoded.text)).toBeLessThanOrEqual(65_536);
    expect(decoded.truncated).toBe(true);
    expect(outputText(Buffer.from([255, 255, 255, 255]), 4)).toEqual({ text: "\ufffd", truncated: true });
    expect(outputText(Buffer.from("λ😀"), 6)).toEqual({ text: "λ😀", truncated: false });
  });

  test("RawStream forwards bounded chunks, truncates excess, and honors backpressure", async () => {
    const chunks: Array<{ offset: number; data: Buffer }> = [];
    const endings: Array<{ bytes: number; truncated: boolean }> = [];
    const output = new RawStream(rawChunkBytes + 3, async (offset, data) => { chunks.push({ offset, data: Buffer.from(data) }); },
      async (bytes, truncated) => { endings.push({ bytes, truncated }); });
    await output.write(Buffer.alloc(rawChunkBytes - 1, 65));
    await output.write(Buffer.from("bcde"));
    await output.finish();
    expect(chunks.map(({ offset, data }) => [offset, data.length])).toEqual([[0, rawChunkBytes], [rawChunkBytes, 3]]);
    expect(endings).toEqual([{ bytes: rawChunkBytes + 3, truncated: false }]);

    let unblock: (() => void) | undefined;
    let completed = false;
    const pressured = new RawStream(rawChunkBytes, () => new Promise<void>((r) => { unblock = r; }), async () => {});
    const pending = pressured.write(Buffer.alloc(rawChunkBytes)).then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    unblock?.();
    await pending;
    await pressured.finish();
  });
});

describe("Capture records", () => {
  const site = { id: "g-c-readaddr8-1", sourceId: "c", original: null,
    range: { start: 0, end: 1, startLine: 1, endLine: 1 }, language: "c" as const,
    label: "read", callableId: null, resourceId: null };
  const sites = new Map<string, TraceBundle["siteMap"][number]>([[site.id, site]]);
  const participant = "9007199254740993";
  const row = (kind: string, seq: string, extra: Record<string, unknown> = {}) =>
    ({ kind, site: site.id, pid: participant, tid: participant, seq, ns: seq, scope: "0", parent: "0", value: "0", extra: "0", ...extra });
  const result = (raw: string): RunResult => ({
    command: [], execution: { pid: participant, termination: "exited", code: "0", signal: null, elapsedNs: "1" },
    raw, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, rawTruncated: false, controlledStop: false,
  });
  const lines = (records: Record<string, unknown>[]) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";

  test("Preserves 64-bit identities, orders loss diagnostics, and retains malformed provenance", () => {
    const ok = collectRecords("run", sites, result(lines([
      row("threadstart", "1"), row("valueread", "2", { value: "18446744073709551615", extra: "18446744073709551608" }),
      row("status", "3"), row("threadend", "4"),
    ])), { expectedParticipants: null });
    expect(ok.reason).toBeNull();
    expect(ok.events[1]).toMatchObject({ value: "18446744073709551615", memory: { address: "18446744073709551608", widthBytes: 8 } });

    const brokenInput = result(lines([row("threadstart", "1"), row("valueread", "1", { pid: "2" }), row("future-event", "2")]) + "{");
    brokenInput.rawTruncated = true;
    brokenInput.execution.termination = "timeout";
    const broken = collectRecords("run", sites, brokenInput, { expectedParticipants: null });
    expect(broken.events.map((e) => e.kind)).toEqual(["threadstart"]);
    expect(broken.reason).toContain("partial raw record; unexpected native process; malformed raw record");

    const prov = collectRecords("run", sites, result(lines([
      row("threadstart", "1"), row("provenance", "2", { provenance: { version: 999 } }), row("status", "3"), row("threadend", "4"),
    ])), { expectedParticipants: null });
    expect(prov.provenance.status).toBe("incomplete");
    expect(prov.reason).toContain("provenance observation order is missing or invalid");
  });
});

describe("Supervisor & TSan external", () => {
  const sleeper = [process.execPath, "-e", "setInterval(() => {}, 1000)"];

  test("Drains bounded archive and enforces exit, env, spawn failure, and stdout bounds", async () => {
    const chunks: Buffer[] = [];
    const endings: Array<{ size: number; truncated: boolean }> = [];
    const stream = new RawStream(16 * 1024, async (_o, data) => { chunks.push(Buffer.from(data)); },
      async (size, truncated) => { endings.push({ size, truncated }); });
    const script = "const fs=require('node:fs'); for (let i=0;i<8;i++) fs.writeSync(3,Buffer.alloc(4096,65));";
    const archived = await run(["/usr/bin/node", "-e", script], tmpdir(), { PATH: "/usr/bin:/bin" }, 5000, 1024, [], undefined, undefined, stream);
    expect(archived).toMatchObject({ rawTruncated: true, execution: { termination: "exited", code: "0" } });
    expect(Buffer.concat(chunks)).toEqual(Buffer.alloc(16 * 1024, 65));
    expect(endings).toEqual([{ size: 16 * 1024, truncated: true }]);

    const envRes = await run(["env"], tmpdir(), { WL_VALUE: "spaces = retained", EMPTY: "" }, 5000, 0);
    expect(envRes.stdout.trimEnd().split("\n").sort()).toEqual(["EMPTY=", "WL_VALUE=spaces = retained"]);

    const exit127 = await run([process.execPath, "-e", "process.exit(127)"], tmpdir(), {}, 5000, 0);
    expect(exit127.execution).toMatchObject({ termination: "exited", code: "127" });

    const missing = join(tmpdir(), `witness-missing-${crypto.randomUUID()}`);
    expect((await run([missing], tmpdir(), {}, 5000, 0)).execution).toMatchObject({ pid: null, termination: "unknown" });
  });

  test("Deadline samples before termination, skips on cancel, and reaps on sample error", async () => {
    let sampled = false;
    const timed = await run(sleeper, tmpdir(), {}, 120, 0, [], undefined, undefined, undefined,
      async (_s: AbortSignal, obs: ProcessObservation) => { process.kill(obs.pid, 0); sampled = true; });
    expect(timed.execution.termination).toBe("timeout");
    expect(sampled).toBe(true);

    let pid = 0;
    await expect(run(sleeper, tmpdir(), {}, 120, 0, [], undefined, undefined, undefined,
      async (_s: AbortSignal, obs: ProcessObservation) => { pid = obs.pid; throw new Error("sample failed"); }))
      .rejects.toThrow("sample failed");
    expect(() => process.kill(pid, 0)).toThrow();

    let cancelSampled = false;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    const canceled = await run(sleeper, tmpdir(), {}, 1000, 0, [], undefined, controller.signal, undefined,
      async () => { cancelSampled = true; });
    expect(canceled.execution.termination).toBe("signaled");
    expect(cancelSampled).toBe(false);
  });

  test("External TSan frames preserve identity and leave native verdict unchanged", async () => {
    const { bundle, raw, externalFile, rustFile, cFile } = await externalTsanFixture();
    const recording = await readRecording(JSON.stringify(bundle));
    const report = recording.native?.envelope.reports[0];
    if (!report || report.kind !== "data-race") throw new Error("Expected detector report");
    expect(report.accesses[0]!.frames[0]).toMatchObject({ function: "external_write", file: externalFile, sourceId: null, range: null });
    expect(report.accesses[0]!.frames[1]).toMatchObject({ function: "driver::worker", file: rustFile, sourceId: "rust" });

    const matching = await tsanReports(raw.replaceAll(externalFile, cFile), bundle.timeline.runId,
      "synthetic-test", bundle.timeline.sources, bundle.sourceFiles);
    expect(matching[0]!.accesses[0]!.frames[0]!.sourceId).toBe("c");

    const baseline = structuredClone(bundle);
    baseline.reports = [];
    baseline.rawChannels!.tsan = { text: "", truncated: false };
    expect(reviewRecording(recording).checks).toEqual(reviewRecording(await readRecording(JSON.stringify(baseline))).checks);
    expect(await handleRequest({ op: "review", recording: bundle })).toMatchObject({ ok: true, externalFindings: 1 });
  });
});
