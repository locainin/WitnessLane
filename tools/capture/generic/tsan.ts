// Parses ThreadSanitizer reports and bounds retained diagnostic output

import { lineOffsets } from "../../../src/core/trace/location";
import { sha256, type TraceBundle } from "../../../src/core/trace";
import { maxDetectorReports, parseTsanReport, splitTsanReports, type ParsedTsanFrame } from "../../../src/core/evidence/tsan-report";
import { detectorSourceResolver } from "../../../src/core/evidence/detector-source-files";
import type { DetectorFrame, DetectorReport, NativeRecordingBundle } from "../../../src/core/recording/native";
import { constants } from "node:fs";
import { open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { outputText } from "../io/native-output";

async function sourceFrame(frame: ParsedTsanFrame, resolver: ReturnType<typeof detectorSourceResolver>,
  sources: Map<string, string>): Promise<DetectorFrame> {
  const resolved = await resolver.resolve(frame.file);
  const sourceId = resolved?.sourceId;
  const text = sourceId === undefined ? undefined : sources.get(sourceId);
  const normalized = { ...frame, file: resolver.redacted ? resolved?.file ?? null : frame.file };
  if (text === undefined || sourceId === undefined || frame.line === null) return { ...normalized, sourceId: null, range: null };
  const lines = lineOffsets(text);
  const start = lines[frame.line - 1];
  if (start === undefined) return { ...normalized, sourceId: null, range: null };
  const end = lines[frame.line] === undefined ? text.length : lines[frame.line]! - 1;
  // Debug columns can count bytes, while the viewer's ranges count UTF-16 units
  return { ...normalized, sourceId, range: { start, end, startLine: frame.line, endLine: frame.line } };
}

type RaceReport = Extract<DetectorReport, { kind: "data-race" }>;

export async function tsanReports(stderr: string, runId: string, version: string, sources: TraceBundle["sources"], sourceFiles: NativeRecordingBundle["sourceFiles"]): Promise<RaceReport[]> {
  const resolver = detectorSourceResolver(sourceFiles);
  const texts = new Map(sources.map((source) => [source.id, source.text]));
  const reports: RaceReport[] = [];
  for (const raw of splitTsanReports(stderr)) {
    const parsed = parseTsanReport(raw);
    if (!parsed) continue;
    reports.push({ id: `report-tsan-${reports.length + 1}`, runId, kind: "data-race", producer: "ThreadSanitizer",
      producerVersion: version.slice(0, 128), raw, sha256: await sha256(raw),
      accesses: await Promise.all(parsed.accesses.map(async (access) => ({ ...access,
        frames: await Promise.all(access.frames.map((frame) => sourceFrame(frame, resolver, texts))) }))),
    });
    if (reports.length === maxDetectorReports) break;
  }
  return reports;
}

const byteLimit = 65_536;
const entryLimit = 128;

async function readLog(path: string, limit: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  // Never follow a target-created link or wait for a target-created pipe
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Invalid sanitizer log");
    const bytes = Buffer.alloc(limit + 1);
    let used = 0;
    while (used < bytes.length) {
      const part = await file.read(bytes, used, bytes.length - used, used);
      if (part.bytesRead === 0) break;
      used += part.bytesRead;
    }
    return { bytes: bytes.subarray(0, Math.min(used, limit)), truncated: used > limit };
  } finally { await file.close(); }
}

export async function collectTsanOutput(directory: string, pid: string | null): Promise<{ text: string; truncated: boolean }> {
  let target: string | null = null;
  let truncated = false;
  try {
    let scanned = 0;
    for await (const entry of await opendir(directory)) {
      if (++scanned > entryLimit) { truncated = true; break; }
      if (!entry.name.startsWith("report.")) continue;
      if (pid !== null && entry.name === `report.${pid}` && /^report\.[1-9][0-9]{0,9}$/.test(entry.name)) target = entry.name;
      else truncated = true;
    }
  } catch { truncated = true; }

  // Logs from different processes must never form one detector report
  if (target === null) return { text: "", truncated };
  try {
    const part = await readLog(join(directory, target), byteLimit);
    const decoded = outputText(part.bytes, byteLimit);
    return { text: decoded.text, truncated: truncated || part.truncated || decoded.truncated };
  } catch { return { text: "", truncated: true }; }
}
