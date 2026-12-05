// Derives linker input identities from retained LLD reproduction bytes
// This static evidence does not prove a link, a launch, or provider selection

import { createHash } from "node:crypto";
import { inspectArchiveMembers, type LinkerMemberArchive } from "./members";

const limit = 512 * 1024 * 1024;
const inputLimit = 256 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const ltoSection = [...new TextEncoder().encode(".llvm.lto")];
type LinkerInput = Readonly<{ path: string; sha256: string }>;
export type LinkerArchive = Readonly<{ sha256: string; response: string; inputs: readonly LinkerInput[];
  scripts: readonly Readonly<{ path: string; text: string }>[]; unclassified: readonly string[];
  archives: readonly LinkerMemberArchive[] }>;

function invalid(): never { throw new Error("Invalid linker reproduction archive"); }

function field(bytes: Uint8Array, spacePadding = false): string {
  const end = bytes.indexOf(0);
  if (end >= 0 && bytes.subarray(end + 1).some((byte) => byte !== 0 && (!spacePadding || byte !== 32))) invalid();
  try { return utf8.decode(end < 0 ? bytes : bytes.subarray(0, end)); }
  catch { return invalid(); }
}

function octal(bytes: Uint8Array): number {
  const value = field(bytes, true);
  if (!/^ *[0-7]+ *$/.test(value)) return invalid();
  const parsed = Number.parseInt(value.trim(), 8);
  if (!Number.isSafeInteger(parsed)) return invalid();
  return parsed;
}

function digest(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

function starts(bytes: Uint8Array, magic: readonly number[]): boolean {
  return magic.every((value, index) => bytes[index] === value);
}

function rejectCode(bytes: Uint8Array): void {
  if (starts(bytes, [0x42, 0x43, 0xc0, 0xde]) || starts(bytes, [0xde, 0xc0, 0x17, 0x0b])) invalid();
  if (!starts(bytes, [0x7f, 0x45, 0x4c, 0x46])) return;
  if (bytes.length < 64 || !starts(bytes, [0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])) invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bounded = (value: bigint): number => value <= BigInt(bytes.length) ? Number(value) : invalid();
  const offset = bounded(view.getBigUint64(40, true));
  let count = view.getUint16(60, true);
  let namesIndex = view.getUint16(62, true);
  if (!offset && !count && !namesIndex) return;
  if (!offset || view.getUint16(58, true) !== 64 || offset + 64 > bytes.length) invalid();
  // Large ELF tables place their count and string-table index in section zero
  if (!count) count = bounded(view.getBigUint64(offset + 32, true));
  if (namesIndex === 0xffff) namesIndex = view.getUint32(offset + 40, true);
  if (!count || count > 131_072 || offset + count * 64 > bytes.length || namesIndex >= count) invalid();
  if (!namesIndex) return;
  const header = offset + namesIndex * 64;
  if (view.getUint32(header + 4, true) !== 3) invalid();
  const start = bounded(view.getBigUint64(header + 24, true));
  const size = bounded(view.getBigUint64(header + 32, true));
  if (start + size > bytes.length) invalid();
  const names = bytes.subarray(start, start + size);
  if (names[0] !== 0 || names[names.length - 1] !== 0) invalid();
  for (let index = 0; index < count; index++) {
    const nameOffset = view.getUint32(offset + index * 64, true);
    if (nameOffset >= names.length) invalid();
    if (starts(names.subarray(nameOffset), ltoSection) && names[nameOffset + ltoSection.length] === 0) invalid();
  }
}

// Parse one immutable snapshot synchronously before exposing its identities
export function inspectLinkerArchive(bytes: Uint8Array): LinkerArchive {
  if (bytes.buffer instanceof SharedArrayBuffer || !bytes.length || bytes.length > limit || bytes.length % 512) invalid();
  const inputs: LinkerInput[] = [];
  const archives: LinkerMemberArchive[] = [];
  let memberCount = 0;
  const scripts: { path: string; text: string }[] = [];
  const unclassified: string[] = [];
  let response: string | undefined;
  const names = new Set<string>();
  let position = 0;
  let terminated = false;
  while (position + 512 <= bytes.length) {
    const header = bytes.subarray(position, position + 512);
    position += 512;
    if (header.every((byte) => byte === 0)) {
      // Two zero blocks end the archive and all remaining bytes must be zero
      if (position + 512 > bytes.length || bytes.subarray(position).some((byte) => byte !== 0)) invalid();
      terminated = true;
      break;
    }
    if ((header[156] !== 0 && header[156] !== 48) || field(header.subarray(257, 262)) !== "ustar" ||
        header[262] !== 0 || header[263] !== 48 || header[264] !== 48) invalid();
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (octal(header.subarray(148, 156)) !== checksum) invalid();
    const name = field(header.subarray(0, 100));
    const prefix = field(header.subarray(345, 500));
    const full = prefix ? `${prefix}/${name}` : name;
    // Every entry must have one safe and unambiguous name
    if (!full.startsWith("reproduce/") || names.has(full) || names.size >= 4098) invalid();
    const relative = full.slice("reproduce/".length);
    if (!relative || relative.split("/").some((part) => !part || part === "." || part === "..") || relative.length > 4095) invalid();
    names.add(full);
    const size = octal(header.subarray(124, 136));
    if (size > inputLimit || position + size > bytes.length) invalid();
    const end = position + size;
    const content = bytes.subarray(position, end);
    const next = end + (512 - size % 512) % 512;
    if (next > bytes.length || bytes.subarray(end, next).some((byte) => byte !== 0)) invalid();
    position = next;
    if (relative === "version.txt") {
      // The version line is a format check, not proof of the linker's identity
      if (content.length > 256 || content.includes(0) ||
          !/^LLD [0-9]+\.[0-9]+(?:\.[0-9]+)?[^\x00-\x1f\x7f]*\n$/.test(field(content))) invalid();
      continue;
    }
    if (relative === "response.txt") {
      if (content.length > 4 * 1024 * 1024 || content.includes(0)) invalid();
      try { response = utf8.decode(content); } catch { return invalid(); }
      continue;
    }
    if (starts(content, [33, 60, 116, 104, 105, 110, 62, 10])) invalid();
    const isArchive = starts(content, [33, 60, 97, 114, 99, 104, 62, 10]);
    // Inspect every member even when its name cannot be resolved
    const members = isArchive ? inspectArchiveMembers(content, rejectCode) : null;
    if (!isArchive) rejectCode(content);
    // Preserve small text candidates so the descriptor can check script dependencies
    if (!starts(content, [0x7f, 0x45, 0x4c, 0x46]) && !starts(content, [33, 60, 97, 114, 99, 104, 62, 10])) {
      try {
        if (size > 1024 * 1024) throw new Error("Script too large");
        scripts.push(Object.freeze({ path: `/${relative}`, text: utf8.decode(content) }));
      } catch { unclassified.push(`/${relative}`); }
    }
    const input = Object.freeze({ path: `/${relative}`, sha256: digest(content) });
    if (isArchive) {
      memberCount += members?.length ?? 0;
      if (memberCount > 65_536) invalid();
      archives.push(Object.freeze({ ...input, members }));
    }
    inputs.push(input);
  }
  if (!terminated || !inputs.length || response === undefined || !names.has("reproduce/version.txt")) invalid();
  return Object.freeze({ sha256: digest(bytes), response, inputs: Object.freeze(inputs),
    scripts: Object.freeze(scripts), unclassified: Object.freeze(unclassified), archives: Object.freeze(archives) });
}
