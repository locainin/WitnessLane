// Parses retained ThreadSanitizer race diagnostics
// Extracts reported accesses and their source frames
// Requires a coherent report before exposing a finding

import { utf8ByteLength } from "../trace/primitives";

// Detector text is evidence, so an incomplete diagnostic cannot become a finding
export interface ParsedTsanFrame {
  function: string | null;
  file: string | null;
  line: number | null;
  column: number | null;
}

export interface ParsedTsanAccess {
  id: string;
  mode: "read" | "write";
  size: number;
  address: string;
  atomic: boolean;
  threadId: string | null;
  nativeThreadId: string | null;
  frames: ParsedTsanFrame[];
}

export interface ParsedTsanReport { accesses: ParsedTsanAccess[] }

const warning = /^WARNING: ThreadSanitizer: data race(?:\s|$)/;
const summary = /^SUMMARY: ThreadSanitizer: data race(?:\s|$)/;
const accessHeader = /^\s*(?:Previous\s+)?(Atomic\s+)?(read|write) of size ([0-9]+) at (0x[0-9a-f]{1,16}) by (?:thread (T[0-9]+)|main thread)(?:\s|:|\()/i;
const maxReportBytes = 262_144;
export const maxDetectorReports = 64;

function positive(text: string | undefined): number | null {
  if (text === undefined) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseFrame(text: string): ParsedTsanFrame | null {
  const indexed = /^\s*#[0-9]+\s+(.+)$/.exec(text);
  if (!indexed) return null;
  const body = indexed[1]!.replace(/^0x[0-9a-f]+\s+in\s+/i, "").split(" (")[0]!;
  // Scan from the last whitespace in O(n) to avoid regex backtracking on space-filled lines
  const trimmed = body.trimEnd();
  let split = trimmed.length - 1;
  while (split >= 0 && !/\s/.test(trimmed[split]!)) split -= 1;
  if (split >= 0) {
    const trailing = trimmed.slice(split + 1);
    const loc = /^(.+?):([0-9]+)(?::([0-9]+))?$/.exec(trailing);
    if (loc) {
      const fn = trimmed.slice(0, split).trimEnd();
      return {
        function: fn === "<null>" ? null : fn,
        file: loc[1]!,
        line: positive(loc[2]),
        column: positive(loc[3]),
      };
    }
  }
  const name = body.replace(/\s+<null>$/, "");
  return { function: name === "<null>" ? null : name, file: null, line: null, column: null };
}

function nativeThreads(raw: string): Map<string, string> {
  const ids = new Map<string, string>();
  const pid = /WARNING: ThreadSanitizer: data race \(pid=([0-9]+)\)/.exec(raw)?.[1];
  if (pid) ids.set("main", pid);
  for (const match of raw.matchAll(/^\s*Thread (T[0-9]+) \(tid=([0-9]+),/gm)) ids.set(match[1]!, match[2]!);
  return ids;
}

function newAccess(match: RegExpExecArray, count: number, threads: Map<string, string>): ParsedTsanAccess | null {
  const size = positive(match[3]);
  if (size === null || size > 1_073_741_824 || count >= 64) return null;
  const address = BigInt(match[4]!);
  if (address + BigInt(size) > 1n << 64n) return null;
  const threadId = match[5] ?? "main";
  return { id: `access-${count + 1}`, mode: match[2]!.toLowerCase() as "read" | "write", size,
    address: `0x${address.toString(16)}`, atomic: match[1] !== undefined,
    threadId, nativeThreadId: threads.get(threadId) ?? null, frames: [] };
}

function parseAccesses(lines: string[], threads: Map<string, string>): ParsedTsanAccess[] | null {
  const accesses: ParsedTsanAccess[] = [];
  let current: ParsedTsanAccess | null = null;
  for (const line of lines) {
    const header = accessHeader.exec(line);
    if (header) {
      current = newAccess(header, accesses.length, threads);
      if (!current) return null;
      accesses.push(current);
    } else if (current) {
      const frame = parseFrame(line);
      if (!frame) current = null;
      else if (current.frames.length >= 64) return null;
      else current.frames.push(frame);
    }
  }
  return accesses;
}

export function parseTsanReport(raw: string): ParsedTsanReport | null {
  if (raw.length > maxReportBytes || utf8ByteLength(raw) > maxReportBytes) return null;
  const lines = raw.split(/\r?\n/);
  if (lines.filter((line) => warning.test(line)).length !== 1 || lines.filter((line) => summary.test(line)).length !== 1) return null;
  const start = lines.findIndex((line) => warning.test(line));
  const end = lines.findIndex((line) => summary.test(line));
  if (end <= start) return null;
  const accesses = parseAccesses(lines.slice(start + 1, end), nativeThreads(raw));
  return accesses && coherentPair(accesses) ? { accesses } : null;
}

function coherentPair(accesses: ParsedTsanAccess[]): boolean {
  if (accesses.length !== 2) return false;
  const [left, right] = accesses as [ParsedTsanAccess, ParsedTsanAccess];
  if ((left.mode === "read" && right.mode === "read") || (left.atomic && right.atomic)) return false;
  if (left.threadId !== null && left.threadId === right.threadId) return false;
  const first = BigInt(left.address);
  const second = BigInt(right.address);
  return first < second + BigInt(right.size) && second < first + BigInt(left.size);
}

// Native stderr can contain several complete reports and unrelated program output
export function splitTsanReports(stderr: string): string[] {
  const reports: string[] = [];
  let start: number | null = null;
  for (const match of stderr.matchAll(/[^\n]*(?:\n|$)/g)) {
    const line = match[0];
    if (warning.test(line)) start = match.index;
    if (start !== null && summary.test(line)) {
      reports.push(stderr.slice(start, match.index + line.length));
      start = null;
    }
  }
  return reports;
}

// A warning can remain in the source channel even when extraction rejects or caps its report
export function incompleteTsanCoverage(text: string, truncated: boolean, retainedReports: number): boolean {
  if (truncated || text.includes("FATAL: ThreadSanitizer")) return true;
  let warnings = 0;
  for (const _ of text.matchAll(/WARNING: ThreadSanitizer/g)) if (++warnings > retainedReports) return true;
  return false;
}
