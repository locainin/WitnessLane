// What: Tests web capture controller, recording state, settings, and status (Capture controller, Capture recording, Capture settings, Capture status).
// Why: Protects the src/core/capture/index, src/core/trace, src/web/capture/controller invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import type { CaptureJob, RunRequest } from "../../../src/core/capture/index";
import { type TraceBundle, sha256 } from "../../../src/core/trace";
import { CaptureController } from "../../../src/web/capture/controller";
import { validateCaptureRecording } from "../../../src/web/capture/recording";
import { parseCaptureSettings } from "../../../src/web/capture/settings";
import { captureMessage } from "../../../src/web/capture/status";
import { emptyNativeFixture } from "../../fixtures/core/native";
import { readFixtureTrace } from "../../fixtures/core/trace";

describe("Capture controller", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  const request: RunRequest = {
    inspectionId: "e0d1b3c1-f4d1-4a51-947b-3192d0e49220",
    expectedSourceHash: "a".repeat(64),
    clientRequestId: "193d6f25-b988-4a39-8d7e-6c221bb41e2d",
  };
  const identity = { id: "e54e6898-ae01-4fe2-bdf3-8d0daa03110c", inspectionId: request.inspectionId, sourceHash: request.expectedSourceHash };
  function job(phase: Exclude<CaptureJob["phase"], "failed">, partial = false): CaptureJob {
    if (phase === "ready") return { ...identity, phase, outcome: { kind: "passed" }, error: null, recordingAvailable: true };
    if (phase === "canceled") return { ...identity, phase, outcome: { kind: "canceled" }, error: null, recordingAvailable: partial };
    return { ...identity, phase, outcome: null, error: null, recordingAvailable: false };
  }

  test("Deduplicates starts, retries creation/polling/download with same clientRequestId, and stops on non-retryable error", async () => {
    const finished = deferred<CaptureJob>();
    const requests: string[] = [];
    let polls = 0, downloads = 0;
    const controller = new CaptureController({
      create: async (input) => {
        requests.push(input.clientRequestId);
        if (requests.length === 1) throw new TypeError("network");
        return job("recording");
      },
      status: async () => {
        polls += 1;
        if (polls === 1) throw Object.assign(new Error("unavailable"), { status: 503 });
        return job("ready");
      },
      cancel: async () => job("canceled"),
      onUpdate: () => {}, onRetry: () => {}, onError: () => {},
      onComplete: (result) => {
        downloads += 1;
        if (downloads === 1) throw new TypeError("network");
        finished.resolve(result);
      },
      onIdle: () => {}, pollMs: 1,
    });
    expect(controller.start(request)).toBe(true);
    expect(controller.start(request)).toBe(false);
    expect((await finished.promise).phase).toBe("ready");
    expect(requests).toEqual([request.clientRequestId, request.clientRequestId]);
    expect({ polls, downloads }).toEqual({ polls: 2, downloads: 2 });

    const idle = deferred<void>();
    let utf8Downloads = 0;
    let caught: unknown;
    const nonRetryable = new CaptureController({
      create: async () => job("ready"), status: async () => job("ready"), cancel: async () => job("canceled"),
      onUpdate: () => {}, onRetry: () => {},
      onComplete: () => { utf8Downloads += 1; throw new Error("Recording is not valid UTF-8."); },
      onError: (err) => { caught = err; }, onIdle: () => idle.resolve(), pollMs: 1,
    });
    nonRetryable.start(request);
    await idle.promise;
    expect(utf8Downloads).toBe(1);
    expect((caught as Error).message).toBe("Recording is not valid UTF-8.");
  });

  test("Cancels during creation, pending poll, and stalled download while preserving partial recordings", async () => {
    const creation = deferred<CaptureJob>();
    const finished = deferred<CaptureJob>();
    const canceled: string[] = [];
    const c1 = new CaptureController({
      create: () => creation.promise,
      status: async () => { throw new Error("Unexpected poll"); },
      cancel: async (id) => { canceled.push(id); return job("canceled", true); },
      onUpdate: () => {}, onRetry: () => {}, onError: () => {},
      onComplete: (res) => { finished.resolve(res); }, onIdle: () => {}, pollMs: 1,
    });
    c1.start(request);
    c1.cancel();
    creation.resolve(job("preparing"));
    expect(await finished.promise).toMatchObject({ phase: "canceled", recordingAvailable: true });
    expect(canceled).toEqual([identity.id]);

    const started = deferred<AbortSignal | undefined>();
    const idle = deferred<void>();
    const errors: unknown[] = [];
    const c2 = new CaptureController({
      create: async () => job("ready"), status: async () => job("ready"), cancel: async () => job("canceled"),
      onUpdate: () => {}, onRetry: () => {},
      onComplete: (_r, signal) => {
        started.resolve(signal);
        return new Promise<void>((_res, rej) => signal?.addEventListener("abort", () => rej(new DOMException("Canceled", "AbortError")), { once: true }));
      },
      onError: (err) => errors.push(err), onIdle: () => idle.resolve(), pollMs: 1,
    });
    c2.start(request);
    const sig = await started.promise;
    c2.cancel();
    await idle.promise;
    expect(sig?.aborted).toBe(true);
    expect((errors[0] as Error).name).toBe("AbortError");
  });

  test("Rejects mismatched source, generation, plan, or job identity and ignores disposed runs", async () => {
    const expectedWorkerGeneration = "a".repeat(64);
    const plan = crypto.randomUUID();
    for (const [req, createJob, statusJob, pattern] of [
      [request, { ...job("ready"), sourceHash: "b".repeat(64) }, job("ready"), /source identity/i],
      [{ ...request, expectedWorkerGeneration }, { ...job("ready"), workerGeneration: "b".repeat(64), capturePlanId: plan }, job("ready"), /worker|identity/i],
      [{ ...request, expectedWorkerGeneration }, { ...job("recording"), workerGeneration: expectedWorkerGeneration, capturePlanId: plan },
        { ...job("ready"), workerGeneration: expectedWorkerGeneration, capturePlanId: crypto.randomUUID() }, /plan|identity/i],
      [request, job("recording"), { ...job("ready"), id: "different-job" }, /source identity/i],
    ] as const) {
      const failed = deferred<string>();
      const ctrl = new CaptureController({
        create: async () => createJob, status: async () => statusJob, cancel: async () => job("canceled"),
        onUpdate: () => {}, onRetry: () => {}, onComplete: () => {},
        onError: (e) => failed.resolve((e as Error).message), onIdle: () => {}, pollMs: 1,
      });
      ctrl.start(req);
      expect(await failed.promise).toMatch(pattern);
      ctrl.dispose();
    }

    const first = deferred<CaptureJob>();
    const idle = deferred<void>();
    const completed: string[] = [];
    let starts = 0;
    const ctrl = new CaptureController({
      create: () => { starts += 1; return starts === 1 ? first.promise : Promise.resolve(job("ready")); },
      status: async () => job("ready"), cancel: async () => job("canceled"),
      onUpdate: () => {}, onRetry: () => {}, onComplete: (r) => { completed.push(r.id); }, onError: () => {},
      onIdle: () => idle.resolve(), pollMs: 1,
    });
    ctrl.start(request);
    ctrl.dispose();
    ctrl.start(request);
    first.resolve({ ...job("ready"), id: "retired-job" });
    await idle.promise;
    expect(completed).toEqual([identity.id]);
  });
});

describe("Capture recording, settings, and status", () => {
  test("Validates owned recording identity, CRLF source, fixture rejection, and settings", async () => {
    const text = await readFile("tests/fixtures/recordings/c-host.json", "utf8");
    const trace = await readFixtureTrace("tests/fixtures/recordings/c-host.json");
    const original = trace.bundle.sources.find((s) => s.id === "original")!;
    const jobInfo = { id: trace.bundle.runId };
    const inspection = { submittedText: original.text, canonicalText: original.text, sourceHash: original.sha256 };

    expect((await validateCaptureRecording(text, jobInfo, inspection)).runId).toBe(jobInfo.id);
    await expect(validateCaptureRecording(text, { id: "another-run" }, inspection)).rejects.toThrow("does not match");
    await expect(validateCaptureRecording(text, jobInfo, { ...inspection, sourceHash: "0".repeat(64) })).rejects.toThrow("does not match");

    const env = JSON.parse(text) as { evidence: { data: TraceBundle } };
    env.evidence.data.origin = "test-fixture";
    await expect(validateCaptureRecording(JSON.stringify(env), jobInfo, inspection)).rejects.toThrow("does not match");

    const crlf = JSON.parse(text) as { evidence: { data: TraceBundle } };
    const submitted = inspection.canonicalText.replaceAll("\n", "\r\n");
    crlf.evidence.data.sources.push({ id: "submitted", text: submitted, sha256: await sha256(submitted) });
    await expect(validateCaptureRecording(JSON.stringify(crlf), jobInfo, { ...inspection, submittedText: submitted })).resolves.toBeDefined();

    const base = await emptyNativeFixture();
    const baseOrig = base.timeline.sources.find((s) => s.id === "original")!;
    const baseInsp = { submittedText: baseOrig.text, canonicalText: baseOrig.text, sourceHash: baseOrig.sha256 };
    const options = { deadlineMs: 30_000, focus: { kind: "atomic" as const } };
    await expect(validateCaptureRecording(JSON.stringify({ ...base, captureOptions: options }), { id: base.timeline.runId }, baseInsp, undefined, options)).resolves.toBeDefined();
    await expect(validateCaptureRecording(JSON.stringify({ ...base, captureOptions: options }), { id: base.timeline.runId }, baseInsp)).rejects.toThrow("does not match");
  });

  test("Parses capture settings, reports invalid fields, and formats status messages safely", () => {
    expect(parseCaptureSettings({ deadline: "", archive: "", focus: "all", lines: "" })).toEqual({});
    expect(parseCaptureSettings({ deadline: "30", archive: "64", focus: "atomic", lines: "" }))
      .toEqual({ deadlineMs: 30_000, archiveBytes: 64 * 1024 * 1024, focus: { kind: "atomic" } });
    expect(parseCaptureSettings({ deadline: "1", archive: "0", focus: "source-lines", lines: "8, 3 2" }))
      .toEqual({ deadlineMs: 1_000, focus: { kind: "source-lines", lines: [2, 3, 8] } });
    for (const [changes, field] of [
      [{ deadline: "61" }, "deadline"], [{ archive: "257" }, "archive"],
      [{ focus: "bogus" }, "focus"], [{ focus: "source-lines", lines: "2,2" }, "lines"],
    ] as const) {
      expect(() => parseCaptureSettings({ deadline: "", archive: "", focus: "all", lines: "", ...changes })).toThrow();
      try { parseCaptureSettings({ deadline: "", archive: "", focus: "all", lines: "", ...changes }); }
      catch (err) { expect(err).toMatchObject({ field }); }
    }

    const baseJob: Extract<CaptureJob, { phase: "ready" }> = {
      id: "run", inspectionId: "i", sourceHash: "a".repeat(64), phase: "ready", outcome: { kind: "passed" }, error: null, recordingAvailable: true,
    };
    expect(captureMessage({ ...baseJob, outcome: { kind: "witnessed" } }))
      .toBe("Recording ready. Diagnostic evidence is available; inspect its provenance and coverage.");
    expect(captureMessage({ ...baseJob, outcome: { kind: "failed-check" } })).toBe("Recording ready. A program check failed.");
    expect(captureMessage({ ...baseJob, phase: "canceled", outcome: { kind: "canceled" } })).toBe("Capture canceled.");
    expect(captureMessage({ ...baseJob, phase: "failed", outcome: { kind: "incomplete" }, recordingAvailable: false,
      error: { code: "BUILD_FAILED", message: "Compilation failed: error at /tmp/witness-work-Ab12Cd/original.c:31:1" } }))
      .toBe("Capture failed: Compilation failed: error at original.c:31:1");
  });
});
