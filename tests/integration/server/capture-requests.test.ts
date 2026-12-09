// What: Tests server capture requests, retries, archive pinning, and identity binding.
// Why: Verifies cross-module behavior for server capture requests, retries, archive pinning, and identity binding across real boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { afterEach, expect, test } from "bun:test";
import type { SourceCapturePlan } from "../../../src/core/capture/index";
import { fixture, recordingJson } from "../../fixtures/core/trace";
import {
  captureSource as source,
  createClientPool,
  deferred,
  inspectCapture as inspect,
  recordingFor,
  startCapture as start,
  waitForCaptureStatus as status,
} from "../../fixtures/server/capture-http";

const pool = createClientPool();
const client = pool.client.bind(pool);
afterEach(() => pool.stopAll());

test("Requests foreign region selection and rejects conflicting retries", async () => {
  const received: SourceCapturePlan[] = [];
  const api = client({
    available: true, reason: null,
    async capture(plan: SourceCapturePlan) { received.push(plan); return { recording: null, outcome: { kind: "incomplete" }, error: null }; },
  });
  const text = "int main(void) { return 0; }\n/*\nfn helper() {}\n*/\n";
  const snapshot = await inspect(api, text);
  const request = { inspectionId: snapshot.id, expectedSourceHash: snapshot.sourceHash, clientRequestId: crypto.randomUUID() };
  const ambiguous = await api.request("/api/runs", "POST", request);
  expect(ambiguous.status).toBe(422);
  const result = await ambiguous.json() as { error: { code: string; regions: { id: string }[]; allowNone: boolean } };
  expect(result.error).toMatchObject({ code: "REGION_SELECTION_REQUIRED", allowNone: true });
  const selected = await api.request("/api/runs", "POST", { ...request, regionSelection: result.error.regions[0]!.id });
  expect(selected.status).toBe(202);
  await status(api, (await selected.json() as { id: string }).id, "failed");
  expect(received.at(-1)!.units.rust).toContain("helper");
  expect((await api.request("/api/runs", "POST", { ...request, regionSelection: "none" })).status).toBe(409);
});

test("Shares concurrent idempotent retries and enforces targetEnv and captureOptions bounds", async () => {
  const gate = deferred<void>();
  const received: SourceCapturePlan[] = [];
  const api = client({ available: true, reason: null, async capture(plan: SourceCapturePlan) {
    received.push(plan); await gate.promise; return { recording: null, outcome: { kind: "incomplete" }, error: null };
  } });
  const snapshot = await inspect(api, "int main(void) { return 0; }\n");
  const req = { inspectionId: snapshot.id, expectedSourceHash: snapshot.sourceHash, clientRequestId: crypto.randomUUID() };
  for (const bad of [{ targetEnv: [["LD_PRELOAD", "/tmp/lib.so"]] }, { captureOptions: { deadlineMs: 60_001 } }]) {
    expect((await api.request("/api/runs", "POST", { ...req, ...bad })).status).toBe(400);
  }
  const opts = { targetEnv: [["WL_SAFE_MODE", "1"], ["WL_LABEL", "x=y"]], captureOptions: { deadlineMs: 30_000, focus: { kind: "atomic" } } };
  const [first, second] = await Promise.all([
    api.request("/api/runs", "POST", { ...req, ...opts }),
    api.request("/api/runs", "POST", { ...req, ...opts }),
  ]);
  expect([first.status, second.status]).toEqual([202, 202]);
  const j1 = await first.json() as { id: string };
  expect((await second.json() as { id: string }).id).toBe(j1.id);
  expect(received).toHaveLength(1);
  expect((await api.request("/api/runs", "POST", { ...req, ...opts, captureOptions: { deadlineMs: 31_000 } })).status).toBe(409);
  gate.resolve();
  await status(api, j1.id, "failed");
});

test("Serves validated raw archives, bounds concurrent downloads, and discards invalid archives", async () => {
  const gate = deferred<void>();
  const api = client({
    available: true, reason: null,
    async capture(plan: SourceCapturePlan) { return { recording: recordingFor(plan.runId), outcome: { kind: "passed" }, error: null }; },
    async rawPage() {
      await gate.promise;
      return { offset: 0, nextOffset: 1, size: 1, truncated: false, sha256: "a".repeat(64), data: "YQ==" };
    },
  });
  const snapshot = await inspect(api);
  const job = await (await start(api, snapshot, crypto.randomUUID())).json() as { id: string };
  await status(api, job.id, "ready");
  expect((await api.request(`/api/runs/${job.id}/raw?offset=0&limit=1`, "GET", undefined, { Authorization: "" })).status).toBe(401);
  expect((await api.request(`/api/runs/${job.id}/raw?offset=-1&limit=1`)).status).toBe(400);

  const pending = Array.from({ length: 4 }, () => api.request(`/api/runs/${job.id}/raw-file`));
  await Bun.sleep(40);
  try { expect((await api.request(`/api/runs/${job.id}/raw-file`)).status).toBe(429); } finally { gate.resolve(); }
  const responses = await Promise.all(pending);
  expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  expect(await Promise.all(responses.map((r) => r.text()))).toEqual(["a", "a", "a", "a"]);

  const discarded: string[] = [];
  const badApi = client({
    available: true, reason: null,
    async capture() { return { recording: "invalid JSON", outcome: { kind: "passed" }, error: null }; },
    discardRaw(id: string) { discarded.push(id); },
  });
  const s2 = await inspect(badApi);
  const j2 = await (await start(badApi, s2, crypto.randomUUID())).json() as { id: string };
  await status(badApi, j2.id, "failed");
  expect(discarded).toEqual([j2.id]);
});

test("Pins active archives against eviction and bounds pinned history", async () => {
  const gate = deferred<void>();
  const started = deferred<void>();
  const discarded: string[] = [];
  let readers = 0;
  const api = client({
    available: true, reason: null,
    async capture(plan: SourceCapturePlan) { return { recording: recordingFor(plan.runId), outcome: { kind: "passed" }, error: null }; },
    discardRaw(id: string) { discarded.push(id); },
    async rawPage() {
      if (++readers === 4) started.resolve();
      await gate.promise;
      return { offset: 0, nextOffset: 1, size: 1, truncated: false, sha256: "a".repeat(64), data: "YQ==" };
    },
  });
  const snapshot = await inspect(api);
  const jobs: string[] = [];
  for (let i = 0; i < 4; i++) {
    const job = await (await start(api, snapshot, crypto.randomUUID())).json() as { id: string };
    jobs.push(job.id);
    await status(api, job.id, "ready");
  }
  const downloads = jobs.map((id) => api.request(`/api/runs/${id}/raw-file`));
  try {
    await started.promise;
    const blocked = await start(api, snapshot, crypto.randomUUID());
    expect(blocked.status).toBe(429);
    expect((await blocked.json() as { error: { code: string } }).error.code).toBe("RAW_ARCHIVE_BUSY");
    expect(discarded).toEqual([]);
  } finally { gate.resolve(); }
  await Promise.all(downloads);
  expect((await start(api, snapshot, crypto.randomUUID())).status).toBe(202);
  expect(discarded).toEqual([jobs[0]!]);
});

test("Pins generation and plan, rejects mismatched/cross-source recordings, and awaits cancel", async () => {
  const firstGen = "a".repeat(64);
  const gate = deferred<void>();
  const worker = {
    available: true, reason: null, generation: firstGen,
    async capture(plan: { runId: string; canonicalText: string }, ctx: { workerGeneration?: string | null; capturePlanId?: string }) {
      expect(plan.canonicalText).toBe(source);
      await gate.promise;
      return { recording: recordingFor(plan.runId), outcome: { kind: "failed-check" }, error: null,
        workerGeneration: ctx.workerGeneration, capturePlanId: ctx.capturePlanId };
    },
  };
  const api = client(worker);
  const insp = await inspect(api);
  const res = await api.request("/api/runs", "POST", {
    inspectionId: insp.id, expectedSourceHash: insp.sourceHash, clientRequestId: crypto.randomUUID(), expectedWorkerGeneration: firstGen,
  });
  expect(res.status).toBe(202);
  const job = await res.json() as { id: string; workerGeneration: string; capturePlanId: string };
  worker.generation = "b".repeat(64);
  gate.resolve();
  expect((await status(api, job.id, "ready")).recordingAvailable).toBe(true);
  expect((await api.request("/api/runs/unknown", "GET", undefined, { Authorization: "Bearer wrong" })).status).toBe(401);
  expect((await api.request("/api/runs/unknown/recording", "GET", undefined, { Origin: "http://evil.example" })).status).toBe(403);

  const mismatched = client({ available: true, reason: null, generation: firstGen,
    capture: async (plan: { runId: string }, ctx: { capturePlanId: string }) => ({
      recording: recordingFor(plan.runId), outcome: { kind: "passed" }, error: null, workerGeneration: "b".repeat(64), capturePlanId: ctx.capturePlanId,
    }) });
  const mJob = await (await start(mismatched, await inspect(mismatched), crypto.randomUUID())).json() as { id: string };
  expect((await status(mismatched, mJob.id, "failed")).error?.code).toBe("WORKER_IDENTITY_MISMATCH");

  const other = recordingJson(await fixture());
  const cross = client({ available: true, reason: null, capture: async (p: { runId: string }) => ({ recording: recordingFor(p.runId, other), outcome: { kind: "passed" }, error: null }) });
  const cJob = await (await start(cross, await inspect(cross), crypto.randomUUID())).json() as { id: string };
  expect((await status(cross, cJob.id, "failed")).recordingAvailable).toBe(false);

  const exit = deferred<void>(), canceled = deferred<void>();
  const cancelApi = client({ available: true, reason: null, async capture(_p: unknown, ctx: { signal: AbortSignal }) {
    ctx.signal.addEventListener("abort", () => canceled.resolve(), { once: true });
    await exit.promise;
    return { recording: null, outcome: { kind: "canceled" }, error: null };
  } });
  const cInsp = await inspect(cancelApi);
  const kJob = await (await start(cancelApi, cInsp, crypto.randomUUID())).json() as { id: string };
  expect((await cancelApi.request(`/api/runs/${kJob.id}/cancel`, "POST")).status).toBe(200);
  await canceled.promise;
  expect((await start(cancelApi, cInsp, crypto.randomUUID())).status).toBe(409);
  exit.resolve();
  await status(cancelApi, kJob.id, "canceled");
  expect((await start(cancelApi, cInsp, crypto.randomUUID())).status).toBe(202);
});
