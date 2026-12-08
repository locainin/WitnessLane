// Measures memory and storage available to a capture
// Reads Linux memory and visible cgroup limits before allocating buffers
// Calculates bounded archive budgets while preserving free space

import { constants } from "node:fs";
import { open, statfs } from "node:fs/promises";
import { join, posix } from "node:path";

// Reserve space for the system and cap retained recordings
const memoryBufferDivisor = 20n;
export const diskReserveDivisor = 10n;
const aggregateDiskDivisor = 10n;

export interface ResourceSnapshot {
  memoryAvailableBytes: bigint | null;
  memoryReportedBytes: bigint;
  diskAvailableBytes: bigint;
  diskTotalBytes: bigint;
  diskBackedByMemory: boolean;
  cgroupLimited: boolean | null;
}

export interface CaptureBudget {
  bufferBytes: bigint;
  diskBudgetBytes: bigint;
  diskReserveBytes: bigint;
  aggregateLimitBytes: bigint;
}

const uint64Max = (1n << 64n) - 1n;

function measured(value: bigint): boolean {
  return value >= 0n && value <= uint64Max;
}

function nonnegativeDifference(left: bigint, right: bigint): bigint {
  return left > right ? left - right : 0n;
}

export function captureBudget(snapshot: ResourceSnapshot, retainedBytes: bigint): CaptureBudget {
  const { memoryAvailableBytes, memoryReportedBytes, diskAvailableBytes, diskTotalBytes } = snapshot;
  if (!measured(memoryReportedBytes) || (memoryAvailableBytes !== null && !measured(memoryAvailableBytes)) ||
      !measured(diskAvailableBytes) || !measured(diskTotalBytes) || !measured(retainedBytes) ||
      diskTotalBytes === 0n || diskAvailableBytes > diskTotalBytes ||
      typeof snapshot.diskBackedByMemory !== "boolean" ||
      ((memoryAvailableBytes === null) !== (snapshot.cgroupLimited === null)) ||
      (memoryAvailableBytes !== null && memoryAvailableBytes > memoryReportedBytes)) {
    throw new Error("Invalid resource measurement");
  }
  const diskReserveBytes = diskTotalBytes / diskReserveDivisor;
  const aggregateLimitBytes = diskTotalBytes / aggregateDiskDivisor;
  const freeBudget = nonnegativeDifference(diskAvailableBytes, diskReserveBytes);
  const remainingQuota = nonnegativeDifference(aggregateLimitBytes, retainedBytes);
  const bufferBytes = memoryAvailableBytes === null ? 0n : memoryAvailableBytes / memoryBufferDivisor;
  let diskBudgetBytes = freeBudget < remainingQuota ? freeBudget : remainingQuota;
  if (snapshot.diskBackedByMemory && bufferBytes < diskBudgetBytes) diskBudgetBytes = bufferBytes;
  return { bufferBytes, diskBudgetBytes, diskReserveBytes, aggregateLimitBytes };
}

async function readBounded(path: string, maximum: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Invalid system resource data");
    const bytes = Buffer.alloc(maximum + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, null);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    if (used > maximum) throw new Error("System resource data exceeds its limit");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
  } finally { await file.close(); }
}

function decimal(value: string): bigint {
  if (!/^(0|[1-9][0-9]{0,19})$/.test(value)) throw new Error("Invalid system resource data");
  const parsed = BigInt(value);
  if (!measured(parsed)) throw new Error("Invalid system resource data");
  return parsed;
}

function reportedMemory(meminfo: string): bigint {
  const matches = [...meminfo.matchAll(/^MemAvailable:\s+([0-9]+) kB\s*$/gm)];
  if (matches.length !== 1 || !matches[0]?.[1]) throw new Error("Available memory is unavailable");
  const kib = decimal(matches[0][1]);
  if (kib > uint64Max / 1024n) throw new Error("Invalid system resource data");
  return kib * 1024n;
}

function absolutePath(value: string, mountinfo = false): string | null {
  // Mountinfo escapes paths, while the cgroup membership path is already literal
  const path = mountinfo ? value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8))) : value;
  if (!path.startsWith("/") || path.includes("\0") || path.split("/").some((part) => part === "." || part === "..")) return null;
  return posix.normalize(path);
}

interface CgroupMount { root: string; path: string }

function cgroupMount(mountinfo: string, membership: string): CgroupMount | null {
  const candidates: CgroupMount[] = [];
  for (const line of mountinfo.split("\n")) {
    const split = line.split(" - ");
    if (split.length !== 2 || !split[0] || !split[1] || split[1].split(" ")[0] !== "cgroup2") continue;
    const fields = split[0].split(" ");
    if (!fields[3] || !fields[4]) continue;
    const root = absolutePath(fields[3], true);
    const path = absolutePath(fields[4], true);
    if (!root || !path) continue;
    if (membership === root || membership.startsWith(root === "/" ? "/" : `${root}/`)) candidates.push({ root, path });
  }
  // Prefer the mount that exposes the most ancestor cgroups
  return candidates.sort((a, b) => a.root.length - b.root.length)[0] ?? null;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function cgroupMemory(procRoot: string, reported: bigint): Promise<{ available: bigint | null; limited: boolean | null }> {
  const groups = await readBounded(join(procRoot, "self/cgroup"), 65_536);
  const memberships = groups.split("\n").filter((line) => line.startsWith("0::"));
  if (memberships.length > 1) throw new Error("Invalid cgroup membership");
  const membership = memberships[0]?.slice(3);
  if (membership === undefined) return { available: null, limited: null };
  const group = absolutePath(membership);
  if (!group) throw new Error("Invalid cgroup membership");
  const mountinfo = await readBounded(join(procRoot, "self/mountinfo"), 1_048_576);
  const mount = cgroupMount(mountinfo, group);
  if (!mount) return { available: null, limited: null };
  // Limits on ancestors outside a subtree mount cannot be measured here
  if (mount.root !== "/") return { available: null, limited: null };
  const relative = posix.relative(mount.root, group);
  let directory = join(mount.path, relative);
  let available = reported;
  let limited = false;
  for (;;) {
    const [maximum, high] = await Promise.allSettled([
      readBounded(join(directory, "memory.max"), 64),
      readBounded(join(directory, "memory.high"), 64),
    ]);
    const bothMissing = maximum.status === "rejected" && high.status === "rejected" &&
      isMissing(maximum.reason) && isMissing(high.reason);
    // The global cgroup root omits both limits, and non-root slices omit them when memory is not delegated
    let memoryAbsent = directory === mount.path && bothMissing;
    if (!memoryAbsent && bothMissing) {
      const controllers = await readBounded(join(directory, "cgroup.controllers"), 4096).catch(() => null);
      memoryAbsent = controllers !== null && !controllers.trim().split(/\s+/).includes("memory");
    }
    if (!memoryAbsent) {
      if (maximum.status === "rejected") throw maximum.reason;
      if (high.status === "rejected") throw high.reason;
      const values = [maximum.value.trim(), high.value.trim()].filter((value) => value !== "max").map(decimal);
      if (values.length) {
        const current = decimal((await readBounded(join(directory, "memory.current"), 64)).trim());
        for (const value of values) {
          const remaining = nonnegativeDifference(value, current);
          if (remaining < available) available = remaining;
        }
        limited = true;
      }
    }
    if (directory === mount.path) break;
    directory = posix.dirname(directory);
  }
  return { available, limited };
}

export async function inspectResources(directory: string, options: { procRoot?: string } = {}): Promise<ResourceSnapshot> {
  try {
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    let filesystem;
    try {
      // Query the opened directory so a path replacement cannot change the volume
      filesystem = await statfs(`/proc/self/fd/${handle.fd}`, { bigint: true });
    } finally { await handle.close(); }
    const blockSize = filesystem.frsize > 0n ? filesystem.frsize : filesystem.bsize;
    if (blockSize <= 0n || filesystem.blocks <= 0n || filesystem.bavail < 0n ||
        filesystem.bavail > filesystem.blocks) throw new Error("Invalid filesystem data");
    const diskAvailableBytes = blockSize * filesystem.bavail;
    const diskTotalBytes = blockSize * filesystem.blocks;
    const filesystemType = BigInt.asUintN(32, filesystem.type);
    const diskBackedByMemory = filesystemType === 0x01021994n || filesystemType === 0x858458f6n ||
      filesystemType === 0x958458f6n;
    if (!measured(diskAvailableBytes) || !measured(diskTotalBytes)) throw new Error("Invalid filesystem data");
    const procRoot = options.procRoot ?? "/proc";
    const memoryReportedBytes = reportedMemory(await readBounded(join(procRoot, "meminfo"), 65_536));
    const cgroup = await cgroupMemory(procRoot, memoryReportedBytes);
    return { memoryAvailableBytes: cgroup.available, memoryReportedBytes, diskAvailableBytes,
      diskTotalBytes, diskBackedByMemory, cgroupLimited: cgroup.limited };
  } catch {
    throw new Error("System resource limits could not be inspected");
  }
}
