import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import { setFixtureCPreflight, setFixtureProcessV2 } from "./native";
import { canonical, digest, event, fixture, range, sourceText } from "./trace";
import { recordedRaceModelCandidate } from "../../../src/core/race/recorded/native-model";
import { staticStorageCandidates } from "../../../src/core/race/recorded/storage";
import { nativeAccessEvidence } from "../../../src/core/evidence/native-access-context";
import type { ValidatedTrace } from "../../../src/core/trace";

// Builds a qualified race with a small thread history
// Reuses the common timeline helpers and preserves the native evidence


export async function abstractRecording(joined = false): Promise<NativeRecordingBundle> {
  const timeline = await fixture();
  const compilerSite = "g-c-writeaddr-1000001";
  timeline.process.nativeId = "77";
  timeline.threads = [{ id: "t1", nativeId: "77" }, { id: "t2", nativeId: "88" }];
  timeline.calls = [];
  timeline.callables = [];
  timeline.resources = [];
  timeline.resourceInstances = [];
  timeline.relations = [];
  timeline.coverage = { eventKinds: ["threadstart", "threadend", "valuewrite"], notes: "Abstract evidence",
    sequenceOrigin: 1, memory: { status: "enabled", instrumentedSites: 1 } };
  const pass = "abstract observer";
  const bridge = "abstract bridge";
  timeline.sources = [{ id: "c", text: sourceText, sha256: await digest(sourceText) },
    { id: "compiler-pass-cpp", text: pass, sha256: await digest(pass) },
    { id: "compiler-probe-c", text: bridge, sha256: await digest(bridge) }];
  timeline.siteMap = [
    { id: compilerSite, sourceId: "c", range: range(0, 1), original: null, language: "c", label: "scalar write", callableId: null, resourceId: null },
    { id: "create", sourceId: "c", range: range(2, 2), original: null, language: "c", label: "create", callableId: null, resourceId: null },
    { id: "join", sourceId: "c", range: range(4, 3), original: null, language: "c", label: "join", callableId: null, resourceId: null },
  ];
  timeline.instrumentation.siteMapHash = await digest(canonical(timeline.siteMap));
  timeline.supervisor = { termination: "exited", code: "0", completeness: "complete", reason: null };
  const memory = { address: "4096", widthBytes: 4 as const, phase: "after" as const, atomicity: "non-atomic" as const };
  timeline.events = [event("root-start", "t1", "1", "1", "threadstart", null, null),
    event("root-write", "t1", "2", "4", "valuewrite", compilerSite, null, { memory, value: "1" }),
    event("root-end", "t1", "3", "7", "threadend", null, null),
    event("child-start", "t2", "1", "2", "threadstart", null, null),
    event("child-write", "t2", "2", "3", "valuewrite", compilerSite, null, { memory, value: "2" }),
    event("child-end", "t2", "3", "5", "threadend", null, null)];
  const orders = new Map([["root-start", "1"], ["root-write", joined ? "6" : "4"], ["root-end", "7"],
    ["child-start", "2"], ["child-write", "3"], ["child-end", "4"]]);
  const rawEvents = timeline.events.map((item) => ({ pid: "77", tid: item.threadId === "t1" ? "77" : "88",
    seq: item.sequence, observationOrder: orders.get(item.id), kind: item.kind, site: item.siteId,
    value: item.value, extra: item.memory?.address ?? "0",
    ...(item.id === "root-start" ? { libcThreadProvider: "glibc" } : {}) }));
  const row = (tid: string, seq: string, observationOrder: string, kind: string, site: string,
    targetTid: string, parentTid: string) => ({ pid: "77", tid, seq, observationOrder, kind, site,
    threadToken: "17", targetTid, parentTid, status: "0" });
  const journal = [row("77", "1", "2", "thread-create-start", "create", "0", "77"),
    row("77", "2", "3", "thread-create-end", "create", "0", "77"),
    row("88", "1", "1", "thread-start", "create", "88", "77"),
    row("88", "2", "5", "thread-function-return", "create", "88", "77"),
    row("77", "3", joined ? "4" : "5", "join-start", "join", "0", "0"),
    row("77", "4", joined ? "5" : "6", "join-end", "join", "0", "0")];
  const lines = (items: object[]) => items.map((item) => JSON.stringify(item)).join("\n") + "\n";
  return { schemaVersion: 3, timeline, reports: [], sourceFiles: [], output: { stdout: "", stderr: "",
    truncated: { stdout: false, stderr: false } }, rawChannels: { events: { text: lines(rawEvents), truncated: false },
    native: { text: lines(journal), truncated: false } }, observationProfile: "observe", captureOptions: { profile: "observe" },
    compilerObserver: { llvm: "23.1.5", passSha256: await digest(pass), bridgeSha256: await digest(bridge) },
    compilerInventory: { closedThreadProfile: true, libcThreadProfile: true, sites: [{ id: 1000001, language: "c", functionName: "work", line: 1,
      column: 1, kind: "valuewrite", widthBytes: 4, atomic: false, volatile: false,
      storage: { kind: "static-global", symbol: "shared", sizeBytes: "4", offsetBytes: "0" } }], skipped: [] } };
}

// Adds hypothetical compiler proof for unit tests that exercise qualified races
export async function qualifiedRaceRecording(joined = false): Promise<NativeRecordingBundle> {
  const recording = await abstractRecording(joined);
  recording.timeline.origin = "native-recording";
  const source = recording.timeline.sources.find(({ id }) => id === "c")!;
  recording.timeline.sources.unshift({ ...source, id: "original" });
  await setFixtureCPreflight(recording);
  await setFixtureProcessV2(recording);
  return recording;
}

// Builds hypothetical race models without asserting process qualification


export function candidateRaceModel(trace: ValidatedTrace, evidence: NativeRecordingBundle) {
  if (!evidence.compilerInventory || !evidence.rawChannels) return null;
  const observed = nativeAccessEvidence(trace, evidence.rawChannels);
  if (!observed) return null;
  const storage = staticStorageCandidates(trace, evidence.compilerInventory, evidence.rawChannels.events.text);
  return recordedRaceModelCandidate(trace, evidence.rawChannels, storage, null, observed);
}
