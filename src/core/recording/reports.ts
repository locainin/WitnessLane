// Validates detector report identity and retained evidence
// Binds source frames and diagnostics to their recorded inputs

import { sha256, TraceError, type TraceBundle } from "../trace";
import { lineOffsets } from "../trace/location";
import { parseTsanReport } from "../evidence/tsan-report";
import type { detectorSourceResolver } from "../evidence/detector-source-files";
import { linkedWaitDigest, parseNativeWaitReport } from "../wait/native/analysis";
import type { DetectorFrame, DetectorReport, RawCaptureChannels, RecordedOutput } from "./native";

type SourceLines = { text: string; lines: number[] };

function checkFrameRange(range: NonNullable<DetectorFrame["range"]>, line: number, source: SourceLines): void {
  const { start, end, startLine, endLine } = range;
  const reportedStart = source.lines[line - 1];
  const reportedEnd = source.lines[line] === undefined ? source.text.length : source.lines[line]! - 1;
  // Full-line boundaries are derived from the recorded text, including UTF-16 offsets
  if (start !== reportedStart || end !== reportedEnd || startLine !== line || endLine !== line) {
    throw new TraceError("Invalid detector source range");
  }
}

function checkFrame(frame: DetectorFrame, files: Map<string, string>, sources: Map<string, SourceLines>): void {
  const { sourceId, range, file, line } = frame;
  if (sourceId === null && range === null) return;
  if (sourceId === null || range === null || file === null || line === null || files.get(file) !== sourceId) {
    throw new TraceError("Invalid detector source reference");
  }
  const source = sources.get(sourceId);
  if (source === undefined) throw new TraceError("Invalid detector source reference");
  checkFrameRange(range, line, source);
}

function claimDiagnostic(raw: string, text: string, claimed: Set<number>, channel: string): void {
  // One captured occurrence can support only one report
  let offset = text.indexOf(raw);
  while (offset !== -1 && claimed.has(offset)) offset = text.indexOf(raw, offset + raw.length);
  if (offset < 0) throw new TraceError(`Detector report has no distinct occurrence in captured ${channel}`);
  claimed.add(offset);
}

async function checkRace(report: Extract<DetectorReport, { kind: "data-race" }>,
  files: Map<string, string>, sources: Map<string, SourceLines>, resolver: ReturnType<typeof detectorSourceResolver>): Promise<void> {
  const parsed = parseTsanReport(report.raw);
  const expected = parsed && await Promise.all(parsed.accesses.map(async (access) => ({ ...access,
    frames: await Promise.all(access.frames.map(async (frame) => ({ ...frame,
      file: resolver.redacted ? (await resolver.resolve(frame.file))?.file ?? null : frame.file }))),
  })));
  // The reported fields must come from the diagnostic, not the imported summary
  const recorded = report.accesses.map(({ id, mode, size, address, atomic, threadId, nativeThreadId, frames }) => ({
    id, mode, size, address, atomic, threadId, nativeThreadId,
    frames: frames.map(({ function: name, file, line, column }) => ({ function: name, file, line, column })),
  }));
  if (!expected || !report.accesses.some((item) => item.mode === "write") || JSON.stringify(recorded) !== JSON.stringify(expected)) {
    throw new TraceError("Detector report does not match its evidence");
  }
  for (const item of report.accesses) for (const frame of item.frames) checkFrame(frame, files, sources);
}

export async function checkReports(reports: DetectorReport[], timeline: TraceBundle, files: Map<string, string>,
  resolver: ReturnType<typeof detectorSourceResolver>,
  output: RecordedOutput, channels?: RawCaptureChannels): Promise<void> {
  const ids = new Set<string>();
  const diagnostics = new Set<number>();
  const sources = new Map(timeline.sources.map((source) => [source.id, { text: source.text, lines: lineOffsets(source.text) }]));
  const sites = new Set(timeline.siteMap.map((site) => site.id));
  for (const report of reports) {
    if (ids.has(report.id) || report.runId !== timeline.runId || await sha256(report.raw) !== report.sha256) {
      throw new TraceError("Invalid detector report identity or hash");
    }
    ids.add(report.id);
    if (report.kind === "active-wait-cycle") {
      // A linked cycle must name the complete retained journal
      const digest = linkedWaitDigest(report.raw);
      if (digest && (!channels || channels.native.truncated || await sha256(channels.native.text) !== digest)) {
        throw new TraceError("Observed wait cycle has an incomplete or mismatched native journal");
      }
      const cycle = parseNativeWaitReport(report.raw, sites, channels?.native.text);
      if (!cycle || cycle.edges.some((edge) => String(edge.pid) !== timeline.process.nativeId)) {
        throw new TraceError("Invalid observed wait cycle");
      }
      continue;
    }
    await checkRace(report, files, sources, resolver);
    claimDiagnostic(report.raw, channels?.tsan?.text ?? output.stderr, diagnostics, channels?.tsan ? "detector channel" : "stderr");
  }
}
