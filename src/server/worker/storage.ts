// Checks storage needed for worker generations
// Bounds the number of retained generations before repair
// Requires free space before staging another image

import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { open, opendir, statfs } from "node:fs/promises";
import { dirname, join, parse, resolve, sep } from "node:path";
import { errnoCode } from "../runtime-utils";
import { WorkerRepairFault } from "./repair/service";

const maximumGenerations = 4;
const lockConflict = 200;
const requiredBytes = 5n * 1024n * 1024n * 1024n;
type SpaceProbe = (path: string) => Promise<{ bsize: bigint; frsize?: bigint; bavail: bigint }>;
const volumeSpace: SpaceProbe = async (path) => statfs(path, { bigint: true });

function missing(error: unknown): boolean {
  return errnoCode(error) === "ENOENT";
}

function checkedDirectory(path: string): boolean {
  try {
    if (!lstatSync(path).isDirectory()) throw new Error("Invalid directory");
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw new WorkerRepairFault("REPAIR_FAILED", "Worker storage is inaccessible or unsafe.");
  }
}

function nearestDirectory(path: string): string {
  const absolute = resolve(path);
  let directory = parse(absolute).root;
  for (const name of absolute.slice(directory.length).split(sep).filter(Boolean)) {
    const next = join(directory, name);
    if (!checkedDirectory(next)) break;
    directory = next;
  }
  return directory;
}

async function assertFreeSpace(directory: string, probe: SpaceProbe): Promise<void> {
  let handle;
  try {
    handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const { bsize, frsize, bavail } = await probe(`/proc/self/fd/${handle.fd}`);
    const blockSize = frsize !== undefined && frsize > 0n ? frsize : bsize;
    if (blockSize <= 0n || bavail < 0n) throw new Error("Invalid filesystem space");
    if (blockSize * bavail < requiredBytes) {
      throw new WorkerRepairFault("STORAGE_LIMIT", "Worker setup needs at least 5 GiB free on the worker storage volume.");
    }
  } catch (error) {
    if (error instanceof WorkerRepairFault) throw error;
    throw new WorkerRepairFault("REPAIR_FAILED", "Worker storage free space could not be checked safely.");
  } finally { await handle?.close(); }
}

async function assertGenerationSlots(cache: string, targetId?: string): Promise<void> {
  let handle;
  try { handle = await open(join(cache, "generations"), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
  catch (error) {
    if (missing(error)) return;
    throw new WorkerRepairFault("REPAIR_FAILED", "Worker generation storage is inaccessible or unsafe.");
  }
  try {
    // Read through the checked descriptor so a replaced path is not followed
    const directory = await opendir(`/proc/self/fd/${handle.fd}`);
    let count = 0;
    for await (const entry of directory) {
      if (targetId !== undefined && entry.name === targetId) return;
      count++;
    }
    if (count >= maximumGenerations) {
      throw new WorkerRepairFault("STORAGE_LIMIT", "Worker storage already contains four generations. Remove an unused generation before setup.");
    }
  } catch (error) {
    if (error instanceof WorkerRepairFault) throw error;
    throw new WorkerRepairFault("REPAIR_FAILED", "Worker generation storage could not be read.");
  } finally { await handle.close(); }
}

export async function assertWorkerStorage(cache: string, probe: SpaceProbe = volumeSpace): Promise<void> {
  const directory = nearestDirectory(cache);
  await assertFreeSpace(directory, probe);
  if (directory === resolve(cache)) await assertGenerationSlots(cache);
}

function capacityHandle(cache: string): number {
  let fd: number | undefined;
  try {
    if (!checkedDirectory(dirname(cache)) || !checkedDirectory(cache)) throw new Error("Missing cache");
    fd = openSync(join(cache, "capacity.lock"), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) throw new Error("Invalid lock");
    return fd;
  } catch {
    if (fd !== undefined) closeSync(fd);
    throw new WorkerRepairFault("CAPACITY_UNAVAILABLE", "The worker capacity lock is inaccessible or unsafe.");
  }
}

async function acquire(fd: number): Promise<void> {
  const child = spawn("/usr/bin/flock", ["--nonblock", "--conflict-exit-code", String(lockConflict), "3"], {
    cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: "/", LANG: "C" }, stdio: ["ignore", "ignore", "ignore", fd],
  });
  const status = await new Promise<number | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    };
    child.once("error", () => finish(null));
    child.once("close", finish);
  });
  if (status === lockConflict) throw new WorkerRepairFault("CAPACITY_BUSY", "Another capture or setup is using the worker.");
  if (status !== 0) throw new WorkerRepairFault("CAPACITY_UNAVAILABLE", "The worker capacity lock could not be acquired.");
}

export async function withWorkerCapacityLock<T>(cache: string, callback: () => Promise<T>): Promise<T> {
  const fd = capacityHandle(cache);
  try {
    // The parent keeps its descriptor open after flock exits and holds the lease
    await acquire(fd);
    if (nearestDirectory(cache) !== resolve(cache)) throw new WorkerRepairFault("CAPACITY_UNAVAILABLE", "The worker capacity lock is inaccessible or unsafe.");
    return await callback();
  } finally { closeSync(fd); }
}

export async function withWorkerStorageLock<T>(cache: string, callback: () => Promise<T>, targetId?: string): Promise<T> {
  return withWorkerCapacityLock(cache, async () => {
    await assertGenerationSlots(cache, targetId);
    return callback();
  });
}
