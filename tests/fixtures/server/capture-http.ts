// Shared HTTP harness for server capture integration tests

import { expect } from "bun:test";
import { readFile } from "node:fs/promises";
import type { TraceBundle } from "../../../src/core/trace";
import { startServer } from "../../../src/server/main";
import { canonical, digest, fixture, recordingJson } from "../core/trace";

export const captureSource = await readFile(
  new URL("../../../tests/fixtures/samples/CinRust/lost_update/lost_update.c", import.meta.url),
  "utf8",
);

export async function traceFor(text: string, mutate?: (bundle: TraceBundle) => void): Promise<string> {
  const bundle = await fixture();
  const firstLine = { start: 0, end: Math.max(1, text.indexOf("\n")), startLine: 1, endLine: 1 };
  bundle.origin = "native-recording";
  bundle.sources = [{ id: "original", text, sha256: await digest(text) }];
  for (const item of [...bundle.siteMap, ...bundle.callables]) { item.sourceId = "original"; item.range = firstLine; }
  for (const item of bundle.resources) { item.sourceId = "original"; item.range = firstLine; }
  bundle.instrumentation.siteMapHash = await digest(canonical(bundle.siteMap));
  mutate?.(bundle);
  return recordingJson(bundle);
}

export const captureRecording = await traceFor(captureSource);

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export function createClientPool() {
  const apps: ReturnType<typeof startServer>[] = [];
  return {
    async stopAll() {
      await Promise.all(apps.splice(0).map((app) => app.server.stop(true)));
    },
    client(worker: unknown) {
      const app = startServer({ port: 0, captureWorker: worker } as Parameters<typeof startServer>[0]);
      apps.push(app);
      const base = `http://127.0.0.1:${app.server.port}`;
      const headers = { Authorization: `Bearer ${app.token}`, "Content-Type": "application/json" };
      return {
        request: (path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) => fetch(base + path, {
          method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      };
    },
  };
}

export type CaptureClient = ReturnType<ReturnType<typeof createClientPool>["client"]>;

export function recordingFor(runId: string, sourceRecording = captureRecording) {
  const envelope = JSON.parse(sourceRecording) as { evidence: { data: { runId: string; events: { runId: string }[] } } };
  const bundle = envelope.evidence.data;
  bundle.runId = runId;
  for (const event of bundle.events) event.runId = runId;
  return JSON.stringify(envelope);
}

export async function inspectCapture(api: CaptureClient, text = captureSource) {
  const response = await api.request("/api/inspect", "POST", { text });
  expect(response.status).toBe(200);
  return await response.json() as { id: string; sourceHash: string };
}

export function startCapture(api: CaptureClient, inspection: { id: string; sourceHash: string }, clientRequestId: string) {
  return api.request("/api/runs", "POST", { inspectionId: inspection.id, expectedSourceHash: inspection.sourceHash, clientRequestId });
}

export async function waitForCaptureStatus(api: CaptureClient, id: string, phase: string | string[]) {
  const expected = typeof phase === "string" ? [phase] : phase;
  for (let i = 0; i < 100; i++) {
    const response = await api.request(`/api/runs/${id}`);
    const job = await response.json() as { phase: string; outcome: { kind: string } | null; error: { code: string; message: string } | null; recordingAvailable: boolean };
    if (expected.includes(job.phase)) return job;
    await Bun.sleep(5);
  }
  throw new Error(`Capture did not reach ${expected.join(" or ")}`);
}
