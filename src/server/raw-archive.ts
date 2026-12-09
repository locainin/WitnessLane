// Stores raw event bytes in a private session archive
// Bounds writes and serves small pages through an open file
// Keeps in-flight reads and writes owned until they settle

import { createHash, type Hash } from "node:crypto";
import { closeSync, constants, mkdtempSync, openSync, read, rmdirSync, unlinkSync, write } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import type { RawArchiveBytesPage, RawArchivePage, RawArchiveSummary } from "../core/recording/raw-stream";

export const maxRawPageBytes = 64 * 1024;
export class RawArchiveBusy extends Error {}

// The file has no pathname after creation and stays private to this server session
export class RawArchive {
  private readonly fd: number;
  private readonly hash: Hash = createHash("sha256");
  private size = 0;
  private received = 0;
  private summary: RawArchiveSummary | null = null;
  private closed = false;
  private fdClosed = false;
  private readers = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private flushing: Promise<void> | null = null;
  private ended = false;
  private truncated = false;
  private storageStopped = false;
  private nextSpaceCheck = 0;

  constructor(root: string, readonly limit: number, private readonly reserveBytes = 0n) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Invalid archive limit");
    const directory = mkdtempSync(join(root, ".witness-archive-"));
    const path = join(directory, "events");
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      unlinkSync(path);
      rmdirSync(directory);
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(path); } catch {}
      try { rmdirSync(directory); } catch {}
      throw error;
    }
    if (fd === undefined) throw new Error("Archive file was not opened");
    this.fd = fd;
  }

  append(bytes: Uint8Array): void {
    if (this.closed || this.ended) throw new Error("Archive is closed");
    if (bytes.byteLength > this.limit - this.received) throw new RangeError("Archive limit exceeded");
    this.received += bytes.byteLength;
    if (this.storageStopped) return;
    // One compressed serial read may expand to many bounded raw frames
    if (bytes.byteLength > 16 * 1024 * 1024 - this.pendingBytes) throw new Error("Archive transport exceeded its buffer");
    this.pending.push(Buffer.from(bytes));
    this.pendingBytes += bytes.byteLength;
  }

  async flush(): Promise<void> {
    if (this.closed) throw new Error("Archive is closed");
    while (this.pending.length && !this.closed) {
      this.flushing ??= this.flushPending().finally(() => {
        this.flushing = null;
        this.closeWhenIdle();
      });
      await this.flushing;
    }
  }

  private async flushPending(): Promise<void> {
    let head = 0;
    while (head < this.pending.length) {
      if (this.closed) {
        this.pending.length = 0;
        this.pendingBytes = 0;
        return;
      }
      const bytes = this.pending[head]!;
      if (!this.storageStopped && this.reserveBytes > 0n && this.size >= this.nextSpaceCheck) {
        try {
          const disk = await statfs(`/proc/self/fd/${this.fd}`, { bigint: true });
          const blockSize = disk.frsize > 0n ? disk.frsize : disk.bsize;
          if (disk.bavail * blockSize <= this.reserveBytes + BigInt(bytes.length)) this.storageStopped = true;
        } catch { this.storageStopped = true; }
        this.nextSpaceCheck = this.size + 1024 * 1024;
      }
      let offset = 0;
      while (!this.closed && !this.storageStopped && offset < bytes.length) {
        try {
          const written = await new Promise<number>((resolve, reject) => {
            write(this.fd, bytes, offset, bytes.length - offset, null, (error, count) => error ? reject(error) : resolve(count));
          });
          if (written <= 0) throw new Error("Archive write did not complete");
          this.hash.update(bytes.subarray(offset, offset + written));
          this.size += written;
          offset += written;
        } catch { this.storageStopped = true; }
      }
      if (this.storageStopped) this.truncated = true;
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
  }

  finish(truncated: boolean): void {
    if (this.closed || this.ended) throw new Error("Archive is closed");
    this.ended = true;
    this.truncated ||= truncated;
  }

  info(): RawArchiveSummary {
    if (this.closed || !this.ended || this.pendingBytes) throw new Error("Archive is unavailable");
    this.summary ??= Object.freeze({ size: this.size, truncated: this.truncated, sha256: this.hash.digest("hex") });
    return this.summary;
  }

  async pageBytes(offset: number, limit: number): Promise<RawArchiveBytesPage> {
    const summary = this.info();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.size ||
        !Number.isSafeInteger(limit) || limit <= 0 || limit > maxRawPageBytes) throw new RangeError("Invalid archive window");
    if (this.readers >= 4) throw new RawArchiveBusy("Archive reads are busy");
    this.readers++;
    try {
      const bytes = Buffer.alloc(Math.min(limit, this.size - offset));
      let used = 0;
      while (used < bytes.length) {
        const count = await new Promise<number>((resolve, reject) => {
          read(this.fd, bytes, used, bytes.length - used, offset + used, (error, count) => error ? reject(error) : resolve(count));
        });
        if (count <= 0) throw new Error("Archive changed during reading");
        used += count;
      }
      return { ...summary, offset, nextOffset: offset + used, data: bytes };
    } finally {
      this.readers--;
      this.closeWhenIdle();
    }
  }

  async page(offset: number, limit: number): Promise<RawArchivePage> {
    const raw = await this.pageBytes(offset, limit);
    return { size: raw.size, truncated: raw.truncated, sha256: raw.sha256, offset: raw.offset, nextOffset: raw.nextOffset,
      data: Buffer.from(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength).toString("base64") };
  }

  private closeWhenIdle(): void {
    if (!this.closed || this.fdClosed || this.readers || this.flushing) return;
    this.fdClosed = true;
    closeSync(this.fd);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.flushing) {
      this.pending.length = 0;
      this.pendingBytes = 0;
    }
    this.closeWhenIdle();
  }
}
