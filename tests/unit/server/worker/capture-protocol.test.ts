// What: Tests worker capture protocol, leases, profiles, and archives (Capture archive, Capture check profile, Control pipe, Capture generation).
// Why: Protects the src/core/capture/index, src/server/worker/capture/archive, src/server/worker/capture/check-profile invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { type CapturePlan, maxCaptureRequestBytes } from "../../../../src/core/capture/index";
import { requestArchive } from "../../../../src/server/worker/capture/archive";
import { matchesWorkerProfile } from "../../../../src/server/worker/capture/check-profile";
import { createControlPipe } from "../../../../src/server/worker/capture/control-pipe";
import { prepareWorkerImage } from "../../../../src/server/worker/capture/image";
import { WorkerLease, lockConflictStatus } from "../../../../src/server/worker/capture/lease";
import { captureOutcome } from "../../../../src/server/worker/capture/outcome";
import { GuestFrames, maxGuestOutputBytes } from "../../../../src/server/worker/capture/protocol";
import { createCaptureWorker } from "../../../../src/server/worker/capture/run";
import { createWorkerGenerationStore, supportsWorkerLanguage, supportsWorkerProfile } from "../../../../src/server/worker/generation/store";
import { waitForGuestPhase } from "../../../fixtures/server/capture";
import { workerFixture, writeActive, writeGeneration } from "../../../fixtures/server/worker";

describe("Capture archive & profile", () => {
  test("Packs exact JSON into cpio archive and rejects oversized requests", () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-archive-test-"));
    try {
      const json = '{"source":"a \\u2713 \\n quote \\\""}';
      const path = join(dir, "request.cpio");
      writeFileSync(path, requestArchive(json));
      expect(spawnSync("cpio", ["-i", "--quiet", "-F", path], { cwd: dir, encoding: "utf8" }).status).toBe(0);
      expect(readFileSync(join(dir, "request.json"), "utf8")).toBe(json);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    expect(() => requestArchive("x".repeat(maxCaptureRequestBytes + 1))).toThrow();
  });

  test("Checks worker profile, language, and returned profile identity", () => {
    expect(supportsWorkerProfile({ profiles: ["observe"] }, "observe")).toBe(true);
    expect(supportsWorkerProfile({ profiles: ["observe"] }, "observe-tsan")).toBe(false);
    expect(supportsWorkerProfile({}, "observe")).toBe(false);
    expect(supportsWorkerLanguage({ languages: ["c"] }, "rust")).toBe(false);
    expect(supportsWorkerLanguage({ languages: ["c", "rust"] }, "rust")).toBe(true);
    expect(supportsWorkerLanguage({}, "rust")).toBe(true);

    expect(matchesWorkerProfile('{"observationProfile":"observe"}', "observe")).toBe(true);
    expect(matchesWorkerProfile('{"observationProfile":"observe-tsan"}', "observe")).toBe(false);
    expect(matchesWorkerProfile('{"observationProfile":"observe-tsan","\\u006fbservationProfile":"observe"}', "observe")).toBe(false);
    expect(matchesWorkerProfile("{}", "observe")).toBe(false);
  });
});

describe("Control pipe, image, generation, and lease", () => {
  test("Control pipe delivers signal and rejects closed reader", async () => {
    const pipe = createControlPipe();
    try {
      const child = spawn("/usr/bin/python3", ["-u", "-c", "import os; print(repr(os.read(0, 1)), flush=True)"],
        { stdio: [pipe.reader, "pipe", "pipe"] });
      pipe.closeReader();
      let output = "";
      child.stdout!.on("data", (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr!.resume();
      const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
      await Bun.sleep(50);
      expect(pipe.send("C")).toBe(true);
      expect(await closed).toBe(0);
      expect(output).toBe("b'C'\n");
    } finally { pipe.close(); }

    const closedPipe = createControlPipe();
    try { closedPipe.closeReader(); expect(closedPipe.send("C")).toBe(false); }
    finally { closedPipe.close(); }
  }, 5000);

  test("Detects generation changes and retains generation on cancellation", async () => {
    const { root, cache } = workerFixture();
    try {
      const worker = createCaptureWorker({ root, cache });
      expect(worker.generation).toBeNull();
      const first = writeActive(cache, "first");
      expect(worker.generation).toBe(first.id);
      const abort = new AbortController(); abort.abort();
      const planId = "0bcfbbca-0d8c-4acf-9e2f-1f8b52e0a62a";
      expect(await worker.capture({} as CapturePlan, { signal: abort.signal, onPhase: () => {}, workerGeneration: first.id, capturePlanId: planId }))
        .toMatchObject({ outcome: { kind: "canceled" }, workerGeneration: first.id, capturePlanId: planId });

      const draft = join(cache, "draft");
      const second = writeGeneration(draft, "second");
      mkdirSync(join(cache, "generations"), { recursive: true });
      renameSync(draft, join(cache, "generations", second.id));
      writeFileSync(join(cache, "active"), `${second.id}\n`);
      expect(worker.generation).toBe(second.id);
      writeFileSync(join(cache, "active"), "invalid");
      expect(worker.available).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Prepares worker image and rejects symlinks, mutation, and growth", async () => {
    const { root, cache } = workerFixture();
    const scratch = mkdtempSync(join(tmpdir(), "witness-image-test-"));
    const nextDir = (name: string) => { const dir = join(scratch, name); mkdirSync(dir); return dir; };
    try {
      writeActive(cache, "source");
      const generation = createWorkerGenerationStore(cache).activeGeneration();
      const files = await prepareWorkerImage(nextDir("ok"), Buffer.from("request"), generation, new AbortController().signal);
      expect(readFileSync(files!.jobKernel, "utf8")).toBe("kernel-source");
      expect(readFileSync(files!.initrd).subarray(-7).toString()).toBe("request");

      const limits = { kernel: Buffer.byteLength("kernel-source"), image: Buffer.byteLength("image-source") - 1 };
      await expect(prepareWorkerImage(nextDir("grow"), Buffer.from("request"), generation, new AbortController().signal, limits)).rejects.toThrow();

      unlinkSync(generation.image);
      symlinkSync(generation.kernel, generation.image);
      await expect(prepareWorkerImage(nextDir("link"), Buffer.from("request"), generation, new AbortController().signal)).rejects.toThrow();
      unlinkSync(generation.image);
      writeFileSync(generation.image, "changed image");
      expect(await prepareWorkerImage(nextDir("changed"), Buffer.from("request"), generation, new AbortController().signal)).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(scratch, { recursive: true, force: true }); }
  });

  test("Worker lease validates handshake and classifies exit statuses", () => {
    const lease = new WorkerLease("a73b");
    lease.push(Buffer.from("a7"));
    expect(lease.acquired).toBe(false);
    lease.push(Buffer.from("3b\n"));
    expect(lease.acquired).toBe(true);
    expect(lease.exit(0)).toBe("ready");
    expect(lease.exit(lockConflictStatus)).toBe("exit");
    expect(new WorkerLease("a73b").exit(lockConflictStatus)).toBe("busy");
    expect(new WorkerLease("a73b").exit(1)).toBe("lease");
    for (const bad of ["wrong\n", "a73b\nextra", "a73b\r\n"]) {
      expect(() => new WorkerLease("a73b").push(Buffer.from(bad))).toThrow();
    }
  });
});

describe("Capture outcome & protocol", () => {
  const runId = "68c0746d-4d48-48f5-b495-16658a07ae98";
  const frame = (value: object) => `WITNESS/1 ${JSON.stringify({ runId, ...value })}\n`;
  const result = { recording: JSON.stringify({ schemaVersion: 3, timeline: { runId, label: "✓" } }), outcome: { kind: "passed" as const }, error: null };

  test("Classifies capture outcomes for finished, canceled, deadline, busy, and failed", () => {
    const failed = { recording: "{\"runId\":\"observed\"}", outcome: { kind: "failed-check" as const }, error: null };
    expect(captureOutcome({ kind: "finished", result: failed })).toEqual(failed);
    expect(captureOutcome({ kind: "canceled", result: failed })).toEqual({ recording: failed.recording, outcome: { kind: "canceled" }, error: null });
    expect(captureOutcome({ kind: "deadline" })).toMatchObject({ outcome: { kind: "deadline" }, error: { code: "WORKER_DEADLINE" } });
    expect(captureOutcome({ kind: "busy" })).toMatchObject({ outcome: { kind: "incomplete" }, error: { code: "WORKER_BUSY" } });
    for (const reason of ["spawn", "lease", "exit", "protocol", "incomplete"] as const) {
      expect(captureOutcome({ kind: "failed", reason }).error).toMatchObject({ code: "WORKER_FAILED" });
    }
  });

  test("Accepts fragmented UTF-8 frames, EOF frames, and schema versions 3..6", () => {
    const phases: string[] = [];
    const parser = new GuestFrames(runId, (phase) => phases.push(phase));
    const bytes = new TextEncoder().encode(`boot\r\n${frame({ type: "phase", phase: "compiling" })}${frame({ type: "phase", phase: "recording" })}${frame({ type: "result", result })}bye\r\n`);
    for (let i = 0; i < bytes.length; i += 3) parser.push(bytes.subarray(i, i + 3));
    expect(parser.finish()).toEqual(result);
    expect(phases).toEqual(["compiling", "recording"]);

    for (const schemaVersion of [4, 5, 6]) {
      const recording = JSON.stringify({ schemaVersion, timeline: { runId } });
      const p = new GuestFrames(runId, () => {});
      p.push(new TextEncoder().encode(frame({ type: "result", result: { ...result, recording } }).trimEnd()));
      expect(p.finish().recording).toBe(recording);
    }
  });

  test("Rejects invalid phase order, malformed/stale/ambiguous/legacy frames, and unbounded output", () => {
    const ordered = new GuestFrames(runId, () => {});
    ordered.push(new TextEncoder().encode(frame({ type: "phase", phase: "recording" })));
    expect(() => ordered.push(new TextEncoder().encode(frame({ type: "phase", phase: "compiling" })))).toThrow();
    expect(() => new GuestFrames(runId, () => {}).push(new Uint8Array(maxGuestOutputBytes + 1))).toThrow();
    expect(() => new GuestFrames(runId, () => {}).finish()).toThrow("Guest did not return a result");

    const stale = `WITNESS/1 ${JSON.stringify({ type: "result", runId: "d9c13fd4-f249-475a-b740-d8bb78414c7b", result })}\n`;
    const dupKey = frame({ type: "result", result }).replace('"type":"result"', '"type":"phase","\\u0074ype":"result"');
    const badRecordings = [
      JSON.stringify({ schemaVersion: 1, runId }),
      JSON.stringify({ schemaVersion: 3, timeline: { runId: "d9c13fd4-f249-475a-b740-d8bb78414c7b" } }),
      result.recording.replace(`"runId":"${runId}"`, `"runId":"other","\\u0072unId":"${runId}"`),
    ];
    for (const body of [stale, dupKey, "WITNESS/1 {broken}\n", `${frame({ type: "result", result })}${frame({ type: "result", result })}`,
      ...badRecordings.map((recording) => frame({ type: "result", result: { ...result, recording } }))]) {
      expect(() => new GuestFrames(runId, () => {}).push(new TextEncoder().encode(body))).toThrow();
    }
  });

  test("Handles raw frames, gzip decompression, and compressed result recordings", () => {
    const chunks: Buffer[] = [];
    let truncated: boolean | undefined;
    const body = Buffer.from("repeated repeated repeated");
    const parser = new GuestFrames(runId, () => {}, {
      limit: 32, append: (bytes) => chunks.push(Buffer.from(bytes)), finish: (v) => { truncated = v; },
    });
    const frames = frame({ type: "phase", phase: "recording" }) +
      frame({ type: "raw", offset: 0, encoding: "gzip", data: gzipSync(body).toString("base64") }) +
      frame({ type: "raw-end", bytes: body.length, truncated: false }) + frame({ type: "result", result });
    parser.push(new TextEncoder().encode(frames));
    expect(parser.finish()).toEqual(result);
    expect(Buffer.concat(chunks)).toEqual(body);
    expect(truncated).toBe(false);

    const compressed = gzipSync(Buffer.from(result.recording, "utf8")).toString("base64");
    const gz = new GuestFrames(runId, () => {});
    gz.push(new TextEncoder().encode(frame({ type: "result", recordingEncoding: "gzip", result: { ...result, recording: compressed } })));
    expect(gz.finish()).toEqual(result);

    for (const bad of ["not-valid-base64!", Buffer.from("not gzip").toString("base64")]) {
      expect(() => new GuestFrames(runId, () => {}).push(new TextEncoder().encode(
        frame({ type: "result", recordingEncoding: "gzip", result: { ...result, recording: bad } })))).toThrow();
    }
  });

  test("Accepts guest phase, rejects early exit, and bounds absent phase", async () => {
    await expect(waitForGuestPhase(Promise.resolve(), new Promise(() => {}), 100)).resolves.toBeUndefined();
    await expect(waitForGuestPhase(new Promise(() => {}), Promise.resolve({ kind: "failed" }), 100))
      .rejects.toThrow("Guest exited before reporting a phase");
    await expect(waitForGuestPhase(new Promise(() => {}), new Promise(() => {}), 20))
      .rejects.toThrow("Guest did not report a phase");
  });
});
