// Sends bounded build evidence independently of the raw event channel
// Keeps the final chunk until its content address has been checked

import { createHash } from "node:crypto";
import { buildEvidenceChunkBytes, maxBuildEvidenceBytes, maxBuildEvidenceEntries, maxBuildEvidenceEntryBytes } from "../../../src/core/capture/build-evidence";

type BuildFrame = { type: "build-input"; name: string; size: number; offset: number; data: string } |
  { type: "build-end"; entries: number; bytes: number; truncated: boolean; manifest: string | null };

export class BuildEvidenceStream {
  private readonly seen = new Set<string>();
  private readonly complete = new Set<string>();
  private bytes = 0;
  private entries = 0;
  private declared = 0;
  private busy = false;
  private ended = false;
  private truncated = false;

  constructor(readonly limit: number, private readonly send: (frame: BuildFrame) => Promise<void>, private readonly signal?: AbortSignal) {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > maxBuildEvidenceBytes) throw new RangeError("Invalid build evidence budget");
  }

  async add(name: string, size: number, source: AsyncIterable<Uint8Array>): Promise<boolean> {
    this.signal?.throwIfAborted();
    if (this.ended || this.busy || !/^blobs\/[a-f0-9]{64}$/.test(name) || !Number.isSafeInteger(size) || size < 0 ||
        size > maxBuildEvidenceEntryBytes || this.seen.has(name) || this.seen.size >= maxBuildEvidenceEntries) {
      throw new Error("Invalid build evidence entry");
    }
    if (this.truncated || size > this.limit - this.declared) { this.truncated = true; return false; }
    this.seen.add(name);
    this.declared += size;
    this.busy = true;
    let pending: Buffer | null = null;
    let processed = 0;
    let sent = 0;
    let started = false;
    const hash = createHash("sha256");
    const emit = async (bytes: Buffer) => {
      this.signal?.throwIfAborted();
      await this.send({ type: "build-input", name, size, offset: sent, data: bytes.toString("base64") });
      if (!started) { started = true; this.entries++; }
      sent += bytes.length;
      this.bytes += bytes.length;
    };
    try {
      for await (const value of source) {
        this.signal?.throwIfAborted();
        for (let at = 0; at < value.byteLength; at += buildEvidenceChunkBytes) {
          const part = Buffer.from(value.subarray(at, at + buildEvidenceChunkBytes));
          if (part.length > size - processed) { this.truncated = true; return false; }
          hash.update(part);
          processed += part.length;
          if (pending) await emit(pending);
          pending = part;
        }
      }
      if (processed !== size || hash.digest("hex") !== name.slice(6)) { this.truncated = true; return false; }
      await emit(pending ?? Buffer.alloc(0));
      this.complete.add(name);
      return true;
    } catch (error) { this.truncated = true; throw error; }
    finally { this.busy = false; }
  }

  async finish(manifest: string | null): Promise<void> {
    if (this.signal?.aborted) this.truncated = true;
    if (this.ended || this.busy || (!this.truncated && (!manifest || !this.complete.has(`blobs/${manifest}`)))) {
      throw new Error("Invalid build evidence ending");
    }
    this.ended = true;
    await this.send({ type: "build-end", entries: this.entries, bytes: this.bytes, truncated: this.truncated,
      manifest: this.truncated ? null : manifest });
  }

  markIncomplete(): void {
    if (this.ended || this.busy) throw new Error("Build evidence is unavailable");
    this.truncated = true;
  }

  async finishIncomplete(): Promise<void> {
    if (this.ended) return;
    this.markIncomplete();
    await this.finish(null);
  }
}
