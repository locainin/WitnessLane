// Runs the capture entry point inside the isolated guest
// Emits phase, result and bounded raw event frames
// Removes owned temporary data after the capture settles

import { chown, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { CaptureWorkerResultSchema, type CapturePhase } from "../../src/core/capture";
import { readGuestRequest } from "./guest-support";
import { guestPrefix } from "../../src/core/capture/guest-policy";
import { runPlan } from "./run-plan";
import { RawStream } from "./io/streams";
import { BuildEvidenceStream } from "./build/evidence-stream";
import { gzipSync } from "node:zlib";
import { drainSerial, finishSerialResult } from "./guest-support";
import { guestEnvironment } from "./guest-support";

const { runId, plan, archiveBytes, buildEvidence } = await readGuestRequest("/request.json");

function frame(value: object, done?: (error?: Error | null) => void): void {
  process.stdout.write(`WITNESS/1 ${JSON.stringify({ runId, ...value })}\n`, done);
}

function flushFrame(value: object): Promise<void> {
  return new Promise((resolve, reject) => frame(value, (error) => error ? reject(error) : resolve()));
}

const rawStream = archiveBytes ? new RawStream(archiveBytes,
  (offset, data) => {
    const compressed = gzipSync(data, { level: 1 });
    const useCompression = compressed.length < data.length;
    return flushFrame({ type: "raw", offset, ...(useCompression ? { encoding: "gzip" } : {}),
      data: (useCompression ? compressed : Buffer.from(data)).toString("base64") });
  },
  (bytes, truncated) => flushFrame({ type: "raw-end", bytes, truncated })) : undefined;
const abort = new AbortController();
const buildStream = buildEvidence ? new BuildEvidenceStream(buildEvidence.budgetBytes, (value) => flushFrame(value), abort.signal) : undefined;

const scratch = await mkdtemp("/tmp/witness-work-");
const artifacts = await mkdtemp("/root/witness-output-");
const stop = () => abort.abort();
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
try {
  // Only the dropped-privilege compiler and target can write this workspace
  await chown(scratch, 1000, 1000);
  const env = guestEnvironment(scratch, plan.captureOptions?.profile);

  const result = await runPlan(plan, {
    root: "/app", scratch, output: join(artifacts, "output"), env, prefix: guestPrefix, guest: true,
    owner: { executable: "/app/wl-process-owner", cgroupRoot: "/sys/fs/cgroup/witnesslane" }, signal: abort.signal,
    onPhase: (phase: CapturePhase) => frame({ type: "phase", phase }), rawStream, buildEvidence: buildStream,
  });
  // A build that stops early still reports that its evidence is incomplete
  await buildStream?.finishIncomplete();
  // Finish writing and transmitting the result before the guest powers off
  const validated = CaptureWorkerResultSchema.parse(result);
  let wireFrame: { type: "result"; recordingEncoding?: "gzip"; result: typeof validated } = { type: "result", result: validated };
  if (validated.recording !== null) {
    const raw = Buffer.from(validated.recording, "utf8");
    const compressed = gzipSync(raw, { level: 1 });
    const encoded = compressed.toString("base64");
    if (encoded.length < raw.length) {
      wireFrame = { type: "result", recordingEncoding: "gzip", result: { ...validated, recording: encoded } };
    }
  }
  await finishSerialResult(() => flushFrame(wireFrame),
    () => drainSerial(process.stdout.fd));
} finally {
  process.off("SIGTERM", stop);
  process.off("SIGINT", stop);
  await rm(scratch, { recursive: true, force: true });
  await rm(artifacts, { recursive: true, force: true });
}
