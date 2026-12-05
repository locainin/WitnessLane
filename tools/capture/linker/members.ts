// Identifies archive members selected in an audited linker map
// The identities are diagnostic until object lineage and launch are verified

import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

export type LinkerMember = Readonly<{ name: string; sha256: string }>;
export type LinkerMemberArchive = Readonly<{ path: string; sha256: string; members: readonly LinkerMember[] | null }>;

const memberLimit = 8192;
const memberName = /^[A-Za-z0-9_.$+-]{1,1024}$/;
const digest = /^[a-f0-9]{64}$/;
function invalid(): never { throw new Error("Invalid object archive"); }

// Names must remain unambiguous when LLD renders archive(member) in the map
function nameOf(bytes: Uint8Array, nulPadded = false): string | null {
  let length = bytes.length;
  if (nulPadded) {
    const end = bytes.indexOf(0);
    if (end >= 0) {
      if (bytes.subarray(end).some((byte) => byte !== 0)) return null;
      length = end;
    }
  }
  const value = Buffer.from(bytes.subarray(0, length)).toString("latin1");
  return memberName.test(value) ? value : null;
}

// Reject malformed frames and leave ambiguous names unqualified
export function inspectArchiveMembers(bytes: Uint8Array, inspect?: (content: Uint8Array) => void): readonly LinkerMember[] | null {
  if (bytes.buffer instanceof SharedArrayBuffer || bytes.length < 8 || bytes.length > 256 * 1024 * 1024 ||
      Buffer.from(bytes.subarray(0, 8)).toString("ascii") !== "!<arch>\n") invalid();
  const records: { name: string; content: Uint8Array }[] = [];
  let table: Uint8Array | undefined;
  let position = 8;
  let symbols = false;
  let count = 0;
  let unsupported = false;
  while (position < bytes.length) {
    if (position + 60 > bytes.length) invalid();
    const header = bytes.subarray(position, position + 60);
    if (header[58] !== 0x60 || header[59] !== 0x0a || header.subarray(0, 16).some((byte) => byte < 32 || byte > 126)) invalid();
    const rawName = Buffer.from(header.subarray(0, 16)).toString("ascii").trimEnd();
    if (header.subarray(48, 58).some((byte) => byte !== 32 && (byte < 48 || byte > 57))) invalid();
    const sizeText = Buffer.from(header.subarray(48, 58)).toString("ascii");
    if (!/^ *[0-9]+ *$/.test(sizeText)) invalid();
    const size = Number(sizeText.trim());
    const start = position + 60;
    const end = start + size;
    if (!Number.isSafeInteger(size) || end > bytes.length || (size % 2 !== 0 && bytes[end] !== 10)) invalid();
    const content = bytes.subarray(start, end);
    // BSD extended names precede the actual member bytes
    let body = content;
    if (rawName.startsWith("#1/")) {
      if (!/^#1\/[0-9]+$/.test(rawName)) invalid();
      const length = Number(rawName.slice(3));
      if (!Number.isSafeInteger(length) || length > content.length) invalid();
      body = content.subarray(length);
    }
    inspect?.(body);
    if (++count > memberLimit) unsupported = true;
    else if (rawName === "//") {
      if (table) unsupported = true;
      else table = content;
    } else if (rawName === "/" || rawName === "/SYM64/") {
      if (symbols) unsupported = true;
      symbols = true;
    } else records.push({ name: rawName, content });
    position = end + size % 2;
  }
  if (position !== bytes.length) invalid();
  if (unsupported) return null;
  // GNU offsets must point to the start of a complete table entry
  const longNames = new Map<number, string>();
  if (table) for (let index = 0; index < table.length;) {
    if (longNames.size >= memberLimit) return null;
    const end = table.indexOf(10, index);
    if (end <= index || table[end - 1] !== 47) return null;
    const name = nameOf(table.subarray(index, end - 1));
    if (!name) return null;
    longNames.set(index, name);
    index = end + 1;
  }
  const names = new Set<string>();
  const members: LinkerMember[] = [];
  for (const record of records) {
    let name: string | null = null;
    let content = record.content;
    if (/^\/[0-9]+$/.test(record.name)) {
      const offset = Number(record.name.slice(1));
      if (!Number.isSafeInteger(offset)) return null;
      name = longNames.get(offset) ?? null;
    } else if (/^#1\/[0-9]+$/.test(record.name)) {
      const length = Number(record.name.slice(3));
      if (!Number.isSafeInteger(length) || length < 1 || length > content.length || length > 1024) return null;
      name = nameOf(content.subarray(0, length), true);
      content = content.subarray(length);
    } else if (record.name.endsWith("/")) {
      name = nameOf(Buffer.from(record.name.slice(0, -1), "ascii"));
    }
    if (!name || names.has(name)) return null;
    names.add(name);
    // BSD symbol tables do not identify selectable object members
    if (name === "__.SYMDEF") continue;
    members.push(Object.freeze({ name, sha256: createHash("sha256").update(content).digest("hex") }));
  }
  return Object.freeze(members);
}

// A map row may name only one captured, unambiguous archive member
export function verifyMapArchiveMembers(map: string, work: string, archives: readonly LinkerMemberArchive[]): boolean {
  const marker = "\nCross Reference Table\n";
  const end = map.indexOf(marker);
  if (!isAbsolute(work) || map.length > 64 * 1024 * 1024 || end < 0 || map.indexOf(marker, end + marker.length) >= 0) return false;
  const paths = new Map<string, ReadonlySet<string> | null>();
  for (const archive of archives) {
    if (!isAbsolute(archive.path) || resolve(archive.path) !== archive.path || !digest.test(archive.sha256) || paths.has(archive.path)) return false;
    if (archive.members && (archive.members.length > memberLimit || new Set(archive.members.map(({ name }) => name)).size !== archive.members.length ||
        archive.members.some(({ name, sha256 }) => !memberName.test(name) || !digest.test(sha256)))) return false;
    paths.set(archive.path, archive.members ? new Set(archive.members.map(({ name }) => name)) : null);
  }
  const selected = new Set<string>();
  for (const line of map.slice(0, end).split("\n")) {
    const row = /^\s*[0-9a-f]+\s+[0-9a-f]+\s+[0-9a-f]+\s+[0-9]+\s+(.+):\([^\n]*\)\s*$/i.exec(line);
    if (!row) continue;
    const value = row[1]!;
    if (!value.includes("(") && !value.includes(")")) continue;
    const owner = /^(.+)\(([^()]+)\)$/.exec(value);
    if (!owner) return false;
    const path = resolve(work, owner[1]!);
    const members = paths.get(path);
    if (!members?.has(owner[2]!)) return false;
    selected.add(JSON.stringify([path, owner[2]]));
  }
  // Cross references must point to a member with a retained input section
  for (const line of map.slice(end + marker.length).split("\n")) {
    const reference = /(?:^|\s)(\S+)\(([^()\s]+)\)\s*$/.exec(line);
    if (reference && !selected.has(JSON.stringify([resolve(work, reference[1]!), reference[2]]))) return false;
  }
  return true;
}
