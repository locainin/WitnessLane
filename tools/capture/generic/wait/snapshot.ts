// Reads Linux task state for a bounded process snapshot
// Groups tasks and collects supported wait observations
// Uses deadlines while freezing and inspecting the target

import { open, readFile, readdir } from "node:fs/promises";
import type { FrozenWaitSnapshot, TaskReading } from "../../../../src/core/wait/native/snapshot";

interface TaskStat { state: string; parent: number; group: number; session: number }

const maxTasks = 4096;
const freezeDeadlineMs = 1500;

function statFields(text: string): TaskStat {
  const end = text.lastIndexOf(")");
  const fields = text.slice(end + 1).trim().split(/\s+/);
  const [state, parent, group, session] = fields;
  if (end < 0 || !state || !parent || !group || !session) throw new Error("Invalid proc stat");
  return { state, parent: Number(parent), group: Number(group), session: Number(session) };
}

async function stat(pid: number, tid?: number): Promise<TaskStat> {
  const path = tid === undefined ? `/proc/${pid}/stat` : `/proc/${pid}/task/${tid}/stat`;
  return statFields(await readFile(path, "utf8"));
}

function numericNames(names: string[]): number[] {
  return names.filter((name) => /^[1-9]\d*$/.test(name)).map(Number);
}

async function groupProcesses(group: number): Promise<number[]> {
  const pids = numericNames(await readdir("/proc"));
  if (pids.length > maxTasks) throw new Error("Process inventory too large");
  const membership = await Promise.all(pids.map(async (pid) => {
    try { return (await stat(pid)).group === group ? pid : null; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }));
  return membership.filter((pid): pid is number => pid !== null);
}

async function taskReading(pid: number, tid: number, group: number): Promise<TaskReading> {
  const prefix = `/proc/${pid}/task/${tid}`;
  const [task, wchan, syscall] = await Promise.all([
    stat(pid, tid), readFile(`${prefix}/wchan`, "utf8"), readFile(`${prefix}/syscall`, "utf8"),
  ]);
  if (task.group !== group) throw new Error("Process group changed");
  return { pid, tid, state: task.state, wchan: wchan.trim(), syscall: syscall.trim() };
}

async function groupReadings(group: number): Promise<TaskReading[]> {
  const pids = await groupProcesses(group);
  if (!pids.includes(group)) throw new Error("Process group leader exited");
  const tasks = await Promise.all(pids.map(async (pid) => {
    const tids = numericNames(await readdir(`/proc/${pid}/task`));
    return Promise.all(tids.map((tid) => taskReading(pid, tid, group)));
  }));
  const readings = tasks.flat();
  if (!readings.length || readings.length > maxTasks) throw new Error("Invalid thread inventory");
  return readings.sort((a, b) => a.pid - b.pid || a.tid - b.tid);
}

function isStoppedState(state: string): boolean {
  return state === "T" || state === "t";
}

function stoppedTasks(tasks: TaskReading[]): boolean {
  // Allow a zombie leader alongside stopped workers after pthread_exit
  return tasks.some((task) => isStoppedState(task.state)) &&
    tasks.every((task) => task.state === "Z" || isStoppedState(task.state));
}

function sameStoppedIdentity(first: TaskReading[], second: TaskReading[]): boolean {
  return first.length === second.length && stoppedTasks(first) &&
    first.every((task, index) => {
      const next = second[index];
      return next !== undefined && task.pid === next.pid && task.tid === next.tid &&
        task.state === next.state;
    });
}

function sameStoppedTasks(first: TaskReading[], second: TaskReading[]): boolean {
  return sameStoppedIdentity(first, second) && first.every((task, index) =>
    task.wchan === second[index]!.wchan && task.syscall === second[index]!.syscall);
}

export interface WaitControl {
  readonly parentPid: number;
  signal(signal: "SIGSTOP" | "SIGCONT"): Promise<boolean>;
  retain(): () => void;
}

async function signalGroup(pid: number, signal: "SIGSTOP" | "SIGCONT", control?: WaitControl): Promise<boolean> {
  if (control) return control.signal(signal);
  try { process.kill(-pid, signal); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

export async function resumeWaitSnapshot(snapshot: FrozenWaitSnapshot, control?: WaitControl): Promise<void> {
  await signalGroup(snapshot.pid, "SIGCONT", control);
}

async function directSessionLeader(pid: number, parentPid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  const leader = await stat(pid);
  return leader.parent === parentPid && leader.group === pid && leader.session === pid;
}

async function stoppedReadings(pid: number, signal: AbortSignal): Promise<TaskReading[] | null> {
  const deadline = Date.now() + freezeDeadlineMs;
  let baseline: TaskReading[] | null = null;
  let previous: TaskReading[] | null = null;
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const current = await groupReadings(pid);
      if (signal.aborted || Date.now() >= deadline) return null;
      if (baseline && !sameStoppedIdentity(baseline, current)) return null;
      if (stoppedTasks(current)) {
        if (previous && sameStoppedTasks(previous, current)) return current;
        // Proc readings can settle after the kernel reports every task stopped
        baseline ??= current;
        previous = current;
      }
    } catch {
      // A later pair must both be read after a transient proc error
      previous = null;
    }
    await Bun.sleep(5);
  }
  return null;
}

async function readingsBeforeFreeze(pid: number): Promise<TaskReading[]> {
  try { return await groupReadings(pid); } catch { return []; }
}

function canStopGroup(readings: TaskReading[], signal: AbortSignal): boolean {
  return !signal.aborted && readings.length > 0 && readings.every((task) => task.state !== "T" && task.state !== "t");
}

export async function freezeWaitSnapshot(pid: number, signal: AbortSignal, resumeOnAbort = true,
  control?: WaitControl): Promise<FrozenWaitSnapshot | null> {
  if (signal.aborted) return null;
  let sent = false;
  let frozen = false;
  try {
    if (!await directSessionLeader(pid, control?.parentPid ?? process.pid)) return null;
    const before = await readingsBeforeFreeze(pid);
    // Resuming a group that was already stopped would change its state
    if (!canStopGroup(before, signal)) return null;
    sent = await signalGroup(pid, "SIGSTOP", control);
    if (!sent) return null;
    const tasks = await stoppedReadings(pid, signal);
    if (!tasks || signal.aborted) return null;
    frozen = true;
    return { pid, architecture: process.arch, before, tasks };
  } catch {
    return null;
  } finally {
    if (sent && !frozen && (resumeOnAbort || !signal.aborted)) await signalGroup(pid, "SIGCONT", control);
  }
}

export async function readFrozenFutexWord(snapshot: FrozenWaitSnapshot, pid: number, address: string,
  signal?: AbortSignal): Promise<number | null> {
  if (signal?.aborted) return null;
  const liveTask = snapshot.tasks.find((task) => task.pid === pid && isStoppedState(task.state));
  if (!liveTask || !/^\d{1,20}$/.test(address)) return null;
  const position = BigInt(address);
  if (position === 0n || position > 0x7fff_ffff_ffff_ffffn) return null;
  try {
    if (!sameStoppedTasks(snapshot.tasks, await groupReadings(snapshot.pid)) || signal?.aborted) return null;
    // Open memory through a live stopped task so a zombie leader does not return ESRCH
    const file = await open(`/proc/${pid}/task/${liveTask.tid}/mem`, "r");
    const bytes = Buffer.alloc(4);
    let read: number;
    try { ({ bytesRead: read } = await file.read(bytes, 0, 4, position)); } finally { await file.close(); }
    if (read !== 4 || signal?.aborted || !sameStoppedTasks(snapshot.tasks, await groupReadings(snapshot.pid)) || signal?.aborted) return null;
    return bytes.readUInt32LE();
  } catch {
    return null;
  }
}
