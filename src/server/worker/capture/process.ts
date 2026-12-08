// Starts and supervises an isolated KVM capture guest
// Checks its capacity handshake and reads validated guest frames
// Stops the owned process group on cancellation or deadline

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { CapturePhase, CaptureWorkerResult } from "../../../core/capture";
import { leaseHandshake, lockConflictStatus, WorkerLease } from "./lease";
import { GuestFrames, GuestReplyError } from "./protocol";
import type { RawArchive } from "../../raw-archive";
import type { BuildEvidenceStore } from "../../build-evidence-store";
import { guestMemoryMiB } from "../../resources/guest";
import { createControlPipe } from "./control-pipe";

const wallMs = 120_000;
const hostSupervisor = fileURLToPath(new URL("../../../../tools/worker/host-supervisor.py", import.meta.url));
type StopReason = "canceled" | "deadline" | "failed";
export type WorkerFailureReason = "spawn" | "lease" | "exit" | "protocol" | "incomplete" | GuestReplyError["reason"];

interface GuestOptions {
  kernel: string;
  initrd: string;
  lock: string;
  runId: string;
  signal: AbortSignal;
  onPhase: (phase: CapturePhase) => void;
  archive?: RawArchive | undefined;
  buildEvidence?: BuildEvidenceStore | undefined;
}

type GuestOutcome =
  | { kind: "finished"; result: CaptureWorkerResult }
  | { kind: "canceled"; result: CaptureWorkerResult | null }
  | { kind: "deadline" }
  | { kind: "busy" }
  | { kind: "failed"; reason: WorkerFailureReason };

// KVM is the only accelerator: QEMU must fail if it cannot use it
function launchGuest(options: GuestOptions) {
  // The lock and backup deadline survive a server crash
  const nonce = randomBytes(16).toString("hex");
  const lease = new WorkerLease(nonce);
  const args = [
    "--nonblock", "--no-fork", "--conflict-exit-code", String(lockConflictStatus), options.lock,
    "/usr/bin/bash", "--noprofile", "--norc", "-c", leaseHandshake, "witness-lease", nonce,
    "/usr/bin/timeout", "--foreground", "--signal=KILL", "125s",
    "/usr/bin/setpriv", "--pdeathsig", "KILL", "--", "/usr/bin/prlimit",
    "--as=6442450944:6442450944", "--cpu=120:120", "--nofile=128:128", "--core=0:0", "--",
    "/usr/bin/qemu-system-x86_64", "-machine", "q35,accel=kvm,usb=off,mem-merge=off,dump-guest-core=off",
    "-cpu", "host", "-nodefaults", "-no-user-config", "-m", String(guestMemoryMiB), "-smp", "2",
    "-kernel", options.kernel, "-initrd", options.initrd,
    "-append", "console=ttyS0 rdinit=/init quiet loglevel=0 panic=-1",
    "-display", "none", "-serial", "stdio", "-monitor", "none", "-no-reboot", "-nic", "none",
    "-sandbox", "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
  ];
  const control = createControlPipe();
  try {
    const child = spawn("/usr/bin/python3", ["-I", "-S", "-u", hostSupervisor, "--", "/usr/bin/flock", ...args], {
      cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: "/", LANG: "C" },
      stdio: [control.reader, "pipe", "pipe", "pipe"],
    });
    return { child, lease, control };
  } catch (error) {
    control.close();
    throw error;
  } finally { control.closeReader(); }
}

class GuestStop {
  reason: StopReason | null = null;
  private requested = false;

  constructor(private readonly control: ReturnType<typeof createControlPipe>) {}

  stop(reason: StopReason): void {
    if (this.reason === null || reason === "canceled") this.reason = reason;
    if (this.requested) return;
    this.requested = true;
    // The process owner resolves the command while the target is still pinned
    this.control.send("C");
  }
}

function guestOutcome(frames: GuestFrames, lease: WorkerLease, reason: StopReason | null, status: number | null,
  failed: WorkerFailureReason): GuestOutcome {
  if (reason === "canceled") {
    try { return { kind: "canceled", result: frames.finish() }; }
    catch { return { kind: "canceled", result: null }; }
  }
  if (reason === "failed") return { kind: "failed", reason: failed };
  if (reason === "deadline") return { kind: "deadline" };
  const disposition = lease.exit(status);
  if (disposition === "busy") return { kind: "busy" };
  if (disposition !== "ready") return { kind: "failed", reason: disposition };
  try { return { kind: "finished", result: frames.finish() }; }
  catch (error) { return { kind: "failed", reason: error instanceof GuestReplyError ? error.reason : "incomplete" }; }
}

function observeLease(child: ChildProcess, lease: WorkerLease, fail: (reason: WorkerFailureReason) => void): Promise<void> {
  const handshake = child.stdio[3];
  if (!handshake) { fail("spawn"); return Promise.resolve(); }
  handshake.on("data", (data: Buffer) => { try { lease.push(data); } catch { fail("lease"); } });
  // Bun may deliver the extra pipe after close, or omit pipe close when spawn fails
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    if (handshake.destroyed) { done(); return; }
    handshake.once("close", done);
    handshake.on("error", () => { fail("lease"); done(); });
    child.once("error", done);
  });
}

async function monitorGuest({ child, lease, control }: ReturnType<typeof launchGuest>, options: GuestOptions): Promise<GuestOutcome> {
  const stop = new GuestStop(control);
  let failed: WorkerFailureReason = "incomplete";
  let discardOutput = false;
  const fail = (reason: WorkerFailureReason) => {
    discardOutput = true;
    if (stop.reason === null) failed = reason;
    stop.stop("failed");
    // Buffered output must drain before the child close event can settle
    child.stdout?.resume();
  };
  const onAbort = () => stop.stop("canceled");
  options.signal.addEventListener("abort", onAbort, { once: true });
  if (options.signal.aborted) onAbort();
  const timer = setTimeout(() => stop.stop("deadline"), wallMs);
  const archive = options.archive;
  const build = options.buildEvidence;
  const frames = new GuestFrames(options.runId, options.onPhase, archive && {
    limit: archive.limit, append: (bytes) => archive.append(bytes), finish: (truncated) => archive.finish(truncated),
  }, build);
  let writing: Promise<void> = Promise.resolve();
  child.on("error", () => fail("spawn"));
  child.stdout?.on("data", (data: Buffer) => {
    if (discardOutput) return;
    if (archive || build) child.stdout?.pause();
    try { frames.push(data); }
    catch { fail("protocol"); return; }
    // Chain flushes in arrival order so chunks never write concurrently or get skipped
    if (archive || build) {
      writing = writing
        .then(async () => { await archive?.flush(); await build?.flush(); })
        .then(() => { child.stdout?.resume(); }, () => { fail("protocol"); });
    }
  });
  const leaseClosed = observeLease(child, lease, fail);
  // Drain diagnostics without retaining unbounded guest or hypervisor output
  child.stderr?.resume();
  // The close event waits for both the wrapper and its output pipes
  const status = await new Promise<number | null>((resolve) => {
    let settled = false;
    const done = (code: number | null) => { if (!settled) { settled = true; resolve(code); } };
    child.once("close", done);
    child.once("error", () => done(null));
  });
  await leaseClosed;
  await writing;
  clearTimeout(timer);
  options.signal.removeEventListener("abort", onAbort);
  return guestOutcome(frames, lease, stop.reason, status, failed);
}

export async function runKvm(options: GuestOptions): Promise<GuestOutcome> {
  if (options.signal.aborted) return { kind: "canceled", result: null };
  let launched: ReturnType<typeof launchGuest>;
  try { launched = launchGuest(options); }
  catch { return { kind: "failed", reason: "spawn" }; }
  try { return await monitorGuest(launched, options); }
  finally { launched.control.close(); }
}
