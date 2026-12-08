// Checks whether the isolated capture worker can run
// Tests local tools, virtualization access and worker identity
// Returns actionable readiness states for the interface

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, statSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { homedir, release } from "node:os";
import { dirname, join } from "node:path";
import { errnoCode } from "../runtime-utils";
import { compatibleBunVersion } from "../../core/versions/bun";
import type { WorkerHealth, WorkerIssue } from "../../core/worker/protocol";
import { createWorkerGenerationStore, WorkerGenerationError, type WorkerGeneration } from "./generation/store";
import { sourceHashesMatch } from "./hashes";

type Capacity = "free" | "busy" | "unavailable";
export interface WorkerHealthProbes {
  kvm: () => boolean;
  missingCaptureTools: () => string[];
  missingRepairTools: (signal: AbortSignal) => Promise<string[]>;
  capacity: (cache: string, signal: AbortSignal) => Promise<Capacity>;
}

const captureTools = ["qemu-system-x86_64", "prlimit", "flock", "timeout", "setpriv", "bash", "python3"];
const repairTools = ["python3", "clang", "clang++", "llvm-config", "opt", "gcc", "ldd", "as", "ar", "ld", "ld.lld", "cargo", "bun", "mount", "realpath"];

function accessible(path: string, mode: number): boolean {
  try { accessSync(path, mode); return true; } catch { return false; }
}

function readableFile(path: string): boolean {
  try { return statSync(path).isFile() && accessible(path, constants.R_OK); } catch { return false; }
}

function kvmAvailable(): boolean {
  if (process.platform !== "linux" || process.arch !== "x64") return false;
  try { return lstatSync("/dev/kvm").isCharacterDevice() && accessible("/dev/kvm", constants.R_OK | constants.W_OK); }
  catch { return false; }
}

function missingTools(names: string[]): string[] {
  return names.filter((name) => !accessible(join("/usr/bin", name), constants.X_OK));
}

function command(path: string, args: string[], signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(path, args, {
      cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: homedir(), LANG: "C" },
      timeout: 5000, maxBuffer: 8192, signal,
    }, (error, stdout) => resolve(error ? null : stdout.trim()));
  });
}

async function clangPrerequisites(tool: "clang" | "clang++", missing: string[], signal: AbortSignal): Promise<void> {
  if (missing.includes(tool)) return;
  const version = await command(join("/usr/bin", tool), ["--version"], signal);
  const firstLine = version?.split(/\r?\n/, 1)[0];
  if (!firstLine || !/^clang\s+version\s+23\.1\.5(?:\s|$)/.test(firstLine)) {
    missing.push(`pinned ${tool === "clang" ? "Clang" : "Clang++"} 23.1.5`);
  }
}

async function llvmPrerequisites(missing: string[], signal: AbortSignal): Promise<void> {
  if (missing.includes("llvm-config")) return;
  if (await command("/usr/bin/llvm-config", ["--version"], signal) !== "23.1.5") missing.push("pinned LLVM 23.1.5");
}

async function optPrerequisites(missing: string[], signal: AbortSignal): Promise<void> {
  if (missing.includes("opt")) return;
  const version = await command("/usr/bin/opt", ["--version"], signal);
  if (!version?.split(/\r?\n/).some((line) => /^\s*LLVM\s+version\s+23\.1\.5(?:\s|$)/.test(line))) {
    missing.push("pinned opt LLVM 23.1.5");
  }
}

async function bunPrerequisites(missing: string[], signal: AbortSignal): Promise<void> {
  if (missing.includes("bun")) return;
  const version = await command("/usr/bin/bun", ["--version"], signal);
  if (version === null || !compatibleBunVersion(version)) missing.push("stable Bun 1.4.4 or later in the 1.4 series");
}

async function repairPrerequisites(signal: AbortSignal): Promise<string[]> {
  const missing = missingTools(repairTools);
  if (!accessible("/usr/lib/initcpio/busybox", constants.X_OK)) missing.push("busybox");
  if (![join("/usr/lib/modules", release(), "vmlinuz"), "/boot/vmlinuz-linux"].some(readableFile)) missing.push("kernel image");
  await Promise.all([clangPrerequisites("clang", missing, signal), clangPrerequisites("clang++", missing, signal),
    llvmPrerequisites(missing, signal), optPrerequisites(missing, signal), bunPrerequisites(missing, signal)]);
  return missing;
}

type CapacityLockOpen =
  | { readonly kind: "missing-cache" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "open"; readonly fd: number };

function openCapacityLock(cache: string): CapacityLockOpen {
  try {
    if (!lstatSync(dirname(cache)).isDirectory()) return { kind: "unavailable" };
    const dir = lstatSync(cache);
    if (!dir.isDirectory()) return { kind: "unavailable" };
    const fd = openSync(join(cache, "capacity.lock"), constants.O_CREAT | constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600);
    if (fstatSync(fd).isFile()) return { kind: "open", fd };
    closeSync(fd);
    return { kind: "unavailable" };
  } catch (error) {
    // A fresh install has no lock yet; setup will create its private cache
    if (errnoCode(error) === "ENOENT" && !accessible(cache, constants.F_OK)) return { kind: "missing-cache" };
    return { kind: "unavailable" };
  }
}

async function capacityProbe(cache: string, signal: AbortSignal): Promise<Capacity> {
  signal.throwIfAborted();
  const opened = openCapacityLock(cache);
  if (opened.kind === "missing-cache") return "free";
  if (opened.kind === "unavailable") return "unavailable";
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn("/usr/bin/flock", ["--nonblock", "--conflict-exit-code", "200", "3"], {
      cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: "/", LANG: "C" }, stdio: ["ignore", "ignore", "ignore", opened.fd],
    });
  } finally {
    closeSync(opened.fd);
  }
  return await new Promise((resolve, reject) => {
    let complete = false;
    const stop = () => child.kill("SIGKILL");
    const timer = setTimeout(stop, 5000);
    const finish = (status: number | null) => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) { reject(signal.reason); return; }
      resolve(status === 0 ? "free" : status === 200 ? "busy" : "unavailable");
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.once("error", () => finish(null));
    child.once("close", finish);
  });
}

const defaultProbes: WorkerHealthProbes = {
  kvm: kvmAvailable,
  missingCaptureTools: () => missingTools(captureTools),
  missingRepairTools: repairPrerequisites,
  capacity: capacityProbe,
};

async function hashArtifact(file: FileHandle, size: number, maximum: number, signal: AbortSignal): Promise<string | null> {
  const hasher = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let total = 0;
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maximum) return null;
    hasher.update(buffer.subarray(0, bytesRead));
  }
  return total === size ? hasher.digest("hex") : null;
}

async function artifactMatches(path: string, expected: string, maximum: number, signal: AbortSignal): Promise<boolean> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maximum) return false;
    return await hashArtifact(file, info.size, maximum, signal) === expected;
  } catch {
    signal.throwIfAborted();
    return false;
  } finally { await file?.close(); }
}

export async function generationIssues(root: string, generation: WorkerGeneration, signal: AbortSignal): Promise<WorkerIssue[]> {
  const [source, kernel, image] = await Promise.all([
    sourceHashesMatch(root, generation.manifest.sources, signal),
    artifactMatches(generation.kernel, generation.manifest.kernelSha256, 64 * 1024 * 1024, signal),
    artifactMatches(generation.image, generation.manifest.imageSha256, 1024 * 1024 * 1024, signal),
  ]);
  const issues: WorkerIssue[] = [];
  if (!source) issues.push({ code: "SOURCE_CHANGED", message: "The guest capture sources changed since this worker was built." });
  if (!image) issues.push({ code: "IMAGE_MISMATCH", message: "The worker image is missing, unsafe, or does not match its manifest." });
  if (!kernel) issues.push({ code: "KERNEL_MISMATCH", message: "The worker kernel is missing, unsafe, or does not match its manifest." });
  return issues;
}

async function inspectGeneration(root: string, cache: string, signal: AbortSignal): Promise<{
  generation: WorkerGeneration | null; state: WorkerHealth["state"]; issues: WorkerIssue[];
}> {
  let generation: WorkerGeneration | null = null;
  const issues: WorkerIssue[] = [];
  let state: WorkerHealth["state"] = "ready";
  try { generation = createWorkerGenerationStore(cache).activeGeneration(); }
  catch (error) {
    if (!(error instanceof WorkerGenerationError)) throw error;
    state = error.code === "WORKER_MISSING" ? "missing" : "incompatible";
    issues.push({ code: error.code, message: error.message });
  }
  if (generation !== null) {
    const defects = await generationIssues(root, generation, signal);
    if (defects.length > 0) { state = "changed"; issues.push(...defects); }
  }
  return { generation, state, issues };
}

function hostState(kvm: boolean, missingCapture: string[], capacity: Capacity): "busy" | "unavailable" | null {
  if (!kvm || missingCapture.length > 0 || capacity === "unavailable") return "unavailable";
  return capacity === "busy" ? "busy" : null;
}

async function inspectHost(cache: string, signal: AbortSignal, probes: WorkerHealthProbes): Promise<{
  state: "busy" | "unavailable" | null; canProvision: boolean; issues: WorkerIssue[];
}> {
  const issues: WorkerIssue[] = [];
  const kvm = probes.kvm();
  const missingCapture = probes.missingCaptureTools();
  if (!kvm) issues.push({ code: "KVM_UNAVAILABLE", message: "Hardware virtualization is not available to the worker." });
  if (missingCapture.length > 0) issues.push({ code: "TOOL_MISSING", message: `Required capture tools are missing: ${missingCapture.join(", ")}`.slice(0, 512) });
  const capacity = await probes.capacity(cache, signal);
  if (capacity === "busy") issues.push({ code: "CAPACITY_BUSY", message: "Another capture or setup is using the worker." });
  if (capacity === "unavailable") issues.push({ code: "CAPACITY_UNAVAILABLE", message: "The worker capacity lock is inaccessible or unsafe." });
  const state = hostState(kvm, missingCapture, capacity);
  return { state, canProvision: state === null, issues };
}

async function repairReadiness(state: WorkerHealth["state"], canProvision: boolean,
  issues: WorkerIssue[], probes: WorkerHealthProbes, signal: AbortSignal): Promise<boolean> {
  if (state === "ready" || !canProvision) return false;
  const missing = await probes.missingRepairTools(signal);
  if (missing.length === 0) return true;
  issues.push({ code: "TOOL_MISSING", message: `Offline setup needs: ${missing.join(", ")}`.slice(0, 512) });
  return false;
}

export async function checkWorkerHealth(options: {
  root: string;
  cache: string;
  signal: AbortSignal;
  probes?: Partial<WorkerHealthProbes>;
}): Promise<WorkerHealth> {
  const { root, cache, signal } = options;
  const probes = { ...defaultProbes, ...options.probes };
  signal.throwIfAborted();
  const [worker, host] = await Promise.all([
    inspectGeneration(root, cache, signal),
    inspectHost(cache, signal, probes),
  ]);
  const state = host.state ?? worker.state;
  const issues = [...worker.issues, ...host.issues];
  const canRepair = await repairReadiness(state, host.canProvision, issues, probes, signal);
  signal.throwIfAborted();
  return { state, generation: worker.generation?.id ?? null, issues, canRepair,
    profiles: worker.generation?.manifest.profiles ?? [],
    languages: worker.generation ? worker.generation.manifest.languages ?? ["c", "rust"] : [] };
}
