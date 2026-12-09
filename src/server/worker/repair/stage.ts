// Runs the approved worker provisioning process
// Checks its recipe and bounds output, storage and runtime
// Stops and reaps the owned process when repair ends

import { spawn, type ChildProcess } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { errnoCode, isUuidV4 } from "../../runtime-utils";
import { WorkerRepairFault } from "./service";
import type { ObservationProfile } from "../../../core/capture/options";

const outputLimit = 64 * 1024;
const stagingLimit = 4 * 1024 ** 3;
const stagingIntervalMs = 1000;
const deadlineMs = 10 * 60 * 1000;
const killDelayMs = 2000;

// Apply resource limits, anchor the process group, and run tools/worker/provision.py
const bootstrap = `import os, resource, signal, sys
path, job, profile = sys.argv[1:]
for limit, maximum in ((resource.RLIMIT_CPU, 600), (resource.RLIMIT_AS, 6 * 1024**3),
                       (resource.RLIMIT_FSIZE, 1024**3), (resource.RLIMIT_NOFILE, 256),
                       (resource.RLIMIT_NPROC, 8192), (resource.RLIMIT_CORE, 0)):
    soft, hard = resource.getrlimit(limit)
    hard = maximum if hard == resource.RLIM_INFINITY else min(hard, maximum)
    soft = hard if soft == resource.RLIM_INFINITY else min(soft, hard)
    resource.setrlimit(limit, (soft, hard))
ready_read, ready_write = os.pipe()
anchor = os.fork()
if anchor == 0:
    os.close(ready_read)
    for fd in (0, 1, 2):
        os.close(fd)
    os.write(3, b'WITNESS_ANCHOR\\n')
    if os.read(3, 1) != b'1':
        os._exit(1)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    os.write(ready_write, b'1')
    os.close(ready_write)
    os.read(3, 1)
    os._exit(0)
os.close(ready_write)
if os.read(ready_read, 1) != b'1':
    raise SystemExit(1)
os.close(ready_read)
os.close(3)
os.execv('/usr/bin/python3', ['/usr/bin/python3', '-I', path, '--stage', '--job-id', job, '--profile', profile])
`;

type StopReason = "canceled" | "deadline" | "output" | "space" | "spawn" | "protocol";

class StageStop {
  reason: StopReason | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private anchored = false;
  private exited = false;

  constructor(
    private readonly child: ChildProcess,
    private readonly closeControl: () => void,
  ) {}

  get hasAnchor(): boolean { return this.anchored; }

  private signalGroup(signal: NodeJS.Signals): void {
    if (!this.child.pid) return;
    try { process.kill(-this.child.pid, signal); }
    catch (error) { if (errnoCode(error) !== "ESRCH") throw error; }
  }

  stop(reason: StopReason): void {
    if (this.reason !== null || this.exited) return;
    this.reason = reason;
    if (!this.anchored) this.closeControl();
    // Child is spawned detached so its PID is its own PGID while unreaped
    this.signalGroup("SIGTERM");
    this.timer = setTimeout(() => {
      if (this.exited) return;
      this.signalGroup("SIGKILL");
    }, killDelayMs);
  }

  anchor(): void {
    this.anchored = true;
    if (this.exited) this.signalGroup("SIGKILL");
    else if (this.reason) this.signalGroup("SIGTERM");
  }

  exit(): void {
    this.exited = true;
    this.closeControl();
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.anchored) this.signalGroup("SIGKILL");
  }

  async finish(): Promise<void> {
    this.exited = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.anchored || !this.child.pid) return;
    // An anchor keeps the group ID reserved while the leader exits
    const noticeAt = Date.now() + 5000;
    let warned = false;
    for (;;) {
      try { process.kill(-this.child.pid, 0); }
      catch (error) {
        if (errnoCode(error) === "ESRCH") return;
        throw error;
      }
      if (!warned && Date.now() >= noticeAt) {
        console.warn("Worker setup process group is still stopping; waiting for it to exit.");
        warned = true;
      }
      await new Promise((resolve) => setTimeout(resolve, warned ? 1000 : 10));
    }
  }
}

function fault(message: string): WorkerRepairFault {
  return new WorkerRepairFault("REPAIR_FAILED", message);
}

async function stagingBytes(directory: string): Promise<number> {
  const pending = [directory];
  let bytes = 0;
  let entries = 0;
  while (pending.length) {
    const path = pending.pop()!;
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) continue;
      if (++entries > 50_000) throw new Error("Too many staging files");
      if (info.isDirectory()) {
        for (const name of await readdir(path)) pending.push(join(path, name));
      } else if (info.isFile()) {
        bytes += Math.max(info.size, info.blocks * 512);
        if (bytes > stagingLimit) return bytes;
      }
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error;
    }
  }
  return bytes;
}

function stageResult(output: Buffer, status: number | null, reason: StopReason | null, jobId: string, anchored: boolean): string {
  if (reason === "space") throw new WorkerRepairFault("STORAGE_LIMIT", "The worker setup exceeded its staging space limit.");
  if (reason) throw fault(reason === "canceled" ? "Worker setup was canceled." : "The worker setup process did not complete.");
  const markers = output.toString("utf8").split("\n").filter((line) => line.startsWith("WITNESS_"));
  if (status !== 0 && markers.length === 1 && markers[0] === "WITNESS_STAGE_ERROR CAPACITY_BUSY") {
    throw new WorkerRepairFault("CAPACITY_BUSY", "The worker is busy running another capture or setup.");
  }
  if (markers.length === 1 && markers[0] === "WITNESS_STAGE_ERROR DISK_LOW") {
    throw new WorkerRepairFault("STORAGE_LIMIT", "At least 5 GiB of free space is required to prepare the worker.");
  }
  const candidate = /^WITNESS_CANDIDATE ([a-f0-9]{64})$/.exec(markers[1] ?? "");
  if (!anchored || status !== 0 || markers.length !== 2 || markers[0] !== `WITNESS_STAGE ${jobId}` || !candidate) {
    throw fault("The worker setup process failed or returned an invalid result.");
  }
  return candidate[1]!;
}

async function waitForStage(child: ChildProcess, signal: AbortSignal, cache: string, jobId: string): Promise<string> {
  const control = child.stdio[3];
  const closeControl = () => {
    if (control && "destroy" in control && typeof control.destroy === "function") control.destroy();
  };
  const stop = new StageStop(child, closeControl);
  const chunks: Buffer[] = [];
  let stdoutSize = 0;
  let stderrSize = 0;
  const onAbort = () => stop.stop("canceled");
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  const deadline = setTimeout(() => stop.stop("deadline"), deadlineMs);
  const staging = join(cache, "staging", jobId);
  let checkingSpace = false;
  let stageDone = false;
  const space = setInterval(() => {
    if (checkingSpace || stageDone) return;
    checkingSpace = true;
    void stagingBytes(staging)
      .then((bytes) => { if (!stageDone && bytes > stagingLimit) stop.stop("space"); })
      .catch(() => { if (!stageDone) stop.stop("space"); })
      .finally(() => { checkingSpace = false; });
  }, stagingIntervalMs);
  child.on("error", () => stop.stop("spawn"));
  child.once("exit", () => stop.exit());
  const expectedHandshake = "WITNESS_ANCHOR\n";
  let handshake = "";
  control?.on("data", (chunk: Buffer) => {
    if (stop.hasAnchor || stop.reason) return;
    if (handshake.length + chunk.length > expectedHandshake.length) {
      stop.stop("protocol");
      return;
    }
    handshake += chunk.toString("utf8");
    if (handshake === expectedHandshake) {
      stop.anchor();
      if (control && "write" in control) control.write("1");
    }
    else if (!expectedHandshake.startsWith(handshake)) stop.stop("protocol");
  });
  control?.on("error", () => stop.stop("protocol"));
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutSize += chunk.length;
    if (stdoutSize > outputLimit) stop.stop("output");
    else chunks.push(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrSize += chunk.length;
    if (stderrSize > outputLimit) stop.stop("output");
  });
  const status = await new Promise<number | null>((resolve) => {
    let settled = false;
    const done = (code: number | null) => { if (!settled) { settled = true; resolve(code); } };
    child.once("close", done);
    child.once("error", () => done(null));
  });
  stageDone = true;
  clearTimeout(deadline);
  clearInterval(space);
  signal.removeEventListener("abort", onAbort);
  await stop.finish();
  return stageResult(Buffer.concat(chunks), status, stop.reason, jobId, stop.hasAnchor);
}

export async function stageWorker(root: string, jobId: string, signal: AbortSignal,
  profile: ObservationProfile = "observe", cache = join(root, ".local-runs/worker")): Promise<string> {
  if (!isUuidV4(jobId)) {
    throw fault("Worker setup identity is invalid.");
  }
  if (profile !== "observe" && profile !== "observe-tsan") throw fault("Worker setup profile is invalid.");
  if (signal.aborted) throw fault("Worker setup was canceled.");
  try {
    // Keep checkout modules and site startup hooks out of the recipe verifier
    const child = spawn("/usr/bin/timeout", ["--signal=TERM", "--kill-after=2s", "605s", "/usr/bin/python3", "-I", "-S", "-c", bootstrap,
      join(root, "tools/worker/provision.py"), jobId, profile], {
      cwd: root, env: { PATH: "/usr/bin:/bin", HOME: homedir(), LANG: "C" }, detached: true,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    return await waitForStage(child, signal, cache, jobId);
  } catch (error) {
    if (error instanceof WorkerRepairFault) throw error;
    throw fault("The worker setup process could not start or stop safely.");
  }
}
