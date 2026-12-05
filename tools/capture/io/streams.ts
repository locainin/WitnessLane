// Raw archive framing, event pipes, shared-memory event streams, and descriptor bootstrapping

import { rawChunkBytes } from "../../../src/core/recording/raw-stream";
import { Readable } from "node:stream";
import type { FailedCheckStream } from "../bundle";
import type { SharedOutput } from "./output";
import { getSystemErrorName } from "node:util";
import { dlopen, ptr, read } from "bun:ffi";
import { closeSync, constants, readSync } from "node:fs";

// The sink waits for serial backpressure and never queues an unbounded trace
export class RawStream {
  private readonly buffer = Buffer.alloc(rawChunkBytes);
  private used = 0;
  private bytes = 0;
  private truncated = false;
  private ended = false;

  constructor(readonly limit: number,
    private readonly send: (offset: number, data: Uint8Array) => Promise<void>,
    private readonly end: (bytes: number, truncated: boolean) => Promise<void>) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Invalid raw stream limit");
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.ended) throw new Error("Raw stream is closed");
    const retained = Math.min(chunk.byteLength, this.limit - this.bytes);
    this.truncated ||= retained < chunk.byteLength;
    let at = 0;
    while (at < retained) {
      const count = Math.min(rawChunkBytes - this.used, retained - at);
      this.buffer.set(chunk.subarray(at, at + count), this.used);
      this.used += count;
      this.bytes += count;
      at += count;
      if (this.used === rawChunkBytes) await this.flush();
    }
  }

  private async flush(): Promise<void> {
    if (!this.used) return;
    await this.send(this.bytes - this.used, this.buffer.subarray(0, this.used));
    this.used = 0;
  }

  async finish(incomplete = false): Promise<void> {
    if (this.ended) throw new Error("Raw stream is closed");
    this.ended = true;
    this.truncated ||= incomplete;
    await this.flush();
    await this.end(this.bytes, this.truncated);
  }
}

export function sharedEventStream(channel: SharedOutput, checks: FailedCheckStream) {
  let final = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reader = new Readable({
    read() {
      if (timer) return;
      try {
        // Bound each pass so a busy recorder cannot delay child supervision
        for (let pass = 0; pass < 8; pass++) {
          const { data, salvage, more } = channel.read(final);
          // Inspect each batch in order before readable-stream backpressure can delay it
          if (data.length) checks.push(data);
          for (const record of salvage) checks.salvage(record);
          if (data.length && !this.push(data)) return;
          if (!more) {
            if (final) this.push(null);
            else timer = setTimeout(() => { timer = undefined; this._read(this.readableHighWaterMark); }, 5);
            return;
          }
        }
        timer = setTimeout(() => { timer = undefined; this._read(this.readableHighWaterMark); }, 0);
      } catch (error) {
        this.destroy(error instanceof Error ? error : new Error("Recorder channel read failed"));
      }
    },
    destroy(error, callback) {
      clearTimeout(timer);
      callback(error);
    },
  });
  return {
    reader,
    finish(): void {
      final = true;
      clearTimeout(timer);
      timer = undefined;
      reader._read(reader.readableHighWaterMark);
    },
  };
}

const fdCloseOnExec = 1;
const getDescriptorFlags = 1;
const duplicateCloseOnExec = 1030;
const firstBootstrapDescriptor = 10;
const badDescriptor = 9;

export function inheritedDescriptors(): readonly [number | "ignore", number | "ignore"] {
  const libc = dlopen("libc.so.6", {
    fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  const inherited = (fd: number): number | "ignore" => {
    const flags = libc.symbols.fcntl(fd, getDescriptorFlags, 0);
    if (flags >= 0) return flags & fdCloseOnExec ? "ignore" : fd;
    const location = libc.symbols.__errno_location();
    if (location === null) throw new Error("Unable to inspect inherited descriptor");
    const errno = read.i32(location);
    if (errno !== badDescriptor) throw new Error(`Unable to inspect inherited descriptor: ${getSystemErrorName(-errno)}`);
    return "ignore";
  };
  try { return [inherited(3), inherited(4)]; }
  finally { libc.close(); }
}

export function bootstrapDescriptors(events: number, native: number): readonly [number, number] {
  const libc = dlopen("libc.so.6", { fcntl: { args: ["i32", "i32", "i32"], returns: "i32" } });
  let eventFd = -1;
  try {
    eventFd = libc.symbols.fcntl(events, duplicateCloseOnExec, firstBootstrapDescriptor);
    if (eventFd < 0) throw new Error("Unable to duplicate recorder event descriptor");
    const nativeFd = libc.symbols.fcntl(native, duplicateCloseOnExec, firstBootstrapDescriptor);
    if (nativeFd < 0) throw new Error("Unable to duplicate recorder native descriptor");
    return [eventFd, nativeFd];
  } catch (error) {
    if (eventFd >= 0) closeSync(eventFd);
    throw error;
  } finally { libc.close(); }
}

const pipeCloseOnExec = 1 << 19;
const getFileFlags = 3;
const setFileFlags = 4;

export function eventPipe() {
  const libc = dlopen("libc.so.6", {
    pipe2: { args: ["ptr", "i32"], returns: "i32" },
    fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  const descriptors = new Int32Array(2);
  try {
    // Close-on-exec prevents unrelated spawned processes from keeping the pipe open
    if (libc.symbols.pipe2(ptr(descriptors), pipeCloseOnExec) !== 0) {
      const location = libc.symbols.__errno_location();
      if (location === null) throw new Error("Unable to create event pipe");
      const errno = read.i32(location);
      throw new Error(`Unable to create event pipe: ${getSystemErrorName(-errno)}`);
    }
    // Only the reader is nonblocking, so the target still uses blocking writes
    const flags = libc.symbols.fcntl(descriptors[0]!, getFileFlags, 0);
    if (flags < 0 || libc.symbols.fcntl(descriptors[0]!, setFileFlags, flags | constants.O_NONBLOCK) < 0) {
      closeSync(descriptors[0]!);
      closeSync(descriptors[1]!);
      throw new Error("Unable to configure event pipe");
    }
  } finally { libc.close(); }
  const [reader, writer] = descriptors;
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pumping = false;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const stream = new Readable({
      read() {
        if (timer || pumping) return;
        pumping = true;
        try {
          // Bound each pass so a busy writer cannot delay deadline handling
          for (let count = 0; count < 16; count++) {
            const used = readSync(reader!, buffer, 0, buffer.length, null);
            if (used === 0) { this.push(null); return; }
            // Readers may retain chunks after the shared buffer is reused
            if (!this.push(Buffer.from(buffer.subarray(0, used)))) return;
          }
          timer = setTimeout(() => { timer = undefined; this._read(this.readableHighWaterMark); }, 0);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EAGAIN" || code === "EINTR") {
            // Poll without blocking cleanup when a descendant keeps the writer open
            timer = setTimeout(() => { timer = undefined; this._read(this.readableHighWaterMark); }, code === "EAGAIN" ? 2 : 0);
          } else this.destroy(error instanceof Error ? error : new Error("Event pipe read failed"));
        } finally { pumping = false; }
      },
      destroy(error, callback) {
        clearTimeout(timer);
        try { closeSync(reader!); callback(error); }
        catch (cause) { callback(cause instanceof Error ? cause : new Error("Event pipe close failed")); }
      },
    });
    return { reader: stream, writer: writer! };
  } catch (error) {
    closeSync(reader!);
    closeSync(writer!);
    throw error;
  }
}
