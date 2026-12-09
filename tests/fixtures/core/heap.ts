import { canonicalSiteMap, sha256, type TraceEvent } from "../../../src/core/trace";
import { event, fixture, canonical, digest, range, sourceText } from "./trace";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import { abstractRecording } from "./race";
import { setFixtureProcessV2, setFixtureCPreflight } from "./native";
import { bundleFromTables } from "../../../tools/capture/bundle";
import type { RunResult } from "../../../tools/capture/supervisor";

// Creates trace fixtures for allocation lifetime and reuse
// Keeps synthetic operation records behind the normal trace validator
// Shares the same retained evidence between core and browser tests


export async function heapTrace() {
  const bundle = await fixture();
  bundle.coverage.eventKinds.push("heapallocate", "heapfreeattempt", "heapfreecomplete", "heapaccess");
  const source = bundle.siteMap.find(({ id }) => id === "s1")!;
  source.original = { sourceId: "source", range: source.range };
  bundle.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.siteMap));
  for (const item of bundle.events) if (item.threadId === "t1" && BigInt(item.sequence) >= 7n) {
    item.sequence = String(BigInt(item.sequence) + 4n);
  }
  bundle.events.push(
    event("alloc", "t1", "7", "801", "heapallocate", "s1", "c0", {
      heap: { allocationId: "alloc", address: "4096", size: "8", allocator: "c-malloc" } }),
    event("free", "t1", "8", "802", "heapfreeattempt", "s1", "c0", {
      heap: { allocationId: "alloc", address: "4096", allocator: "c-malloc" } }),
    event("done", "t1", "9", "803", "heapfreecomplete", "s1", "c0", { heap: { attemptId: "free" } }),
    event("use", "t1", "10", "804", "heapaccess", "s1", "c0", {
      heap: { allocationId: "alloc", address: "4096", widthBytes: 8, mode: "read", atomicity: "non-atomic", phase: "before" } }),
  );
  return bundle;
}

export async function reusedHeapTrace() {
  const bundle = await heapTrace();
  for (const item of bundle.events) if (item.threadId === "t1" && BigInt(item.sequence) >= 10n) {
    item.sequence = String(BigInt(item.sequence) + 1n);
  }
  bundle.events.push(event("reused", "t1", "10", "803", "heapallocate", "s1", "c0", {
    heap: { allocationId: "reused", address: "4096", size: "8", allocator: "c-malloc" } }));
  return bundle;
}

export async function crossThreadHeapTrace() {
  const bundle = await heapTrace();
  const attempt = bundle.events.find((item) => item.id === "use")!;
  Object.assign(attempt, { threadId: "t2", sequence: "5", timestampNs: "1", callId: null });
  for (const item of bundle.events) {
    if (item.threadId === "t1" && BigInt(item.sequence) > 10n) item.sequence = String(BigInt(item.sequence) - 1n);
    if (["alloc", "free", "done"].includes(item.id)) item.timestampNs = "2000";
  }
  return bundle;
}

// Builds small recordings with matching timeline and raw heap observations


type Mode = "uaf" | "safe" | "double-free" | "invalid-free" | "no-operation";

export async function heapRecording(mode: Mode, unresolvedAddress?: string, secondAllocation = false): Promise<NativeRecordingBundle> {
  const recording = await abstractRecording();
  const timeline = recording.timeline;
  timeline.origin = "native-recording";
  timeline.sources.unshift({ id: "original", text: sourceText, sha256: await digest(sourceText) });
  recording.sourceMaps = [{ sourceId: "c", spans: [{ originalStart: 0, generatedStart: 0, length: sourceText.length }] }];
  timeline.threads = [{ id: "t1", nativeId: "77" }];
  timeline.coverage = { eventKinds: ["threadstart", "threadend", "heapallocate", "heapfreeattempt", "heapfreecomplete", "heapaccess"],
    notes: "Heap observations", sequenceOrigin: 1, memory: { status: "enabled", instrumentedSites: 4 } };
  const sites = [
    { id: 1000001, kind: "heapallocate", label: "heap allocation" },
    { id: 1000002, kind: "heapfree", label: "heap release" },
    { id: 1000003, kind: "heapaccess", label: "heap read attempt" },
    { id: 1000004, kind: "heapfree", label: "heap release" },
  ] as const;
  timeline.siteMap = sites.map((site, index) => ({
    id: `g-c-heap-${site.kind === "heapallocate" ? "alloc" : site.kind === "heapfree" ? "free" : "access"}-${site.id}`,
    sourceId: "c", range: range(index * 2, index + 1), original: { sourceId: "original", range: range(index * 2, index + 1) },
    language: "c", label: site.label, callableId: null, resourceId: null,
  }));
  recording.compilerInventory = { sites: sites.map((site, index) => ({
    id: site.id, language: "c", functionName: "work", line: index + 1, column: 1,
    volatile: false, ...(site.kind === "heapaccess"
      ? { kind: "heapaccess" as const, atomic: false, operation: "read" as const, widthBytes: 4 as const }
      : { kind: site.kind, atomic: false as const, allocator: "c-malloc" as const }),
  })), skipped: [] };
  timeline.instrumentation.siteMapHash = await digest(canonical(timeline.siteMap));
  const alloc = timeline.siteMap[0]!.id;
  const access = timeline.siteMap[2]!.id;
  const decisiveFree = timeline.siteMap[3]!.id;
  const entries: TraceEvent[] = [];
  const add = (kind: TraceEvent["kind"], site: string | null, heap?: TraceEvent["heap"]) => {
    const seq = String(entries.length + 1);
    entries.push(event(`event-77-${seq}`, "t1", seq, seq, kind, site, null, heap ? { heap } : {}));
  };
  const free = (site: string, address = "4096", complete = true, allocationId = "event-77-2") => {
    add("heapfreeattempt", site, { allocationId, address, allocator: "c-malloc" });
    const attemptId = entries.at(-1)!.id;
    if (complete) add("heapfreecomplete", site, { attemptId });
  };
  const read = (allocationId = "event-77-2", address = "4096") => add("heapaccess", access, { allocationId, address,
    widthBytes: 4, mode: "read", atomicity: "non-atomic", phase: "before" });
  add("threadstart", null);
  add("heapallocate", alloc, { allocationId: "event-77-2", address: "4096", size: "8", allocator: "c-malloc" });
  if (unresolvedAddress !== undefined) {
    add("heapfreeattempt", decisiveFree, { allocationId: null,
      address: unresolvedAddress, allocator: "c-malloc" });
    add("heapfreecomplete", decisiveFree, { attemptId: entries.at(-1)!.id });
  }
  if (mode === "uaf" || mode === "double-free") free(decisiveFree);
  if (mode === "uaf" || mode === "safe") read();
  if (mode === "safe") free(decisiveFree);
  if (mode === "double-free") free(decisiveFree, "4096", false);
  if (mode === "invalid-free") free(decisiveFree, "4097", false);
  if (secondAllocation) {
    const allocationId = `event-77-${entries.length + 1}`;
    add("heapallocate", alloc, { allocationId, address: "8192", size: "8", allocator: "c-malloc" });
    read(allocationId, "8192");
    free(timeline.siteMap[1]!.id, "8192", true, allocationId);
  }
  add("threadend", null);
  timeline.events = entries;
  recording.rawChannels = { native: { text: "", truncated: false }, events: { text: entries.map((item) => {
    const payload = item.heap;
    let heap: object | undefined;
    if (payload && "size" in payload) {
      heap = { address: payload.address, size: payload.size, allocator: payload.allocator };
    } else if (payload && "attemptId" in payload) {
      heap = { attemptSequence: payload.attemptId.split("-").at(-1) };
    } else if (payload && "allocationId" in payload) {
      const { allocationId, ...rest } = payload;
      heap = { ...rest, allocationSequence: allocationId?.split("-").at(-1) ?? "0" };
    }
    return JSON.stringify({ pid: "77", tid: "77", seq: item.sequence, observationOrder: item.sequence,
      kind: item.kind, site: item.siteId, value: item.value, ...(heap ? { heap } : {}),
      ...(item.kind === "threadstart" ? { libcThreadProvider: "glibc" } : {}) });
  }).join("\n") + "\n", truncated: false } };
  await setFixtureCPreflight(recording);
  await setFixtureProcessV2(recording);
  return recording;
}

// Supplies a diagnostic-only provenance recording for browser and review tests


export async function provenanceRecording() {
  const base = await fixture();
  const sites = new Map(base.siteMap.map((site) => [site.id, site]));
  const storage = { thread: "1", sequence: "2", address: "4096", offset: "0", size: "8" };
  const phases = [
    { version: 1, phase: "storage-begin", address: "4096", size: "8" },
    { version: 1, phase: "attempt", operation: "store", storage, origin: { kind: "null" }, atomicity: "non-atomic" },
    { version: 1, phase: "effect", attemptSequence: "3", bits: "0" },
    { version: 1, phase: "completion", attemptSequence: "3" },
    { version: 1, phase: "attempt", operation: "load", storage, origin: { kind: "unknown" }, atomicity: "non-atomic" },
    { version: 1, phase: "error", attemptSequence: "6", code: "-7" },
    { version: 1, phase: "storage-end", storage: { thread: "1", sequence: "2" } },
  ];
  const rows = ["threadstart", ...phases.map(() => "provenance"), "status", "threadend"].map((kind, index) => ({
    kind, site: "s1", pid: "1", tid: "1", seq: String(index + 1), ns: String(index + 1), scope: "0", parent: "0",
    value: "0", extra: "0", observationOrder: String(index + 1), ...(kind === "provenance" ? { provenance: phases[index - 1] } : {}),
  }));
  const result: RunResult = { command: [], execution: { pid: "1", termination: "exited", code: "0", signal: null, elapsedNs: "1" },
    raw: rows.map((row) => JSON.stringify(row)).join("\n") + "\n", stdout: "", stderr: "", stdoutTruncated: false,
    stderrTruncated: false, rawTruncated: false, controlledStop: false };
  const timeline = bundleFromTables({ sources: base.sources, siteMap: base.siteMap, callables: base.callables,
    resources: base.resources, resourceInstances: base.resourceInstances, siteById: sites,
    siteMapHash: base.instrumentation.siteMapHash }, "run", "test", result, { expectedParticipants: null });
  return { schemaVersion: 4 as const, timeline, reports: [], sourceFiles: [],
    output: { stdout: "", stderr: "", truncated: { stdout: false, stderr: false } },
    rawChannels: { events: { text: result.raw, truncated: false }, native: { text: "", truncated: false } } };
}
