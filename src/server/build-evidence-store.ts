// Stores release-only build evidence in one private, reopenable bundle
// Verifies each content address before publishing the final index

import { createHash, type Hash } from "node:crypto";
import { closeSync, constants, fsync, fsyncSync, mkdtempSync, openSync, read, rmSync, statfsSync, write, writeSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import { isUuidV4 } from "./runtime-utils";
import { buildEvidenceChunkBytes, maxBuildEvidenceBytes, maxBuildEvidenceEntries, maxBuildEvidenceEntryBytes,
  maxBuildEvidenceIndexBytes } from "../core/capture/build-evidence";

interface Entry { name: string; offset: number; size: number }
interface Active { entry: Entry; used: number; hash: Hash }
export interface BuildEvidenceInfo { runId: string; bytes: number; entries: number; truncated: boolean; manifest: string | null; sha256: string }

export class BuildEvidenceStore {
  private readonly directory: string;
  private readonly fd: number;
  private readonly hash = createHash("sha256");
  private readonly entries: Entry[] = [];
  private readonly seen = new Set<string>();
  private active: Active | null = null;
  private declared = 0;
  private received = 0;
  private written = 0;
  private nextSpaceCheck = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private flushing: Promise<void> | null = null;
  private readers = 0;
  private ended = false;
  private synced = false;
  private closed = false;
  private disposed = false;
  private failed = false;
  private truncated = false;
  private manifest: string | null = null;
  private summary: BuildEvidenceInfo | null = null;

  constructor(root: string, readonly runId: string, readonly limit: number, private readonly reserveBytes = 0n) {
    if (!isUuidV4(runId) ||
        !Number.isSafeInteger(limit) || limit <= 0 || limit > maxBuildEvidenceBytes || reserveBytes < 0n) throw new RangeError("Invalid build evidence allocation");
    this.directory = mkdtempSync(join(root, ".witness-build-evidence-"));
    try { this.fd = openSync(join(this.directory, "blobs"), constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600); }
    catch (error) { rmSync(this.directory, { recursive: true, force: true }); throw error; }
  }

  append(name: string, size: number, offset: number, data: Uint8Array): void {
    if (this.closed || this.failed) throw new Error("Build evidence is unavailable");
    try { this.appendChunk(name, size, offset, data); }
    catch (error) { this.invalidate(); throw error; }
  }

  private appendChunk(name: string, size: number, offset: number, data: Uint8Array): void {
    if (this.ended) throw new Error("Build evidence is closed");
    if (!/^blobs\/[a-f0-9]{64}$/.test(name) || !Number.isSafeInteger(size) || size < 0 || size > maxBuildEvidenceEntryBytes ||
        !Number.isSafeInteger(offset) || offset < 0 || data.byteLength > buildEvidenceChunkBytes ||
        data.byteLength > 16 * 1024 * 1024 - this.pendingBytes) throw new Error("Invalid build evidence chunk");
    if (!this.active || this.active.entry.name !== name) {
      if (this.active && this.active.used !== this.active.entry.size) throw new Error("Incomplete build evidence entry");
      if (offset !== 0 || this.seen.has(name) || this.entries.length >= maxBuildEvidenceEntries || size > this.limit - this.declared) {
        throw new Error("Invalid build evidence entry");
      }
      const entry = { name, offset: this.received, size };
      this.entries.push(entry);
      this.seen.add(name);
      this.declared += size;
      this.active = { entry, used: 0, hash: createHash("sha256") };
    }
    const active = this.active;
    if (offset !== active.used || active.entry.size !== size || data.byteLength > size - active.used ||
        (data.byteLength === 0 && (size !== 0 || active.used !== 0))) throw new Error("Invalid build evidence offset");
    active.hash.update(data);
    active.used += data.byteLength;
    this.received += data.byteLength;
    if (active.used === size) {
      if (active.hash.digest("hex") !== name.slice(6)) throw new Error("Build evidence hash does not match");
      this.active = null;
    }
    if (data.byteLength) { this.pending.push(Buffer.from(data)); this.pendingBytes += data.byteLength; }
  }

  finish(entries: number, bytes: number, truncated: boolean, manifest: string | null): void {
    if (this.closed || this.failed) throw new Error("Build evidence is unavailable");
    try { this.finishStream(entries, bytes, truncated, manifest); }
    catch (error) { this.invalidate(); throw error; }
  }

  private finishStream(entries: number, bytes: number, truncated: boolean, manifest: string | null): void {
    if (this.ended || entries !== this.entries.length || bytes !== this.received ||
        (manifest !== null && !/^[a-f0-9]{64}$/.test(manifest)) ||
        (!truncated && (this.active !== null || !manifest || !this.seen.has(`blobs/${manifest}`)))) throw new Error("Invalid build evidence ending");
    this.ended = true;
    this.truncated = truncated;
    this.manifest = manifest;
  }

  async flush(): Promise<void> {
    if (this.closed || this.failed) throw new Error("Build evidence is unavailable");
    while (!this.closed && !this.failed && (this.pending.length || (this.ended && !this.synced))) {
      this.flushing ??= this.flushPending().finally(() => { this.flushing = null; this.disposeWhenIdle(); });
      await this.flushing;
    }
    if (this.closed || this.failed) throw new Error("Build evidence is unavailable");
  }

  private async flushPending(): Promise<void> {
    try {
      let head = 0;
      while (head < this.pending.length) {
        if (this.closed || this.failed) throw new Error("Build evidence is unavailable");
        const bytes = this.pending[head]!;
        if (this.reserveBytes && this.written >= this.nextSpaceCheck) {
          // Check the opened file's volume, including room for the final index
          const disk = await statfs(`/proc/self/fd/${this.fd}`, { bigint: true });
          const block = disk.frsize > 0n ? disk.frsize : disk.bsize;
          if (block <= 0n || disk.bavail * block <= this.reserveBytes + BigInt(bytes.length + maxBuildEvidenceIndexBytes)) {
            throw new Error("Build evidence storage reserve is exhausted");
          }
          this.nextSpaceCheck = this.written + 1024 * 1024;
        }
        let offset = 0;
        while (offset < bytes.length) {
          const count = await new Promise<number>((resolve, reject) => {
            write(this.fd, bytes, offset, bytes.length - offset, null, (error, done) => error ? reject(error) : resolve(done));
          });
          if (count <= 0) throw new Error("Build evidence write did not complete");
          this.hash.update(bytes.subarray(offset, offset + count));
          this.written += count;
          offset += count;
        }
        this.pendingBytes -= bytes.length;
        head++;
        if (head === this.pending.length) {
          this.pending.length = 0;
          head = 0;
        } else if (head >= 64) {
          this.pending.splice(0, head);
          head = 0;
        }
      }
      if (this.closed || this.failed) throw new Error("Build evidence is unavailable");
      if (this.ended && !this.synced) {
        await new Promise<void>((resolve, reject) => fsync(this.fd, (error) => error ? reject(error) : resolve()));
        this.synced = true;
      }
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }

  invalidate(): void {
    this.failed = true;
  }

  info(): BuildEvidenceInfo {
    if (this.closed || this.failed || !this.ended || this.pendingBytes || this.flushing || !this.synced || this.written !== this.received) {
      throw new Error("Build evidence is unavailable");
    }
    if (!this.summary) {
      const summary = Object.freeze({ runId: this.runId, bytes: this.written, entries: this.entries.length,
        truncated: this.truncated, manifest: this.manifest, sha256: this.hash.digest("hex") });
      try {
        if (!this.truncated) {
          const bytes = Buffer.from(JSON.stringify({ version: 1, ...summary, blobs: this.entries }));
          if (bytes.length > maxBuildEvidenceIndexBytes) throw new Error("Build evidence index exceeds its limit");
          if (this.reserveBytes) {
            const disk = statfsSync(`/proc/self/fd/${this.fd}`, { bigint: true });
            const block = disk.frsize > 0n ? disk.frsize : disk.bsize;
            if (block <= 0n || disk.bavail * block <= this.reserveBytes + BigInt(bytes.length)) {
              throw new Error("Build evidence storage reserve is exhausted");
            }
          }
          const index = openSync(join(this.directory, "index.json"), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          try {
            let offset = 0;
            while (offset < bytes.length) {
              const count = writeSync(index, bytes, offset);
              if (count <= 0) throw new Error("Build evidence index write did not complete");
              offset += count;
            }
            fsyncSync(index);
          } finally { closeSync(index); }
        }
      } catch (error) { this.failed = true; throw error; }
      this.summary = summary;
    }
    return this.summary;
  }

  location(): string {
    if (this.info().truncated) throw new Error("Truncated build evidence cannot be retained");
    return this.directory;
  }

  async page(name: string, offset: number, limit: number): Promise<{ data: string }> {
    if (this.info().truncated) throw new Error("Truncated build evidence is unavailable");
    const entry = this.entries.find((item) => item.name === name);
    if (!entry || !Number.isSafeInteger(offset) || offset < 0 || offset > entry.size ||
        !Number.isSafeInteger(limit) || limit <= 0 || limit > 64 * 1024) throw new RangeError("Invalid build evidence window");
    this.readers++;
    try {
      const buffer = Buffer.alloc(Math.min(limit, entry.size - offset));
      let used = 0;
      while (used < buffer.length) {
        const count = await new Promise<number>((resolve, reject) => {
          read(this.fd, buffer, used, buffer.length - used, entry.offset + offset + used, (error, done) => error ? reject(error) : resolve(done));
        });
        if (count <= 0) throw new Error("Build evidence changed while reading");
        used += count;
      }
      return { data: buffer.toString("base64") };
    } finally { this.readers--; this.disposeWhenIdle(); }
  }

  private disposeWhenIdle(): void {
    if (!this.closed || this.disposed || this.flushing || this.readers) return;
    this.disposed = true;
    closeSync(this.fd);
    rmSync(this.directory, { recursive: true, force: true });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.disposeWhenIdle();
  }
}
