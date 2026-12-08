// Checks the source files used by a worker generation
// Hashes files through bounded reads and validates their paths
// Stops verification when the capture is canceled

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { observerHeaders } from "./generation/store";

const maxSourceBytes = 64 * 1024 * 1024;

async function inspectedHandleHash(file: FileHandle, signal: AbortSignal, maximum: number,
  markers: readonly string[] = []): Promise<{ hash: string; found: boolean }> {
  const hasher = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let total = 0;
  let found = false;
  let tail = "";
  const tailKeep = markers.length ? Math.max(...markers.map((marker) => marker.length)) - 1 : 0;
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maximum) throw new Error("File exceeds the allowed size");
    const chunk = buffer.subarray(0, bytesRead);
    hasher.update(chunk);
    if (markers.length && !found) {
      const text = tail + chunk.toString("latin1");
      found = markers.some((marker) => text.includes(marker));
      tail = tailKeep > 0 ? text.slice(-tailKeep) : "";
    }
  }
  return { hash: hasher.digest("hex"), found };
}

const defaultMaxHashBytes = 512 * 1024 * 1024;

export async function fileHash(path: string, signal: AbortSignal, maximum = defaultMaxHashBytes): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Expected a regular file");
    return (await inspectedHandleHash(file, signal, maximum)).hash;
  } finally { await file.close(); }
}

function sourcePath(root: string, name: string): string | null {
  const path = resolve(root, name);
  const rel = relative(root, path);
  return isAbsolute(name) || rel === "" || rel === ".." || rel.startsWith(`..${sep}`) ? null : path;
}

async function sourceMatches(root: string, name: string, expected: string, signal: AbortSignal,
  missingHeaders: readonly string[]): Promise<boolean> {
  const path = sourcePath(root, name);
  if (path === null) return false;
  let file: FileHandle | undefined;
  try {
    const resolved = await realpath(path);
    const rootPrefix = root === sep ? sep : `${root}${sep}`;
    if (!resolved.startsWith(rootPrefix)) return false;
    file = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    signal.throwIfAborted();
    if (!info.isFile() || info.size > maxSourceBytes) return false;
    const prefix = "tools/capture/llvm-observer/";
    const result = await inspectedHandleHash(file, signal, maxSourceBytes,
      missingHeaders.map((header) => header.startsWith(prefix) ? header.slice(prefix.length) : header));
    return result.hash === expected && !result.found;
  } catch {
    signal.throwIfAborted();
    return false;
  } finally { await file?.close(); }
}

export async function sourceHashesMatch(rootPath: string, sources: Record<string, string>, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  let root: string;
  try { root = await realpath(resolve(rootPath)); }
  catch { return false; }
  for (const [name, expected] of Object.entries(sources)) {
    // A pass using the companion must bind its identity in the manifest
    const missingHeaders = name === "tools/capture/llvm-observer/pass.cpp"
      ? observerHeaders.filter((header) => !Object.hasOwn(sources, header)) : [];
    if (!await sourceMatches(root, name, expected, signal, missingHeaders)) return false;
  }
  return true;
}
