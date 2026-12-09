import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "bun:test";
import { planSource } from "../../../../tools/standalone/plan";
import { validateRecording } from "../../../../src/core/recording/index";

// Exercise worker cleanup with a guest
// Check process reaping and temporary file handling
// Keep capture capacity owned until cleanup settles

const files = await import("node:fs/promises");
const remove = files.rm;
const scratchPrefix = join(tmpdir(), "witness-worker-");
let withheld: string | undefined;
let cleanupAttempts = 0;

// Fail just the first private scratch removal while preserving real filesystem behavior
mock.module("node:fs/promises", () => ({
  ...files,
  async rm(path: Parameters<typeof files.rm>[0], options?: Parameters<typeof files.rm>[1]) {
    if (String(path).startsWith(scratchPrefix)) {
      cleanupAttempts++;
      if (!withheld) {
        withheld = String(path);
        throw new Error("Simulated removal failure");
      }
    }
    return remove(path, options);
  },
}));

const { createCaptureWorker } = await import("../../../../src/server/worker/capture/run");
const worker = createCaptureWorker();
const active = worker.generation;
if (!worker.available || !active) throw new Error("A configured native worker is required");
const generation: string = active;
const source = '#include <stdio.h>\nint main(void) { puts("cleanup proof"); return 0; }\n';
async function capture() {
  const planned = await planSource({ source, runId: crypto.randomUUID(), inspectionId: crypto.randomUUID() });
  if (!planned.ok) throw new Error(planned.message);
  const capturePlanId = crypto.randomUUID();
  const context = { signal: new AbortController().signal, onPhase: () => {}, workerGeneration: generation, capturePlanId };
  return { plan: planned.plan, capturePlanId, result: await worker.capture(planned.plan, context) };
}

async function checkRecording(recording: string | null, runId: string): Promise<void> {
  assert.ok(recording);
  const validated = await validateRecording(recording, "supervised");
  assert.equal(validated.kind, "native");
  if (validated.kind !== "native") throw new Error("Expected native recording");
  assert.equal(validated.trace.bundle.runId, runId);
  assert.equal(validated.trace.bundle.supervisor.code, "0");
  assert.equal(validated.trace.output.stdout, "cleanup proof\n");
}

try {
  const first = await capture();
  assert.equal(first.result.error?.code, "WORKER_CLEANUP_FAILED");
  assert.equal(first.result.workerGeneration, generation);
  assert.equal(first.result.capturePlanId, first.capturePlanId);
  await checkRecording(first.result.recording, first.plan.runId);
  assert.ok(withheld);
  assert.ok((await files.stat(withheld)).isDirectory());

  const next = await capture();
  assert.equal(next.result.error, null);
  assert.equal(next.result.workerGeneration, generation);
  assert.equal(next.result.capturePlanId, next.capturePlanId);
  assert.equal(next.result.outcome.kind, first.result.outcome.kind);
  await checkRecording(next.result.recording, next.plan.runId);
  assert.equal(cleanupAttempts, 3);
  await assert.rejects(files.stat(withheld), { code: "ENOENT" });
} finally {
  if (withheld) await remove(withheld, { recursive: true, force: true });
}
