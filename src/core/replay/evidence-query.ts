// Queries recorded memory ranges and detector evidence
// Matches reported accesses to compatible event candidates
// Preserves unresolved occurrence and object lifetime information

import type { TraceBundle, TraceEvent, ValidatedTrace } from "../trace";
import type { DetectorAccess, DetectorFrame, DetectorReport, RecordedSourceMap } from "../recording/native";
import { traceIndex } from "../trace/indexing";
import { lineAt, lineOffsets } from "../trace/location";
import { isMemoryAccess } from "../trace/memory-access";

type RaceReport = Extract<DetectorReport, { kind: "data-race" }>;
export interface AddressSpan { readonly start: string; readonly endExclusive: string }

function span(start: bigint, end: bigint): AddressSpan {
  return { start: `0x${start.toString(16)}`, endExclusive: `0x${end.toString(16)}` };
}

export function raceNeighborhood(report: RaceReport) {
  const [first, ...rest] = report.accesses;
  if (!first) throw new RangeError("Missing detector accesses");
  let start = BigInt(first.address);
  let end = start + BigInt(first.size);
  for (const access of rest) {
    const lower = BigInt(access.address);
    const upper = lower + BigInt(access.size);
    if (lower > start) start = lower;
    if (upper < end) end = upper;
  }
  // The report identifies a conflicting range, but does not identify a trace occurrence
  return { overlap: start < end ? span(start, end) : null, accesses: report.accesses, occurrence: "unresolved" as const };
}

export type ReportAccessCorrelation =
  | { kind: "candidates"; events: TraceEvent[] }
  | { kind: "no-match" }
  | { kind: "unavailable"; reason: string };

export function correlateReportedAccess(trace: ValidatedTrace, reportRunId: string, access: DetectorAccess,
  maps?: readonly RecordedSourceMap[]): ReportAccessCorrelation {
  const { bundle } = trace;
  if (reportRunId !== bundle.runId) return { kind: "unavailable", reason: "The report belongs to another run." };
  const threads = bundle.threads.filter((thread) => thread.nativeId === access.nativeThreadId);
  if (threads.length !== 1) return { kind: "unavailable", reason: "The detector thread has no unique recorded thread identity." };
  const frame = access.frames[0];
  if (!frame?.sourceId || !frame.range) return { kind: "unavailable", reason: "The reported access has no mapped source site." };
  const authored = authoredFrame(bundle, frame, maps);
  const sameLine = (site: Pick<TraceBundle["siteMap"][number], "sourceId" | "range">, reported: DetectorFrame) =>
    reported.sourceId === site.sourceId && reported.range !== null &&
    site.range.startLine <= reported.range.startLine && reported.range.startLine <= site.range.endLine;
  const index = traceIndex(trace);
  const kind = access.mode === "read" ? "valueread" : "valuewrite";
  const address = BigInt(access.address);
  const candidates: TraceEvent[] = [];
  let observedSite = false;
  for (const event of index.eventsByThread.get(threads[0]!.id) ?? []) {
    const memory = event.memory;
    // Compare-exchange observes a value and writes only on success
    const compareMatch = event.kind === "atomiccompareexchange" && access.atomic &&
      (access.mode === "read" || event.atomic?.success === true);
    const rmwMatch = event.kind === "atomicrmw" && access.atomic;
    if ((event.kind !== kind && !compareMatch && !rmwMatch) || memory?.widthBytes !== access.size) continue;
    const site = index.sitesById.get(event.siteId!);
    if (!site || !(sameLine(site, frame) || (site.original && sameLine(site.original, authored)))) continue;
    const callable = index.callablesById.get(site.callableId ?? "");
    if (frame.function && callable && frame.function !== callable.name && !frame.function.endsWith(`::${callable.name}`)) continue;
    if (memory.atomicity && memory.atomicity !== "unknown" && (memory.atomicity === "atomic") !== access.atomic) continue;
    observedSite = true;
    if (BigInt(memory.address) === address) candidates.push(event);
  }
  // TSan does not provide an observer occurrence ID, even when only one candidate survived
  if (candidates.length) return { kind: "candidates", events: candidates };
  if (observedSite && bundle.coverage.memory?.status === "enabled" && !trace.hasRepresentedEvidenceLoss) {
    return { kind: "no-match" };
  }
  return { kind: "unavailable", reason: "The recording lacks sufficient native access coverage at the reported site." };
}

export function memoryObservation(event: Readonly<TraceEvent>) {
  if (event.kind === "pointervalue") {
    const address = event.value === null ? null : `0x${BigInt(event.value).toString(16)}`;
    return { kind: "pointer" as const, address, instanceId: event.resourceInstanceId };
  }
  if (!isMemoryAccess(event)) return null;
  const memory = event.memory;
  return {
    kind: event.kind === "valueread" ? "read" as const : event.kind === "valuewrite" ? "write" as const : "atomic" as const,
    value: event.value,
    span: memory ? span(BigInt(memory.address), BigInt(memory.address) + BigInt(memory.widthBytes)) : null,
    instanceId: event.resourceInstanceId,
  };
}

export function addressRangeForObservation(event: Readonly<TraceEvent>): AddressSpan | null {
  const observed = memoryObservation(event);
  if (!observed) return null;
  if (observed.kind !== "pointer") return observed.span;
  if (observed.address === null) return null;
  const address = BigInt(observed.address);
  return address === 0n ? null : span(address, address + 1n);
}

export function memorySpanMatcher(range: AddressSpan): (event: Readonly<TraceEvent>) => boolean {
  const start = BigInt(range.start);
  const end = BigInt(range.endExclusive);
  if (start < 0n || end <= start || end > 1n << 64n) throw new RangeError("Invalid memory range");
  return (event) => {
    if (event.kind === "pointervalue" && event.value !== null) {
      const pointer = BigInt(event.value);
      return pointer !== 0n && start <= pointer && pointer < end;
    }
    if (!event.memory) return false;
    const address = BigInt(event.memory.address);
    return address < end && start < address + BigInt(event.memory.widthBytes);
  };
}

export function authoredFrame(trace: Pick<TraceBundle, "sources">, frame: DetectorFrame,
  maps?: readonly RecordedSourceMap[]): DetectorFrame {
  if (!frame.sourceId || !frame.range || frame.sourceId === "original") return frame;
  const generated = trace.sources.find((source) => source.id === frame.sourceId)?.text;
  const original = trace.sources.find((source) => source.id === "original")?.text;
  if (generated === undefined || original === undefined) return frame;
  const { start, end } = frame.range;
  const map = maps?.find((item) => item.sourceId === frame.sourceId);
  if (map) {
    // An edited or partial line remains linked to the exact compiled source
    const span = map.spans.find((item) => item.generatedStart <= start && end <= item.generatedStart + item.length);
    if (!span || !generated.slice(start, end).trim()) return frame;
    const authoredStart = span.originalStart + (start - span.generatedStart);
    const authoredEnd = authoredStart + end - start;
    const lines = lineOffsets(original);
    const line = lineAt(lines, authoredStart);
    const lineEnd = lines[line] === undefined ? original.length : lines[line]! - 1;
    if (lines[line - 1] !== authoredStart || lineEnd !== authoredEnd) return frame;
    return { ...frame, sourceId: "original", range: { start: authoredStart, end: authoredEnd, startLine: line, endLine: line } };
  }
  if (generated.length !== original.length) return frame;
  // A source unit may replace unused text with spaces while retaining every authored offset
  for (let offset = 0; offset < original.length; offset++) {
    if (generated[offset] === original[offset]) continue;
    if (generated[offset] !== " " || original[offset] === "\n" || original[offset] === "\r") return frame;
  }
  if (generated.slice(start, end) !== original.slice(start, end)) return frame;
  return { ...frame, sourceId: "original" };
}
