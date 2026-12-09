// Coordinates one isolated capture and its retained raw archive
// Verifies the worker generation and available host resources
// Keeps capacity occupied until execution and cleanup settle

import { constants, accessSync, lstatSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapturePlan, CaptureWorker, CaptureWorkerResult } from "../../../core/capture";
import { requestArchive } from "./archive";
import { sourceHashesMatch } from "../hashes";
import { prepareWorkerImage, workerImageLimits } from "./image";
import { canceled, captureOutcome, failure } from "./outcome";
import { runKvm } from "./process";
import { createWorkerGenerationStore, supportsWorkerLanguage, supportsWorkerProfile, type WorkerGeneration } from "../generation/store";
import { workerPaths } from "../paths";
import { captureBudget, inspectResources } from "../../resources/host";
import { maxCaptureArchiveBytes, type CaptureResources } from "../../../core/capture/options";
import { isNativeRecordingVersion } from "../../../core/recording/version";
import { parseUnambiguousJson } from "../../../core/recording/input";
import { maxBuildEvidenceBytes, maxBuildEvidenceIndexBytes } from "../../../core/capture/build-evidence";
import { RawArchive } from "../../raw-archive";
import { BuildEvidenceStore } from "../../build-evidence-store";
import { guestMemoryMiB, guestResourceState, guestScratchFits } from "../../resources/guest";
import { matchesWorkerProfile } from "./check-profile";

const unavailable = "The isolated worker is unavailable. Check its status or select Repair worker.";
const changed = "The worker image or its source changed. Check its status or select Repair worker.";
type CaptureContext = Parameters<CaptureWorker["capture"]>[1];
interface JobFiles { scratch: string | undefined }
interface WorkerState { active: boolean; pendingCleanup: string | undefined; store: ReturnType<typeof createWorkerGenerationStore>;
  paths: { root: string; cache: string }; archives: Map<string, RawArchive>; buildEvidence: Map<string, BuildEvidenceStore> }
function cleanupFailure(originalCode?: string): NonNullable<CaptureWorkerResult["error"]> {
  const message = "The worker could not remove its temporary files. A later capture will retry cleanup.";
  const detail = originalCode ? ` Original capture error: ${JSON.stringify(originalCode.slice(0, 64))}.` : "";
  return { code: "WORKER_CLEANUP_FAILED", message: message + detail };
}

function regular(path: string, maxBytes: number): number {
  const file = lstatSync(path);
  if (!file.isFile() || file.size === 0 || file.size > maxBytes) throw new Error("Invalid worker file");
  return file.size;
}

function installed(generation: WorkerGeneration): void {
  accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
  accessSync("/usr/bin/qemu-system-x86_64", constants.X_OK);
  for (const path of ["/usr/bin/python3", "/usr/bin/prlimit", "/usr/bin/flock", "/usr/bin/timeout", "/usr/bin/setpriv", "/usr/bin/bash"]) accessSync(path, constants.X_OK);
  regular(generation.kernel, 64 * 1024 * 1024);
  regular(generation.image, 1024 * 1024 * 1024);
}

function measuredNumber(value: bigint | null): number | null {
  return value === null || value > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(value);
}

function resourceFailure(state: ReturnType<typeof guestResourceState>): CaptureWorkerResult | null {
  if (state === "memory-unknown") return failure("HOST_MEMORY_UNKNOWN", "The worker could not determine its available memory.");
  if (state === "memory-low") return failure("HOST_MEMORY_LOW", `The worker needs at least ${guestMemoryMiB} MiB for its guest, plus host and temporary storage overhead.`);
  if (state === "storage-low") return failure("HOST_STORAGE_LOW", "The worker needs more free temporary storage for its private image.");
  return null;
}

async function captureJob(plan: CapturePlan, context: CaptureContext, generation: WorkerGeneration, files: JobFiles, state: WorkerState): Promise<CaptureWorkerResult> {
  const { paths } = state;
  const profile = plan.captureOptions?.profile ?? "observe";
  if (!supportsWorkerProfile(generation.manifest, profile)) {
    return failure("WORKER_PROFILE_UNAVAILABLE", `The active worker does not support the ${profile} capture profile. Repair the worker with that profile available.`);
  }
  if (plan.units.rust && !supportsWorkerLanguage(generation.manifest, "rust")) {
    return failure("WORKER_LANGUAGE_UNAVAILABLE", "The active worker was built without Rust support. Repair it after installing the pinned Rust toolchain.");
  }
  if (!await sourceHashesMatch(paths.root, generation.manifest.sources, context.signal)) return failure("WORKER_CHANGED", changed);
  if (context.signal.aborted) return canceled();
  let snapshot: Awaited<ReturnType<typeof inspectResources>>;
  try { snapshot = await inspectResources(paths.cache); }
  catch { return failure("HOST_RESOURCES_UNKNOWN", "The worker could not determine available system resources."); }
  const requested = plan.captureOptions?.archiveBytes ?? 0;
  const requestedEvidence = context.releaseEvidence?.budgetBytes ?? 0;
  if (context.releaseEvidence && (!Number.isSafeInteger(requestedEvidence) || requestedEvidence <= 0 || requestedEvidence > maxBuildEvidenceBytes)) {
    return failure("CAPTURE_BUILD_EVIDENCE_INVALID", "The release build evidence budget is invalid.");
  }
  if (state.archives.has(plan.runId) || state.buildEvidence.has(plan.runId)) return failure("CAPTURE_ID_REUSED", "The capture identity is already in use.");
  const retained = [...state.archives.values()].reduce((sum, archive) => sum + archive.info().size, 0);
  const retainedEvidence = [...state.buildEvidence.values()].reduce((sum, evidence) => {
    const info = evidence.info();
    return sum + info.bytes + (info.truncated ? 0 : maxBuildEvidenceIndexBytes);
  }, 0);
  let archive: RawArchive | undefined;
  let buildEvidence: BuildEvidenceStore | undefined;
  let resources: CaptureResources | undefined;
  try {
  files.scratch = await mkdtemp(join(tmpdir(), "witness-worker-"));
  // Count the actual private copy and the largest possible request before writing
  const limits = await workerImageLimits(generation);
  const evidenceRequest = requestedEvidence ? { buildEvidence: { purpose: "release", budgetBytes: requestedEvidence } } : {};
  const estimate = requestArchive(JSON.stringify({ runId: plan.runId, plan, ...(requested ? { archiveBytes: requested } : {}), ...evidenceRequest }));
  const copyBytes = BigInt(limits.kernel + limits.image + estimate.length + 3);
  let scratch: Awaited<ReturnType<typeof inspectResources>>;
  try { scratch = await inspectResources(files.scratch); }
  catch { return failure("HOST_RESOURCES_UNKNOWN", "The worker could not determine temporary storage resources."); }
  if (context.signal.aborted) return canceled();
  if (!guestScratchFits(scratch.diskAvailableBytes, scratch.diskTotalBytes, copyBytes)) {
    return failure("HOST_STORAGE_LOW", "The worker needs more free temporary storage for its private image.");
  }
  const sameVolume = (requested > 0 || requestedEvidence > 0) && (await stat(paths.cache)).dev === (await stat(files.scratch)).dev;
  let archiveBytes = 0n;
  let reserveBytes = 0n;
  if (requested || requestedEvidence) {
    // The scratch copy and archive may share the same filesystem
    const available = sameVolume && snapshot.diskAvailableBytes > copyBytes ? snapshot.diskAvailableBytes - copyBytes
      : sameVolume ? 0n : snapshot.diskAvailableBytes;
    const budget = captureBudget({ ...snapshot, diskAvailableBytes: available }, BigInt(retained + retainedEvidence));
    const evidenceReservation = requestedEvidence ? BigInt(requestedEvidence + maxBuildEvidenceIndexBytes) : 0n;
    if (evidenceReservation > budget.diskBudgetBytes) {
      return failure("CAPTURE_STORAGE_UNAVAILABLE", "The release build evidence has no available storage budget.");
    }
    const sessionRemaining = Math.max(0, maxCaptureArchiveBytes - retained);
    const effective = Number([BigInt(requested), budget.diskBudgetBytes - evidenceReservation, BigInt(sessionRemaining)].reduce((a, b) => a < b ? a : b));
    if (requested && !effective) return failure("CAPTURE_STORAGE_UNAVAILABLE", "The capture archive has no available storage budget.");
    archiveBytes = BigInt(effective);
    reserveBytes = budget.diskReserveBytes;
    resources = { memoryAvailableBytes: measuredNumber(snapshot.memoryAvailableBytes),
      storageAvailableBytes: measuredNumber(snapshot.diskAvailableBytes), archiveBudgetBytes: effective,
      ...(requestedEvidence ? { buildEvidenceBudgetBytes: requestedEvidence } : {}) };
  }
  const totalBytes = archiveBytes + (requestedEvidence ? BigInt(requestedEvidence + maxBuildEvidenceIndexBytes) : 0n);
  const before = resourceFailure(guestResourceState(scratch, copyBytes, 0n, snapshot.diskBackedByMemory ? totalBytes : 0n));
  if (before) return before;
  if (archiveBytes) {
    try { archive = new RawArchive(paths.cache, Number(archiveBytes), reserveBytes); }
    catch { return failure("CAPTURE_STORAGE_UNAVAILABLE", "The worker could not create its private capture archive."); }
  }
  if (requestedEvidence) {
    try { buildEvidence = new BuildEvidenceStore(paths.cache, plan.runId, requestedEvidence, reserveBytes); }
    catch { return failure("CAPTURE_STORAGE_UNAVAILABLE", "The worker could not create private build evidence storage."); }
  }
  // Source bytes travel as data under one fixed guest path
  const request = requestArchive(JSON.stringify({ runId: plan.runId, plan, ...(archive ? { archiveBytes: archive.limit } : {}), ...evidenceRequest }));
  const prepared = await prepareWorkerImage(files.scratch, request, generation, context.signal, limits);
  if (prepared === null) return failure("WORKER_CHANGED", changed);
  if (context.signal.aborted) return canceled();
  try { scratch = await inspectResources(files.scratch); }
  catch { return failure("HOST_RESOURCES_UNKNOWN", "The worker could not determine temporary storage resources."); }
  if (context.signal.aborted) return canceled();
  const after = resourceFailure(guestResourceState(scratch, 0n, sameVolume ? totalBytes : 0n,
    snapshot.diskBackedByMemory ? totalBytes : 0n));
  if (after) return after;
  const outcome = await runKvm({ kernel: prepared.jobKernel, initrd: prepared.initrd, lock: join(paths.cache, "capacity.lock"),
    runId: plan.runId, signal: context.signal, onPhase: context.onPhase, archive, buildEvidence });
  let result = captureOutcome(outcome);
  if (result.recording && !matchesWorkerProfile(result.recording, profile)) {
    return failure("WORKER_PROFILE_MISMATCH", "The isolated worker returned evidence for an unexpected capture profile.");
  }
  const archiveInfo = archive && result.recording ? archive.info() : undefined;
  const evidenceInfo = buildEvidence && outcome.kind === "finished" ? buildEvidence.info() : undefined;
  if (resources && result.recording) {
    const parsed: unknown = parseUnambiguousJson(result.recording);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("schemaVersion" in parsed) ||
        !isNativeRecordingVersion(parsed.schemaVersion)) throw new Error("Invalid resource recording");
    const recording = JSON.stringify({ ...parsed, captureResources: { ...resources,
      ...(archiveInfo ? { archive: { bytes: archiveInfo.size, truncated: archiveInfo.truncated, sha256: archiveInfo.sha256 } } : {}),
      ...(evidenceInfo ? { buildEvidence: { bytes: evidenceInfo.bytes, entries: evidenceInfo.entries, truncated: evidenceInfo.truncated,
        sha256: evidenceInfo.sha256, manifest: evidenceInfo.manifest } } : {}) } });
    result = { ...result, recording };
  }
  if (archive && archiveInfo) { state.archives.set(plan.runId, archive); archive = undefined; }
  if (buildEvidence && evidenceInfo && (result.recording || evidenceInfo.truncated)) {
    state.buildEvidence.set(plan.runId, buildEvidence);
    buildEvidence = undefined;
  }
  return result;
  } finally { archive?.close(); buildEvidence?.close(); }
}

function current(state: WorkerState): WorkerGeneration | null {
  try { return state.store.activeGeneration(); } catch { return null; }
}

function ready(state: WorkerState): boolean {
  try { const generation = state.store.activeGeneration(); installed(generation); return true; } catch { return false; }
}

function identify(result: CaptureWorkerResult, context: CaptureContext): CaptureWorkerResult {
  if (context.capturePlanId === undefined) return result;
  return { ...result, workerGeneration: context.workerGeneration ?? null, capturePlanId: context.capturePlanId };
}

async function execute(state: WorkerState, plan: CapturePlan, context: CaptureContext): Promise<CaptureWorkerResult> {
  if (context.signal.aborted) return identify(canceled(), context);
  if (state.active) return identify(failure("WORKER_BUSY", "Another capture is still stopping or running."), context);
  state.active = true;
  const files: JobFiles = { scratch: undefined };
  try {
    if (state.pendingCleanup) {
      try {
        await rm(state.pendingCleanup, { recursive: true, force: true });
        state.pendingCleanup = undefined;
      } catch {
        const error = cleanupFailure();
        const result = context.signal.aborted ? canceled() : failure(error.code, error.message);
        return identify({ ...result, error }, context);
      }
    }
    if (context.signal.aborted) return identify(canceled(), context);
    let result: CaptureWorkerResult;
    try {
      const generation = context.workerGeneration ? state.store.generationById(context.workerGeneration) : state.store.activeGeneration();
      installed(generation);
      result = await captureJob(plan, context, generation, files, state);
    } catch {
      result = context.signal.aborted ? canceled() : failure("WORKER_FAILED", "The isolated capture worker failed.");
    }
    if (files.scratch) {
      try {
        await rm(files.scratch, { recursive: true, force: true });
      } catch {
        // Retain ownership so future captures remove this directory before allocating another
        state.pendingCleanup = files.scratch;
        result = { ...result, error: cleanupFailure(result.error?.code) };
      }
    }
    return identify(result, context);
  } finally {
    // A stopped job retains capacity while cleanup or its retry is still running
    state.active = false;
  }
}

export function createCaptureWorker(paths: { root: string; cache: string } = workerPaths): CaptureWorker {
  const state: WorkerState = { active: false, pendingCleanup: undefined, store: createWorkerGenerationStore(paths.cache), paths,
    archives: new Map(), buildEvidence: new Map() };
  return {
    get generation() { return current(state)?.id ?? null; },
    get available() { return ready(state); },
    get reason() { return ready(state) ? null : unavailable; },
    capture: (plan, context) => execute(state, plan, context),
    rawPage: (runId, offset, limit) => state.archives.get(runId)?.page(offset, limit) ?? null,
    rawBytesPage: (runId, offset, limit) => state.archives.get(runId)?.pageBytes(offset, limit) ?? null,
    discardRaw: (runId) => { state.archives.get(runId)?.close(); state.archives.delete(runId); },
    disposeRaw: () => { for (const archive of state.archives.values()) archive.close(); state.archives.clear(); },
    buildEvidence: (runId) => {
      const evidence = state.buildEvidence.get(runId);
      if (!evidence) return null;
      const info = evidence.info();
      return { ...info, directory: info.truncated ? null : evidence.location() };
    },
    discardBuildEvidence: (runId) => { state.buildEvidence.get(runId)?.close(); state.buildEvidence.delete(runId); },
    disposeBuildEvidence: () => { for (const evidence of state.buildEvidence.values()) evidence.close(); state.buildEvidence.clear(); },
  };
}
