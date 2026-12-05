// Bounded UTF-8 output decoding and native synchronization journal readers

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { mkdtemp, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SharedOutput } from "./output";

export function outputText(bytes: Uint8Array, limit: number): { text: string; truncated: boolean } {
  const text = Buffer.from(bytes).toString("utf8");
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= limit) return { text, truncated: false };
  // Streaming decode leaves a partial final character out of the retained text
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  return { text: decoder.decode(encoded.subarray(0, limit), { stream: true }), truncated: true };
}

export const nativeOutputLimit = 2 * 1024 * 1024;

// A stopped writer's completed writes are visible without a pipe-drain race
export async function nativeOutput() {
  const directory = await mkdtemp(join(tmpdir(), "witness-native-"));
  const path = join(directory, "events");
  let fd = -1;
  try {
    fd = openSync(path, "wx+", 0o600);
    // Only the inherited descriptor remains available to the target
    await unlink(path);
    await rmdir(directory);
  } catch (error) {
    if (fd >= 0) closeSync(fd);
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  let cached: { size: bigint; modified: bigint; changed: bigint; result: { text: string; truncated: boolean } } | undefined;
  return {
    fd,
    read(fresh = false): { text: string; truncated: boolean } {
      const stat = fstatSync(fd, { bigint: true });
      // Frozen evidence requests a fresh read even when file metadata is unchanged
      if (!fresh && cached && cached.size === stat.size && cached.modified === stat.mtimeNs && cached.changed === stat.ctimeNs) {
        return cached.result;
      }
      const size = Number(stat.size > BigInt(nativeOutputLimit) ? BigInt(nativeOutputLimit) : stat.size);
      const data = Buffer.alloc(size);
      let used = 0;
      while (used < size) {
        const count = readSync(fd, data, used, size - used, used);
        if (!count) break;
        used += count;
      }
      const decoded = outputText(data.subarray(0, used), nativeOutputLimit);
      const result = { text: decoded.text, truncated: decoded.truncated || stat.size > BigInt(nativeOutputLimit) };
      cached = { size: stat.size, modified: stat.mtimeNs, changed: stat.ctimeNs, result };
      return result;
    },
    close: () => closeSync(fd),
  };
}

export function sharedNativeOutput(channel: SharedOutput) {
  const chunks: Buffer[] = [];
  let used = 0;
  let overflow = false;
  let final = false;
  let cached = { text: "", truncated: false };
  return {
    fd: channel.fd,
    read(fresh = false): { text: string; truncated: boolean } {
      let changed = false;
      let pending = false;
      if (!overflow) {
        let more = false;
        do {
          const result = channel.read(final);
          const kept = result.data.subarray(0, Math.max(0, nativeOutputLimit - used));
          if (kept.length) { chunks.push(kept); used += kept.length; changed = true; }
          overflow ||= kept.length !== result.data.length;
          more = result.more;
          pending = result.pending;
        } while (more && !overflow);
      }
      // A frozen writer cannot finish an already reserved record
      const truncated = overflow || channel.truncated || (fresh && pending);
      if (changed || cached.truncated !== truncated) {
        const decoded = outputText(Buffer.concat(chunks, used), nativeOutputLimit);
        cached = { text: decoded.text, truncated: truncated || decoded.truncated };
      }
      return cached;
    },
    finish(): void { final = true; },
  };
}
