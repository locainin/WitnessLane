import { expect } from "bun:test";
import type { NativeRecordingBundle, ValidatedNativeTrace } from "../../../src/core/recording/native";
import { CaptureJobSchema, type CaptureJob } from "../../../src/core/capture/index";
import { InspectionSchema, type Inspection } from "../../../src/core/source/protocol";
import { validateRecording } from "../../../src/core/recording/index";
import type { TargetEnv } from "../../../src/core/capture/target-env";
import { startServer } from "../../../src/server/main";
import { cp, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

// Check the build receipt retained by an isolated capture
// Compare recorded units, tools, and profile with the guest policy
// Keep toolchain validation independent from browser presentation


type Units = { host: "c" | "rust"; c: boolean; rust: boolean; profile?: "observe" | "observe-tsan" };

export function expectGuestBuildReceipt(envelope: NativeRecordingBundle | undefined, runId: string, units: Units): void {
  expect(envelope).toBeDefined();
  if (!envelope) throw new Error("Missing native recording envelope");
  expect(envelope.timeline.runId).toBe(runId);
  expect(envelope.timeline.commandAudit).toBeUndefined();
  expect(envelope.observationProfile).toBe(units.profile ?? "observe");
  const receipt = envelope.buildReceipt;
  expect(receipt).toBeDefined();
  if (!receipt || receipt.version !== 2) throw new Error("Expected v2 build receipt");
  expect(receipt.executableSha256).toBe(envelope.binarySha256 ?? null);
  expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(receipt.invocationSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(receipt.tools.clang).toMatch(/^[a-f0-9]{64}$/);
  expect(receipt.tools.opt).toMatch(/^[a-f0-9]{64}$/);
  expect(receipt.tools.observerPlugin).toMatch(/^[a-f0-9]{64}$/);
  if (units.rust) expect(receipt.tools.rustc).toMatch(/^[a-f0-9]{64}$/);
  else expect(receipt.tools.rustc).toBeUndefined();
  const expectedLanguages: ("c" | "rust")[] = [...(units.c ? ["c" as const] : []), ...(units.rust ? ["rust" as const] : [])];
  expect(receipt.units.map(({ language }) => language)).toEqual(expectedLanguages);
  for (const unit of receipt.units) {
    expect(unit.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(unit.irSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(unit.compilerSha256).toMatch(/^[a-f0-9]{64}$/);
  }
}

// Run a capture through the local server API
// Check inspection, job completion and recording identity
// Use the isolated worker for native integration tests

async function json(response: Response, expected: number): Promise<unknown> {
  const body = await response.text();
  expect(response.status, body).toBe(expected);
  return JSON.parse(body) as unknown;
}

type Captured = { inspection: Inspection; job: CaptureJob; trace: ValidatedNativeTrace; recordingText: string };
type BuildFailed = { inspection: Inspection; job: CaptureJob; trace: null };

type Profile = "observe" | "observe-tsan";
export function captureThroughApi(source: string, expected?: "recording", profile?: Profile, targetEnv?: TargetEnv): Promise<Captured>;
export function captureThroughApi(source: string, expected: "build-failure" | "unsupported", profile?: Profile, targetEnv?: TargetEnv): Promise<BuildFailed>;
export async function captureThroughApi(source: string, expected: "recording" | "build-failure" | "unsupported" = "recording", profile: Profile = "observe", targetEnv?: TargetEnv): Promise<Captured | BuildFailed> {
  const app = startServer({ port: 0 });
  const base = `http://127.0.0.1:${app.server.port}`;
  const headers = { Authorization: `Bearer ${app.token}`, "Content-Type": "application/json" };
  const request = (path: string, method = "GET", body?: unknown) => fetch(base + path, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const inspection = InspectionSchema.parse(await json(await request("/api/inspect", "POST", { text: source }), 200));
    const canonical = source.replaceAll("\r\n", "\n");
    expect(inspection.canonicalText).toBe(canonical);
    expect(inspection.sourceHash).toBe(new Bun.CryptoHasher("sha256").update(canonical).digest("hex"));
    const input = { inspectionId: inspection.id, expectedSourceHash: inspection.sourceHash, clientRequestId: crypto.randomUUID(), captureOptions: { profile }, targetEnv };
    let job = CaptureJobSchema.parse(await json(await request("/api/runs", "POST", input), 202));
    const duplicate = CaptureJobSchema.parse(await json(await request("/api/runs", "POST", input), 202));
    expect(duplicate.id).toBe(job.id);
    const deadline = Date.now() + 130_000;
    while (!["ready", "failed", "canceled"].includes(job.phase) && Date.now() < deadline) {
      await Bun.sleep(75);
      job = CaptureJobSchema.parse(await json(await request(`/api/runs/${job.id}`), 200));
    }
    if (expected !== "recording") {
      expect(job.phase, JSON.stringify(job)).toBe("failed");
      expect(job.error?.code).toBe(expected === "build-failure" ? "BUILD_FAILED" : "UNSUPPORTED_SOURCE");
      expect(job.recordingAvailable).toBe(false);
      return { inspection, job, trace: null };
    }
    expect(job.phase, JSON.stringify(job)).toBe("ready");
    expect(job.error).toBeNull();
    expect(job.recordingAvailable).toBe(true);
    const response = await request(`/api/runs/${job.id}/recording`);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const recording = await validateRecording(text, "supervised");
    expect(recording.kind).toBe("native");
    if (recording.kind !== "native") throw new Error("Expected a native recording");
    expect(recording.trace.provenance).toBe("supervised");
    expect(recording.trace.bundle.origin).toBe("native-recording");
    expect(recording.trace.bundle.runId).toBe(job.id);
    const original = recording.trace.bundle.sources.find((item) => item.id === "original");
    expect(original).toEqual({ id: "original", text: inspection.canonicalText, sha256: inspection.sourceHash });
    expect(inspection.submittedText).toBe(source);
    return { inspection, job, trace: recording.trace, recordingText: text };
  } finally {
    await app.server.stop(true);
  }
}

// Stages the files needed to run the server outside the checkout
// Keeps isolated integration tests aligned with runtime resource ownership


const packages = ["zod", "web-tree-sitter"] as const;

// This profile is read by capture validation even when capture is unavailable
const runtimeResources = ["tools/capture/llvm-observer/process-provider-effects.json"] as const;

export async function stageIsolatedServerProject(project: string, destination: string): Promise<void> {
  await cp(join(project, "src"), join(destination, "src"), { recursive: true });
  await cp(join(project, "vendor"), join(destination, "vendor"), { recursive: true });

  for (const dependency of packages) {
    await cp(join(project, "node_modules", dependency), join(destination, "node_modules", dependency), { recursive: true });
  }

  await cp(join(project, "package.json"), join(destination, "package.json"));
  for (const resource of runtimeResources) {
    const target = join(destination, resource);
    await mkdir(dirname(target), { recursive: true });
    await cp(join(project, resource), target);
  }
}

// Rescues a stopped test process only while its identity still matches

type Identity = { readonly group: number; readonly guest: number };

export function armOwnedProcessWatchdog(expected: Identity, identify: () => Identity,
  onRescue: () => void, delayMs: number): ReturnType<typeof setTimeout> {
  return setTimeout(() => {
    try {
      const current = identify();
      if (!Number.isSafeInteger(expected.group) || expected.group <= 1 ||
          current.group !== expected.group || current.guest !== expected.guest) return;
      process.kill(-expected.group, "SIGKILL");
      onRescue();
    } catch {
      // A missing or changed process is not safe to signal
    }
  }, delayMs);
}

// Bounds a readiness wait and stops waiting if the guest exits early

export async function waitForGuestPhase(ready: Promise<void>, guest: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ready,
      guest.then(() => { throw new Error("Guest exited before reporting a phase"); }),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Guest did not report a phase")), timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
