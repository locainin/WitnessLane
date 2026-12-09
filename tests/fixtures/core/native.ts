import type { NativeRecordingBundle, DetectorReport, RawCaptureChannels } from "../../../src/core/recording/native";
import { recordedBuildReceipt, type RecordedBuildUnitInput, type RecordedBuildAuxiliaryUnitInput, recordedBuildCoversUnits } from "../../../src/core/recording/build-receipt";
import { canonicalJson, sha256, type TraceBundle } from "../../../src/core/trace";
import type { BuildProofV2 } from "../../../src/core/recording/build-proof-v2";
import { fixture, open, readFixtureTrace } from "./trace";
import { qualifiedMutexInit } from "./mutex";

// Describes known fields in mutable raw native test records

export interface RawNativeRow extends Record<string, string> {
  pid?: string;
  tid?: string;
  seq?: string;
  observationOrder?: string;
  kind?: string;
  site?: string;
  value?: string;
  extra?: string;
  ns?: string;
  scope?: string;
  parent?: string;
  lockId?: string;
  address?: string;
  size?: string;
  status?: string;
  mode?: string;
  handoff?: string;
  releaseToken?: string;
  predecessorToken?: string;
  threadToken?: string;
  targetTid?: string;
  parentTid?: string;
  unowned?: string;
  libcThreadProvider?: string;
  cThreadCustodyProvider?: string;
}

// Adds a source-bound preflight receipt to a C qualification fixture


export async function setFixtureCPreflight(recording: NativeRecordingBundle): Promise<void> {
  const original = recording.timeline.sources.find(({ id }) => id === "original");
  if (!original) throw new Error("Expected original source");
  recording.timeline.sources = recording.timeline.sources.filter(({ id }) => id !== "c-original");
  recording.timeline.sources.push({ ...original, id: "c-original" });
  recording.cPreflight = { version: 1, sourceSha256: original.sha256, compilerSha256: "1".repeat(64),
    invocationSha256: "2".repeat(64), dependenciesSha256: "3".repeat(64), baselineSha256: "4".repeat(64),
    sourceRange: { start: 0, end: original.text.length }, nakedSymbols: [], protectedFunctions: [] };
  await setFixtureBuildReceipt(recording);
}

async function setFixtureBuildReceipt(recording: NativeRecordingBundle): Promise<void> {
  // This receipt models internal consistency, not independent build verification
  const root = "/fixture/build";
  const hasC = recording.timeline.sources.some(({ id }) => id === "c");
  const hasRust = recording.timeline.sources.some(({ id }) => id === "rust");
  const audit = { scope: "directly-supervised" as const, runId: recording.timeline.runId, commands: [
    ...(hasC ? [{ phase: "build" as const, argv: ["clang", "-S", "-emit-llvm", `${root}/source.c`, "-o", `${root}/c.ll`] }] : []),
    ...(hasRust ? [{ phase: "build" as const, argv: ["rustc", "--emit", "llvm-ir", `${root}/source.rs`, "-o", `${root}/rust.ll`] }] : []),
    { phase: "record" as const, argv: [`${root}/compiler-target`] },
  ] };
  const units = recording.timeline.sources.flatMap(({ id, sha256 }): RecordedBuildUnitInput[] => id === "c" || id === "rust" ? [{ language: id,
    sourceSha256: sha256, irSha256: (id === "c" ? "5" : "6").repeat(64), compilerSha256: (id === "c" ? "1" : "2").repeat(64) }] : [])
    .sort((a, b) => a.language < b.language ? -1 : a.language > b.language ? 1 : 0);
  const helpers = [
    ["barrier-probes", "lock-barriers", "lock-barriers"], ["lock-probes", "locks", "locks"],
    ["observer-bridge", "observer-bridge", "observer-bridge"], ["recorder", "witness", "recorder"],
    ["recorder-events", "witness-events", "witness-events"], ["thread-probes", "lock-threads", "lock-threads"],
    ["transport", "transport", "transport"],
  ] as const;
  const dependencies: Record<string, string> = {};
  const auxiliaryUnits: RecordedBuildAuxiliaryUnitInput[] = [];
  for (const [role, source, object] of helpers) {
    const index = audit.commands.length - 1;
    audit.commands.splice(index, 0,
      { phase: "build", argv: ["clang", "-S", "-emit-llvm", `${root}/${source}.c`, "-o", `${root}/${source}.ll`] },
      { phase: "build", argv: ["clang", "-c", "-x", "ir", `${root}/${source}.ll`, "-o", `${root}/${object}.o`] });
    dependencies[`${source}.c`] = "0".repeat(64);
    auxiliaryUnits.push({ role, sourceSha256: "0".repeat(64), irSha256: "5".repeat(64),
      objectSha256: (role === "observer-bridge" ? "b" : "6").repeat(64), archiveSha256: null, compilerSha256: "1".repeat(64),
      commandIndexes: [index, index + 1] });
  }
  if (hasRust) {
    const index = audit.commands.length - 1;
    audit.commands.splice(index, 0, { phase: "build", argv: ["rustc", "--crate-name", "witness_runtime", "--crate-type=rlib",
      `${root}/witness.rs`, "--emit", "link,llvm-ir", "--out-dir", root] });
    dependencies["witness.rs"] = "0".repeat(64);
    auxiliaryUnits.push({ role: "rust-runtime", sourceSha256: "0".repeat(64), irSha256: "5".repeat(64), objectSha256: null,
      archiveSha256: "6".repeat(64), compilerSha256: "2".repeat(64), commandIndexes: [index] });
    auxiliaryUnits.sort((a, b) => a.role < b.role ? -1 : a.role > b.role ? 1 : 0);
  }
  const receipt = await recordedBuildReceipt(audit, root, dependencies,
    { clang: "1".repeat(64), rustc: "2".repeat(64), opt: "9".repeat(64), observerPlugin: "a".repeat(64), bridgeObject: "b".repeat(64),
      linker: "c".repeat(64), linkerWrapper: "d".repeat(64) },
    { units, auxiliaryUnits, toolVersions: { clang: "1".repeat(64), opt: "9".repeat(64), linker: "c".repeat(64),
        ...(hasRust ? { rustc: "2".repeat(64) } : {}) },
      environmentSha256: "7".repeat(64), linkInputs: [...auxiliaryUnits.map((item) => ({ role: item.role,
        sha256: item.role === "rust-runtime" ? item.archiveSha256! : item.objectSha256! })),
        ...(hasC ? [{ role: "c-object" as const, sha256: "8".repeat(64) }] : []),
        ...(hasRust ? [{ role: "rust-object" as const, sha256: "9".repeat(64) }] : [])],
      ...(recording.binarySha256 ? { executableSha256: recording.binarySha256 } : {}) });
  if (!receipt) throw new Error("Expected fixture build receipt");
  // The fixture models a claim; the producer does not mark a flat list complete
  receipt.completeness.auxiliaryUnits = true;
  receipt.completeness.environment = true;
  receipt.completeness.linkInputs = true;
  const { sha256: _old, ...body } = receipt;
  receipt.sha256 = await sha256(canonicalJson(body));
  recording.timeline.commandAudit = audit;
  recording.buildReceipt = receipt;
}

// Adds a hypothetical v2 compiler proof to synthetic qualification evidence


export async function setFixtureProcessV2(recording: NativeRecordingBundle): Promise<void> {
  if (!recording.compilerInventory || recording.timeline.origin !== "native-recording") throw new Error("Expected native compiler fixture");
  const languages = recording.timeline.sources.flatMap(({ id }): ("c" | "rust")[] => id === "c" || id === "rust" ? [id] : []);
  if (!languages.length) throw new Error("Expected a compiled fixture unit");
  delete recording.compilerInventory.processBoundaryProfiles;
  recording.compilerInventory.processBoundaryProfilesV2 = languages;
  recording.processBoundaryMarker = { version: 1, observed: false };
  recording.binarySha256 ??= "e".repeat(64);
  if (!recording.buildReceipt || recording.buildReceipt.version !== 2 ||
      !recordedBuildCoversUnits(recording.buildReceipt, languages) || recording.buildReceipt.executableSha256 !== recording.binarySha256 ||
      recording.buildReceipt.units.some((unit) => !recording.timeline.sources.some((source) => source.id === unit.language && source.sha256 === unit.sourceSha256))) {
    await setFixtureBuildReceipt(recording);
  }
  const receipt = recording.buildReceipt!;
  const observer = recording.compilerObserver;
  if (!observer) throw new Error("Expected compiler observer fixture");
  const preflight = recording.cPreflight;
  const sources = recording.timeline.sources.flatMap(({ id, sha256: hash }): BuildProofV2["manifest"]["sources"] =>
    id === "original" || id === "submitted" || id === "c-original" || id === "c" || id === "rust" ? [{ id, sha256: hash }] : [])
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const manifest = { version: 2 as const, runId: recording.timeline.runId, sources,
    c: preflight ? { source: preflight.sourceSha256, compiler: preflight.compilerSha256, invocation: preflight.invocationSha256,
      dependencies: preflight.dependenciesSha256, baseline: preflight.baselineSha256 } : null,
    cPreflight: preflight ? await sha256(canonicalJson(preflight)) : null,
    observer: { passSource: observer.passSha256, bridgeSource: observer.bridgeSha256, plugin: "a".repeat(64),
      bridgeObject: "b".repeat(64), inventory: await sha256(canonicalJson(recording.compilerInventory)),
      receipt: await sha256(canonicalJson(observer)) }, launch: "c".repeat(64), buildReceipt: receipt.sha256 };
  const container = { sha256: "d".repeat(64), bytes: 1024, entries: 10 };
  recording.buildProofV2 = { manifest, container };
  recording.captureResources = { memoryAvailableBytes: null, storageAvailableBytes: null, archiveBudgetBytes: 0,
    buildEvidenceBudgetBytes: container.bytes, buildEvidence: { ...container, manifest: await sha256(canonicalJson(manifest)), truncated: false } };
}

// Provides hypothetical proof for rendering and evaluator tests, not a native qualification
export async function addFixtureProcessProof(recording: NativeRecordingBundle): Promise<void> {
  const pass = { id: "compiler-pass-cpp", text: "pass", sha256: await sha256("pass") };
  const bridge = { id: "compiler-probe-c", text: "bridge", sha256: await sha256("bridge") };
  recording.timeline.sources.push(pass, bridge);
  recording.compilerObserver = { llvm: "23.1.5", passSha256: pass.sha256, bridgeSha256: bridge.sha256 };
  recording.compilerInventory ??= { sites: [], skipped: [] };
  if (recording.timeline.sources.some(({ id }) => id === "c")) await setFixtureCPreflight(recording);
  await setFixtureProcessV2(recording);
}

// Build native recording fixtures
// Load or adapt recorded evidence for browser tests
// Keep source identities and report channels together

export async function emptyNativeFixture(): Promise<{ schemaVersion: 3; timeline: TraceBundle; reports: DetectorReport[];
  sourceFiles: { file: string; sourceId: string }[]; output: { stdout: string; stderr: string; truncated: { stdout: boolean; stderr: boolean } } }> {
  const trace = await readFixtureTrace("tests/fixtures/recordings/c-host.json");
  return { schemaVersion: 3, timeline: structuredClone(trace.bundle), reports: [], sourceFiles: [],
    output: { stdout: "application output\n", stderr: "", truncated: { stdout: false, stderr: false } } };
}

const reportText = `WARNING: ThreadSanitizer: data race (pid=91)
  Write of size 4 at 0x1234 by thread T1:
    #0 worker /work/source.c:1:1 (program+0x123)

  Previous read of size 4 at 0x1234 by main thread:
    #0 main /work/source.c:2:3 (program+0x456)

  Thread T1 (tid=95, running) created by main thread at:
SUMMARY: ThreadSanitizer: data race /work/source.c:1:1 in worker
<img src=x onerror=alert(1)>
`;

export async function raceNativeFixture() {
  const bundle = await emptyNativeFixture();
  const firstLineEnd = bundle.timeline.sources[0]!.text.indexOf("\n");
  const report = {
    id: "race-1", runId: bundle.timeline.runId, kind: "data-race" as const, producer: "ThreadSanitizer" as const,
    producerVersion: "test", raw: reportText, sha256: await sha256(reportText),
    accesses: [
      { id: "access-1", mode: "write" as "read" | "write", size: 4, address: "0x1234", atomic: false, threadId: "T1", nativeThreadId: "95", frames: [
        { function: "worker", file: "/work/source.c", line: 1, column: 1, sourceId: "c" as string | null,
          range: { start: 0, end: firstLineEnd, startLine: 1, endLine: 1 } as { start: number; end: number; startLine: number; endLine: number } | null },
      ] },
      { id: "access-2", mode: "read" as "read" | "write", size: 4, address: "0x1234", atomic: false, threadId: "main", nativeThreadId: "91", frames: [
        { function: "main", file: "/work/source.c", line: 2, column: 3, sourceId: null as string | null,
          range: null as { start: number; end: number; startLine: number; endLine: number } | null },
      ] },
    ],
  };
  bundle.reports = [report];
  bundle.sourceFiles = [{ file: "/work/source.c", sourceId: "c" }];
  bundle.output.stderr = reportText;
  return { bundle, report };
}

export async function waitNativeFixture() {
  const { nativeWaitFixture } = await import("./waits");
  const bundle = await emptyNativeFixture();
  const evidence = nativeWaitFixture();
  bundle.timeline.process.nativeId = String(evidence.snapshot.pid);
  const mapped = new Map(["lock-a", "lock-b", "wait-a", "wait-b"].map((site, index) => [site, bundle.timeline.siteMap[index]!.id]));
  evidence.probes = evidence.probes.trimEnd().split("\n").map((line) => {
    const item = JSON.parse(line);
    item.site = mapped.get(item.site);
    if (item.lockId === "1") {
      item.size = "4";
      if (item.kind === "lock-created") item.mode = "rust-std-mutex";
    }
    return JSON.stringify(item);
  }).join("\n") + "\n";
  const raw = JSON.stringify(evidence);
  const report = { id: "wait-1", runId: bundle.timeline.runId, kind: "active-wait-cycle" as const, producer: "linux-futex-snapshot" as const,
    producerVersion: "test", raw, sha256: await sha256(raw) };
  bundle.reports = [report];
  return { bundle, evidence, report };
}

// Build fixtures for recorded lock context
// Provide memory events and native journal channels
// Keep unavailable context distinguishable in tests

export async function contextRecording() {
  const bundle = await fixture();
  bundle.process.nativeId = "77";
  bundle.threads[0]!.nativeId = "1";
  bundle.threads[1]!.nativeId = "2";
  bundle.coverage.memory = { status: "enabled", instrumentedSites: 2 };
  const source = bundle.sources[0]!;
  bundle.sources.push({ ...source, id: "c" }, { ...source, id: "original" });
  const sourceSite = { ...bundle.siteMap[0]!, sourceId: "c", original: { sourceId: "original", range: bundle.siteMap[0]!.range } };
  const { initSite, ...qualification } = await qualifiedMutexInit(bundle, sourceSite);
  const first = bundle.events.find((event) => event.id === "e4")!;
  const second = bundle.events.find((event) => event.id === "e9")!;
  first.memory = { address: "1000", widthBytes: 8, phase: "after" };
  second.memory = { address: "1000", widthBytes: 8, phase: "after" };

  const events = bundle.events.map((event) => {
    const tid = bundle.threads.find((thread) => thread.id === event.threadId)!.nativeId;
    const order = tid === "1" ? Number(event.sequence) + 1
      : Number(event.sequence) === 1 ? 1 : Number(event.sequence) === 2 ? 4
      : Number(event.sequence) === 3 ? 7 : 8;
    return { pid: bundle.process.nativeId, tid, seq: event.sequence, observationOrder: String(order), kind: event.kind,
      site: event.siteId, value: event.value, extra: event.memory?.address };
  });
  const common = { pid: "77", site: "s1", status: "0", lockId: "1", address: "512", size: "40" };
  const native = [
    { ...common, site: initSite, tid: "1", seq: "1", observationOrder: "1", kind: "lock-created", mode: "pthread-normal" },
    { ...common, tid: "2", seq: "1", observationOrder: "2", kind: "lock-request" },
    { ...common, tid: "2", seq: "2", observationOrder: "3", kind: "lock-acquired" },
    { ...common, tid: "2", seq: "3", observationOrder: "5", kind: "lock-release-start" },
    { ...common, tid: "2", seq: "4", observationOrder: "6", kind: "lock-released" },
  ];
  const lines = (items: object[]) => items.map((item) => JSON.stringify(item)).join("\n") + "\n";
  const channels: RawCaptureChannels = {
    events: { text: lines(events), truncated: false },
    native: { text: lines(native), truncated: false },
  };
  const envelope: NativeRecordingBundle = { schemaVersion: 3, timeline: bundle, reports: [], sourceFiles: [],
    output: { stdout: "", stderr: "", truncated: { stdout: false, stderr: false } }, rawChannels: channels,
    ...qualification };
  return { trace: { ...await open(bundle), envelope }, bundle, channels };
}
