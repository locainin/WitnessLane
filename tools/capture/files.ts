// Bounded file staging, symlink-safe reads, and SHA-256 digests for capture inputs

import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";

// O_PATH obtains an inode without opening a device or blocking on a FIFO
const linuxPathOnly = 0x200000;

export async function replaceCaptureFile(path: string, content: string): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid capture file");
    await file.truncate(0);
    await file.writeFile(content);
  } finally { await file.close(); }
}

export async function pinDirectory(path: string): Promise<{ path: string; close: () => Promise<void> }> {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  return { path: `/proc/self/fd/${directory.fd}`, close: () => directory.close() };
}

async function readContents(file: FileHandle, limit: number, size: number): Promise<string> {
  let bytes = Buffer.alloc(Math.min(limit + 1, Math.max(4096, size + 1)));
  let used = 0;
  while (used <= limit) {
    if (used === bytes.length) {
      const larger = Buffer.alloc(Math.min(limit + 1, bytes.length * 2));
      bytes.copy(larger);
      bytes = larger;
    }
    const result = await file.read(bytes, used, bytes.length - used, used);
    if (result.bytesRead === 0) break;
    used += result.bytesRead;
  }
  if (used > limit) throw new Error("Capture file exceeds its limit");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
}

export async function readBoundedFile(path: string, limit: number): Promise<string> {
  const reference = await open(path, linuxPathOnly | constants.O_NOFOLLOW);
  try {
    const before = await reference.stat();
    if (!before.isFile() || before.size > limit) throw new Error("Invalid capture file");
    // Reopen the pinned inode rather than resolving the target-controlled name again
    const file = await open(`/proc/self/fd/${reference.fd}`, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const after = await file.stat();
      if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino) throw new Error("Capture file changed");
      return await readContents(file, limit, after.size);
    } finally { await file.close(); }
  } finally { await reference.close(); }
}

function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function digestFile(path: string, limit: number, noFollow: boolean, resolved?: string): Promise<{ hash: string; size: number }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0));
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error("Capture input exceeds its file limit");
    const digest = new Bun.CryptoHasher("sha256");
    const chunk = Buffer.alloc(64 * 1024);
    let size = 0;
    while (true) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > limit) throw new Error("Capture input exceeds its file limit");
      digest.update(chunk.subarray(0, bytesRead));
    }
    const after = await file.stat({ bigint: true });
    const current = await (noFollow ? lstat(path, { bigint: true }) : stat(path, { bigint: true }));
    if (!sameFile(before, after) || !sameFile(before, current) || BigInt(size) !== before.size) {
      throw new Error("Capture input changed while reading");
    }
    // Check both the opened file and the resolved path used for classification
    if (resolved !== undefined && (!sameFile(before, await stat(resolved, { bigint: true })) || await realpath(path) !== resolved)) {
      throw new Error("Capture input changed while reading");
    }
    return { hash: digest.digest("hex"), size };
  } finally { await file.close(); }
}

export async function digestCaptureFile(path: string, limit: number, noFollow = false): Promise<{ hash: string; size: number }> {
  return digestFile(path, limit, noFollow);
}

export async function digestResolvedCaptureFile(path: string, limit: number): Promise<{ hash: string; size: number; resolved: string }> {
  const resolved = await realpath(path);
  return { ...await digestFile(path, limit, false, resolved), resolved };
}

// Retain the exact bytes checked from one stable, non-symlink file
export async function readCaptureBytes(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error("Capture input exceeds its file limit");
    const bytes = Buffer.alloc(Number(before.size));
    let used = 0;
    while (used < bytes.length) {
      const read = await file.read(bytes, used, Math.min(64 * 1024, bytes.length - used), null);
      if (!read.bytesRead) throw new Error("Capture input changed while reading");
      used += read.bytesRead;
    }
    const extra = await file.read(Buffer.alloc(1), 0, 1, null);
    const after = await file.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (extra.bytesRead || !sameFile(before, after) || !sameFile(before, current)) {
      throw new Error("Capture input changed while reading");
    }
    return bytes;
  } finally { await file.close(); }
}
