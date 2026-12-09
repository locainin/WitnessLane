import { validateTrace, type TraceBundle, type TraceEvent, sha256 } from "../../../src/core/trace";
import { emptyNativeFixture, raceNativeFixture, setFixtureCPreflight, setFixtureProcessV2, contextRecording, type RawNativeRow } from "./native";
import { CapturePlanError, maskUnit } from "../../../src/core/capture/units";
import { readFile } from "node:fs/promises";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import { tsanReports } from "../../../tools/capture/generic/tsan";

// Build recorded event fixtures
// Provide source and timeline helpers for tests
// Validate fixture identity through the trace model

export const sourceText = "a\nb\nc\nd\n";
const sourceHash = "cf2c7f63055d2e84af6e3f01ac1bb7fce598d20cf213fab2b56b8e8047b46ced";
export const range = (start: number, line: number) => ({ start, end: start + 1, startLine: line, endLine: line });

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function readFixtureData<T = TraceBundle>(path: string | URL): Promise<T> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as { evidence?: { data?: T } } & T;
  return parsed.evidence?.data ?? parsed;
}

export async function readFixtureTrace(path: string | URL) {
  return validateTrace(JSON.stringify(await readFixtureData(path)));
}

export function event(id: string, threadId: string, sequence: string, timestampNs: string, kind: TraceEvent["kind"], siteId: string | null, callId: string | null, extra: Partial<TraceEvent> = {}): TraceEvent {
  return { id, runId: "run", threadId, sequence, timestampNs, kind, siteId, callId, resourceInstanceId: null, joinedThreadId: null, value: null, expected: null, passed: null, status: null, ...extra };
}

export async function fixture(): Promise<TraceBundle> {
  const siteMap: TraceBundle["siteMap"] = [
    { id: "s1", sourceId: "source", range: range(0, 1), original: null, language: "c", label: "main", callableId: "main", resourceId: null },
    { id: "s2", sourceId: "source", range: range(2, 2), original: null, language: "rust", label: "worker", callableId: "worker", resourceId: "counter" },
    { id: "s3", sourceId: "source", range: range(4, 3), original: null, language: "c", label: "callback", callableId: "callback", resourceId: null },
    { id: "s4", sourceId: "source", range: range(6, 4), original: null, language: "c", label: "check", callableId: "main", resourceId: "counter" },
  ];
  return {
    schemaVersion: 1,
    origin: "test-fixture",
    runId: "run",
    process: { id: "process", nativeId: "9007199254740995" },
    recorder: { name: "fixture", version: "1" },
    toolchain: "test",
    instrumentation: { name: "fixture", version: "1", siteMapHash: await digest(canonical(siteMap)) },
    coverage: { eventKinds: ["threadstart", "threadend", "scopeenter", "scopeexit", "scopeabort", "valueread", "valuewrite", "barrierarrive", "barrierleave", "check", "joincomplete", "captureend", "status"], notes: "Explicit test events" },
    sources: [{ id: "source", text: sourceText, sha256: sourceHash }],
    siteMap,
    callables: [
      { id: "main", name: "main", language: "c", sourceId: "source", range: range(0, 1) },
      { id: "worker", name: "worker", language: "rust", sourceId: "source", range: range(2, 2) },
      { id: "callback", name: "callback", language: "c", sourceId: "source", range: range(4, 3) },
    ],
    resources: [{ id: "counter", name: "counter", sourceId: "source", range: range(6, 4) }],
    threads: [{ id: "t1", nativeId: "9007199254740993" }, { id: "t2", nativeId: "9007199254740994" }],
    resourceInstances: [{ id: "r1", resourceId: "counter", address: "18446744073709551615" }],
    calls: [
      { id: "c0", callableId: "main", threadId: "t1", parentId: null },
      { id: "c1", callableId: "worker", threadId: "t1", parentId: "c0" },
      { id: "c2", callableId: "callback", threadId: "t1", parentId: "c1" },
      { id: "c3", callableId: "worker", threadId: "t2", parentId: null },
    ],
    events: [
      event("e1", "t1", "1", "100", "scopeenter", "s1", "c0"),
      event("e2", "t1", "2", "300", "scopeenter", "s2", "c1"),
      event("e3", "t2", "1", "50", "scopeenter", "s2", "c3"),
      event("e4", "t2", "2", "110", "valueread", "s2", "c3", { resourceInstanceId: "r1", value: "9007199254740993" }),
      event("e5", "t1", "3", "90", "valueread", "s2", "c1", { resourceInstanceId: "r1", value: "9007199254740993" }),
      event("e6", "t1", "4", "400", "scopeenter", "s3", "c2"),
      event("e7", "t1", "5", "500", "scopeexit", "s3", "c2"),
      event("e8", "t1", "6", "600", "scopeexit", "s2", "c1"),
      event("e9", "t2", "3", "700", "valuewrite", "s2", "c3", { resourceInstanceId: "r1", value: "9007199254740994" }),
      event("e10", "t1", "7", "800", "check", "s4", "c0", { resourceInstanceId: "r1", value: "1", expected: "2", passed: false }),
      event("e11", "t1", "8", "900", "scopeexit", "s1", "c0"),
      event("e12", "t2", "4", "910", "scopeexit", "s2", "c3"),
    ],
    relations: [{ beforeId: "e5", afterId: "e4", kind: "order" }],
    supervisor: { termination: "exited", code: "1", completeness: "complete", reason: null },
  };
}

export const open = (bundle: TraceBundle) => validateTrace(JSON.stringify(bundle));

export async function unmatchedReturnFixture(): Promise<TraceBundle> {
  const bundle = await fixture();
  bundle.supervisor.completeness = "incomplete";
  bundle.calls.push({ id: "orphan", callableId: "callback", threadId: "t1", parentId: null });
  for (const item of bundle.events) {
    if (item.threadId === "t1" && BigInt(item.sequence) >= 3n) item.sequence = (BigInt(item.sequence) + 1n).toString();
  }
  bundle.events.push(event("orphan-return", "t1", "3", "305", "scopeexit", "s3", "orphan"));
  return bundle;
}

export async function completeFixture(): Promise<TraceBundle> {
  const bundle = await fixture();
  for (const item of bundle.events) item.sequence = (BigInt(item.sequence) + 1n).toString();
  bundle.events.push(event("start1", "t1", "1", "0", "threadstart", null, null));
  bundle.events.push(event("start2", "t2", "1", "0", "threadstart", null, null));
  bundle.events.push(event("end1", "t1", "10", "1000", "threadend", null, null));
  bundle.events.push(event("end2", "t2", "6", "1010", "threadend", null, null));
  return bundle;
}

// Wraps older test timelines in the current evidence envelope
// Leaves current envelopes and malformed inputs unchanged
// Keeps original sample payloads available to validator tests

export function recordingJson(input: unknown): string {
  let value = input;
  if (input && typeof input === "object" && "schemaVersion" in input) {
    if (input.schemaVersion === 1) value = { schemaVersion: 3, evidence: { kind: "timeline", data: input } };
  }
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error("Recording fixture is not JSON");
  return text;
}

// Builds two independent recordings for companion import and presentation tests
// Keeps the detector run and its report identity separate from the native run


export async function companionFixture() {
  const primary = { ...await emptyNativeFixture(), observationProfile: "observe" };
  const { bundle, report } = await raceNativeFixture();
  // The synthetic companion uses hypothetical v2 proof to exercise assessed reports
  const pass = { id: "compiler-pass-cpp", text: "pass", sha256: await sha256("pass") };
  const bridge = { id: "compiler-probe-c", text: "bridge", sha256: await sha256("bridge") };
  bundle.timeline.sources.push(pass, bridge);
  const runId = "c3d57504-402a-4544-82ef-6ddd50acefe0";
  // Update every recorded reference to the second execution together
  const recording = JSON.parse(JSON.stringify({ ...bundle, observationProfile: "observe-tsan",
    compilerObserver: { llvm: "23.1.5", passSha256: pass.sha256, bridgeSha256: bridge.sha256 },
    compilerInventory: { sites: [], skipped: [] },
    rawChannels: { events: { text: "", truncated: false }, native: { text: "", truncated: false },
      tsan: { text: report.raw, truncated: false } } }).replaceAll(bundle.timeline.runId, runId));
  recording.timeline.supervisor.code = "66";
  await setFixtureCPreflight(recording);
  await setFixtureProcessV2(recording);
  return { recordingFormat: 1, primary, companion: { status: "reported", runId, recording } };
}

// Builds two rejected unlocks with shared per-thread observation order
// Keeps their exact journal positions separate from adjacent replay events


export async function journalFindingRecording() {
  const { bundle, channels, trace } = await contextRecording();
  for (const event of bundle.events) if (event.kind === "check") { event.passed = true; event.value = event.expected; }
  const existing: RawNativeRow[] = channels.native.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
  const created = existing.find((row) => row.kind === "lock-created")!;
  const common = { pid: "77", status: "0", lockId: "1", address: "512", size: "40", site: "s1" };
  const journal = [
    { ...created, mode: "pthread-errorcheck" },
    { ...common, tid: "1", seq: "2", observationOrder: "2", kind: "lock-request" },
    { ...common, tid: "1", seq: "3", observationOrder: "3", kind: "lock-acquired" },
    { ...common, tid: "2", seq: "1", observationOrder: "2", kind: "lock-release-start" },
    { ...common, tid: "2", seq: "2", observationOrder: "3", kind: "lock-release-failed", status: "1" },
    { ...common, tid: "2", seq: "3", observationOrder: "5", kind: "lock-release-start" },
    { ...common, tid: "2", seq: "4", observationOrder: "6", kind: "lock-release-failed", status: "1" },
  ];
  const rows: RawNativeRow[] = channels.events.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
  for (const row of rows) {
    if (row.kind === "check") row.value = "2";
    if (row.tid === "1") row.observationOrder = String(Number(row.seq) + 3);
    else row.observationOrder = ({ "1": "1", "2": "4", "3": "7", "4": "8" } as Record<string, string>)[row.seq!]!;
  }
  channels.events.text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  channels.native.text = journal.map((row) => JSON.stringify(row)).join("\n") + "\n";
  return { ...trace.envelope, timeline: bundle, rawChannels: channels };
}

// Extracts the marked foreign unit from archived specimen fixtures
// Keeps original source offsets when preparing historical spike tests
// Does not participate in ordinary capture planning


type Language = "c" | "rust";

function markerLines(lines: string[], startMarker: string, endMarker: string): [number, number] {
  const starts = lines.flatMap((line, index) => line === startMarker ? [index] : []);
  const ends = lines.flatMap((line, index) => line === endMarker ? [index] : []);
  if (starts.length !== 1 || ends.length !== 1 || starts[0]! >= ends[0]!) {
    throw new CapturePlanError(`Capture needs exactly one ${startMarker} and ${endMarker} region.`);
  }
  return [starts[0]!, ends[0]!];
}

function lineOffset(lines: string[], index: number): number {
  return lines.slice(0, index).reduce((length, line) => length + line.length + 1, 0);
}

// Extract the historical fixture carrier for spike tests
export function extractEmbeddedUnits(text: string, host: Language) {
  const startMarker = host === "c" ? "/* RUST" : "/* C";
  const endMarker = host === "c" ? "END RUST */" : "END C */";
  const lines = text.split("\n");
  const [start, end] = markerLines(lines, startMarker, endMarker);
  const markerOffset = lineOffset(lines, start);
  const endOffset = lineOffset(lines, end);
  const range = { start: markerOffset + startMarker.length + 1, end: endOffset };
  const extracted = maskUnit(text, range);
  return { units: host === "c" ? { c: text, rust: extracted } : { c: extracted, rust: text }, markerOffset, endOffset, markerLength: startMarker.length };
}

// Builds a synthetic external detector report over a retained Rust source snapshot
// Keeps the runtime-built C source outside the captured source-file inventory


export async function externalTsanFixture() {
  const bundle = JSON.parse(await readFile("tests/fixtures/recordings/native-findings/rust-data-race-recording.json", "utf8")) as NativeRecordingBundle;
  const rustFile = bundle.sourceFiles.find(({ sourceId }) => sourceId === "rust")?.file;
  const cFile = bundle.sourceFiles.find(({ sourceId }) => sourceId === "c")?.file;
  if (!rustFile || !cFile || !bundle.rawChannels) throw new Error("Expected retained source and observation channels");
  // The external path has the same basename as the captured C source
  const externalFile = "/runtime-build/source.c";
  const raw = `WARNING: ThreadSanitizer: data race (pid=131)
  Write of size 4 at 0x1234 by thread T1:
    #0 external_write ${externalFile}:17:9 (libruntime.so+0x123)
    #1 driver::worker ${rustFile}:26:22 (driver+0x456)

  Previous read of size 4 at 0x1234 by thread T2:
    #0 external_read ${externalFile}:28:7 (libruntime.so+0x789)
    #1 runtime_start /runtime-build/runner.c:11:3 (libruntime.so+0xabc)

  Thread T1 (tid=132, running) created by main thread at:
  Thread T2 (tid=133, running) created by main thread at:
SUMMARY: ThreadSanitizer: data race ${externalFile}:17:9 in external_write
`;
  bundle.reports = await tsanReports(raw, bundle.timeline.runId, "synthetic-test", bundle.timeline.sources, bundle.sourceFiles);
  bundle.rawChannels.tsan = { text: raw, truncated: false };
  bundle.output.stderr = "";
  // Hypothetical v2 proof keeps this synthetic test focused on external frames
  const pass = { id: "compiler-pass-cpp", text: "pass", sha256: await sha256("pass") };
  const bridge = { id: "compiler-probe-c", text: "bridge", sha256: await sha256("bridge") };
  bundle.timeline.sources.push(pass, bridge);
  bundle.compilerObserver = { llvm: "23.1.5", passSha256: pass.sha256, bridgeSha256: bridge.sha256 };
  bundle.compilerInventory = { sites: [], skipped: [] };
  await setFixtureCPreflight(bundle);
  await setFixtureProcessV2(bundle);
  return { bundle, raw, externalFile, rustFile, cFile };
}
