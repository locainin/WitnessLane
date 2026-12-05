// Shared-memory recorder slot reading

import { dlopen, ptr, read, toArrayBuffer } from "bun:ffi";
import { closeSync, fstatSync, ftruncateSync, readSync, writeSync } from "node:fs";
import { getSystemErrorName } from "node:util";

const headerBytes = 64;
const slotBytes = 1032;
const payloadBytes = 1024;
const maxSlots = 130_000;
const minSlots = 256;
const slotsPerRead = 128;
const magic = Buffer.from("WLCHAN02");
const fileSizeLimit = 1;

function readFully(fd: number, data: Buffer, position: number): boolean {
  let used = 0;
  while (used < data.length) {
    const count = readSync(fd, data, used, data.length - used, position + used);
    if (!count) return false;
    used += count;
  }
  return true;
}

export class SharedOutput {
  readonly fd: number;
  private readonly token: Buffer;
  private readonly capacity: number;
  private readonly channelBytes: number;
  private readonly releaseMapping: () => void;
  private words: Uint32Array | undefined;
  private next = 0;
  private ready = false;
  private boundarySeen = false;
  private invalid = false;
  private prefixClosed = false;
  truncated = false;

  constructor(token: Buffer, retainedBytes: number) {
    if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Shared recorder requires Linux x64");
    if (token.length !== 16) throw new Error("Invalid recorder token");
    if (!Number.isSafeInteger(retainedBytes) || retainedBytes < 0) throw new RangeError("Invalid recorder output limit");
    this.token = Buffer.from(token);
    const libc = dlopen("libc.so.6", {
      memfd_create: { args: ["cstring", "u32"], returns: "i32" },
      fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
      getrlimit: { args: ["i32", "ptr"], returns: "i32" },
      mmap: { args: ["ptr", "usize", "i32", "i32", "i32", "i64"], returns: "ptr" },
      munmap: { args: ["ptr", "usize"], returns: "i32" },
      __errno_location: { args: [], returns: "ptr" },
    });
    try {
      // Keep the inherited file limit intact and reserve only complete slots
      const limit = new BigUint64Array(2);
      if (libc.symbols.getrlimit(fileSizeLimit, ptr(limit)) !== 0) throw new Error("Unable to read file size limit");
      const bytes = limit[0]!;
      const available = bytes >= BigInt(headerBytes) ? (bytes - BigInt(headerBytes)) / BigInt(slotBytes) : 0n;
      const allowed = Number(available > BigInt(maxSlots) ? BigInt(maxSlots) : available);
      if (allowed === 0) throw new Error("File size limit cannot hold a recorder channel");
      this.capacity = Math.min(allowed, Math.max(minSlots, Math.ceil(retainedBytes / 128)));
      this.channelBytes = headerBytes + this.capacity * slotBytes;
    } catch (error) { libc.close(); throw error; }
    let fd = -1;
    let mapping: ReturnType<typeof libc.symbols.mmap> = null;
    try {
      // Both flags keep descriptors private while permitting fixed-size seals
      fd = libc.symbols.memfd_create(Buffer.from("witnesslane\0"), 3);
      if (fd < 0) throw new Error("Unable to create recorder channel");
      ftruncateSync(fd, this.channelBytes);
      const header = Buffer.alloc(headerBytes);
      magic.copy(header);
      this.token.copy(header, 8);
      header.writeUInt32LE(this.capacity, 24);
      header.writeUInt32LE(slotBytes, 28);
      let written = 0;
      while (written < header.length) {
        const count = writeSync(fd, header, written, header.length - written, written);
        if (!count) throw new Error("Unable to initialize recorder channel");
        written += count;
      }
      // Seal growth and shrinkage while retaining writable shared mappings
      if (libc.symbols.fcntl(fd, 1033, 1 | 2 | 4) < 0) {
        const pointer = libc.symbols.__errno_location();
        throw new Error(`Unable to seal recorder channel${pointer ? `: ${getSystemErrorName(-read.i32(pointer))}` : ""}`);
      }
      // Bun may use a read-modify instruction for atomics on the hot path
      // The fixed-size seal prevents later truncation of this mapping
      const candidate = libc.symbols.mmap(null, this.channelBytes, 3, 1, fd, 0);
      // MAP_FAILED and non-exact pointer representations cannot be dereferenced
      if (candidate === null || typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate <= 0) {
        throw new Error("Unable to map recorder channel");
      }
      mapping = candidate;
      this.words = new Uint32Array(toArrayBuffer(mapping, 0, this.channelBytes));
      const mapped = mapping;
      this.releaseMapping = () => {
        try {
          if (libc.symbols.munmap(mapped, this.channelBytes) !== 0) throw new Error("Unable to unmap recorder channel");
        } finally { libc.close(); }
      };
      this.fd = fd;
    } catch (error) {
      try {
        if (typeof mapping === "number") libc.symbols.munmap(mapping, this.channelBytes);
        if (fd >= 0) closeSync(fd);
      } finally { libc.close(); }
      throw error;
    }
  }

  get boundary(): boolean {
    const words = this.words;
    if (!words) throw new Error("Recorder channel is closed");
    const marker = Atomics.load(words, 44 / 4);
    if (marker > 1 || (this.boundarySeen && marker === 0)) {
      this.boundarySeen = this.invalid = true;
    }
    this.boundarySeen ||= marker === 1;
    this.truncated ||= this.boundarySeen;
    return this.boundarySeen;
  }

  read(final = false): { data: Buffer; salvage: Buffer[]; more: boolean; pending: boolean } {
    const empty = { data: Buffer.alloc(0), salvage: [], more: false, pending: false };
    const words = this.words;
    if (!words) throw new Error("Recorder channel is closed");
    if (this.invalid) return empty;
    const header = Buffer.alloc(headerBytes);
    if (fstatSync(this.fd).size !== this.channelBytes || !readFully(this.fd, header, 0) ||
        !header.subarray(0, 8).equals(magic) || !header.subarray(8, 24).equals(this.token) ||
        header.readUInt32LE(24) !== this.capacity || header.readUInt32LE(28) !== slotBytes ||
        header.subarray(48).some((byte) => byte !== 0)) {
      this.truncated = this.invalid = true;
      return empty;
    }
    // These shared words can change while the header copy is in progress
    const reserved = Atomics.load(words, 32 / 4);
    const loss = Atomics.load(words, 36 / 4);
    const ready = Atomics.load(words, 40 / 4);
    if (this.boundary && this.invalid) return empty;
    if (loss > 1 || ready > 1 || reserved < this.next || (this.ready && !ready)) {
      this.truncated = this.invalid = true;
      return empty;
    }
    this.truncated ||= loss !== 0 || reserved > this.capacity;
    this.ready ||= ready === 1;
    if (!ready) {
      this.truncated ||= final;
      return { ...empty, pending: true };
    }
    const available = Math.min(reserved, this.capacity);
    const count = Math.min(slotsPerRead, available - this.next);
    if (!count) return empty;
    const position = headerBytes + this.next * slotBytes;
    const committed: boolean[] = [];
    let pending = false;
    let invalidSlot = false;
    for (let index = 0; index < count; index++) {
      const state = Atomics.load(words, (position + index * slotBytes) / 4);
      if (state !== 1) {
        if (state > 1) this.truncated = invalidSlot = true;
        pending = true;
        if (!final) break;
        this.truncated = true;
      }
      committed.push(state === 1);
    }
    if (!committed.length) {
      this.prefixClosed ||= invalidSlot;
      return { ...empty, pending };
    }
    if (!committed.includes(true)) {
      this.next += committed.length;
      this.prefixClosed = true;
      return { ...empty, more: !this.invalid && this.next < available, pending };
    }

    // On x86-64, the atomic load observes the earlier payload stores
    // Copy payloads only after their release commits have been seen
    const slots = Buffer.alloc(committed.length * slotBytes);
    if (!readFully(this.fd, slots, position)) {
      this.truncated = this.invalid = true;
      return empty;
    }
    const parts: Buffer[] = [];
    const salvage: Buffer[] = [];
    for (let index = 0; index < committed.length; index++) {
      if (!committed[index]) { this.prefixClosed = true; this.next++; continue; }
      const offset = index * slotBytes;
      const length = slots.readUInt32LE(offset + 4);
      if (slots.readUInt32LE(offset) !== 1 || length === 0 || length > payloadBytes) {
        this.truncated = this.prefixClosed = true;
        pending = true;
        if (!final) break;
        this.next++;
        continue;
      }
      const payload = slots.subarray(offset + 8, offset + 8 + length);
      if (this.prefixClosed) salvage.push(payload);
      else parts.push(payload);
      this.next++;
    }
    this.prefixClosed ||= invalidSlot;
    return { data: Buffer.concat(parts), salvage, more: !this.invalid && (final || !pending) && this.next < available, pending };
  }

  close(): void {
    if (!this.words) return;
    this.words = undefined;
    try { this.releaseMapping(); }
    finally { closeSync(this.fd); }
  }
}
