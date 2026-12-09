import type { TraceBundle } from "../../../src/core/trace";
import { analyzeMutexJournal, type MutexJournalAnalysis } from "../../../src/core/mutex/native/misuse";
import { decodeNativeJournal } from "../../../src/core/journal/records";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import { canonical, digest, event, range } from "./trace";
import { abstractRecording } from "./race";
import { futexCall } from "./waits";
import { setFixtureCPreflight, setFixtureProcessV2 } from "./native";

// Decodes raw fixture journals before checking mutex operations


export function analyzeRawMutexJournal(raw: string, sites: ReadonlySet<string>, options: {
  pid: string;
  truncated: boolean;
  closedUnlocks?: ReadonlySet<string>;
  closedLifetimes?: ReadonlySet<string>;
}): MutexJournalAnalysis {
  const { truncated, ...analysisOptions } = options;
  return analyzeMutexJournal(decodeNativeJournal(raw, sites, truncated), analysisOptions);
}

// Builds a source-bound compiler identity for a fixture mutex
// Keeps the recorded compiler inputs and their hashes together


export async function qualifiedMutexInit(bundle: TraceBundle, sourceSite: TraceBundle["siteMap"][number]): Promise<
  Pick<NativeRecordingBundle, "compilerObserver" | "compilerInventory"> & { initSite: string }> {
  const source = bundle.sources.find((item) => item.id === "c");
  if (!source || sourceSite.sourceId !== "c" || !sourceSite.original) throw new Error("Expected mapped C source");
  const start = sourceSite.range.start;
  const character = source.text.codePointAt(start);
  if (character === undefined) throw new Error("Expected a source character");
  const lineStart = source.text.lastIndexOf("\n", start - 1) + 1;
  const column = new TextEncoder().encode(source.text.slice(lineStart, start)).length + 1;
  const range = { start, end: start + String.fromCodePoint(character).length,
    startLine: sourceSite.range.startLine, endLine: sourceSite.range.startLine };
  const authored = "c-lock-init-1";
  const initSite = "g-c-pthread-1000001";
  bundle.siteMap.push({ ...sourceSite, id: authored, label: "lock-init", callableId: null, resourceId: null },
    { ...sourceSite, id: initSite, range, label: "pthread_mutex_init", callableId: null, resourceId: null });
  const pass = "fixture compiler pass";
  const bridge = "fixture compiler bridge";
  const passSha256 = await digest(pass);
  const bridgeSha256 = await digest(bridge);
  bundle.sources.push({ id: "compiler-pass-cpp", text: pass, sha256: passSha256 },
    { id: "compiler-probe-c", text: bridge, sha256: bridgeSha256 });
  bundle.instrumentation.siteMapHash = await digest(canonical(bundle.siteMap));
  return { initSite, compilerObserver: { llvm: "23.1.5", passSha256, bridgeSha256 },
    compilerInventory: { sites: [{ id: 1000001, kind: "pthread", language: "c", functionName: "fixture", line: range.startLine,
      column, atomic: false, volatile: false, operation: "pthread_mutex_init", abi: "c", closedInitSite: authored }], skipped: [] } };
}

// Builds source-linked mutex waits with a retained stopped-state snapshot


export async function deadlockRecording(targets: readonly (number | null)[], offset = 0): Promise<NativeRecordingBundle> {
  if (targets.length !== 4) throw new Error("Expected four worker slots");
  const recording = await abstractRecording();
  const timeline = recording.timeline;
  const pid = 77 + offset;
  const tid = (index: number) => pid + index + 1;
  const lock = (index: number) => offset + index + 1;
  const address = (index: number) => lock(index) * 4096;
  timeline.process.nativeId = String(pid);
  const text = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n";
  const sha256 = await digest(text);
  timeline.origin = "native-recording";
  timeline.sources = ["original", "submitted", "c"].map((id) => ({ id, text, sha256 }))
    .concat(timeline.sources.filter(({ id }) => id.startsWith("compiler-")));
  recording.sourceMaps = [{ sourceId: "c", spans: [{ originalStart: 0, generatedStart: 0, length: text.length }] }];
  const definitions = Array.from({ length: 12 }, (_, index) => ({
    operation: index < 4 ? "pthread_mutex_init" as const : "pthread_mutex_lock" as const,
    label: index < 4 ? "lock-init" : "lock-request",
    closed: index < 4 ? "closedInitSite" : "closedLockSite",
  }));
  timeline.siteMap = definitions.map((definition, index) => ({ id: `g-c-pthread-${1000001 + index}`, sourceId: "c",
    range: range(index * 2, index + 1), original: { sourceId: "original", range: range(index * 2, index + 1) },
    language: "c", label: definition.operation, callableId: null, resourceId: null }));
  for (const [index, definition] of definitions.entries()) timeline.siteMap.push({ ...timeline.siteMap[index]!,
    id: `c-${definition.label}-${index + 1}`, label: definition.label });
  recording.compilerInventory = { sites: definitions.map((definition, index) => ({ id: 1000001 + index,
    kind: "pthread", language: "c", functionName: "work", line: index + 1, column: 1, atomic: false, volatile: false,
    operation: definition.operation, abi: "c", [definition.closed]: `c-${definition.label}-${index + 1}` })), skipped: [] };
  timeline.instrumentation.siteMapHash = await digest(canonical(timeline.siteMap));
  timeline.supervisor = { termination: "timeout", code: null, completeness: "incomplete", reason: "deadline" };
  timeline.threads = [{ id: "root", nativeId: String(pid) }, ...targets.map((_, index) => ({ id: `t${index}`, nativeId: String(tid(index)) }))];
  timeline.coverage = { eventKinds: ["threadstart"], notes: "Stopped mutex observations", sequenceOrigin: 1,
    memory: { status: "enabled", instrumentedSites: 12 } };
  timeline.events = timeline.threads.map(({ id }, index) => event(`start-${id}`, id, "1", String(index + 1), "threadstart", null, null));
  const root = { kind: "threadstart", pid: String(pid), tid: String(pid), seq: "1", observationOrder: "1", site: null, value: null,
    libcThreadProvider: "glibc", cThreadCustodyProvider: "glibc", libcThreadProviderBuildId: "0123456789abcdef0123456789abcdef01234567" };
  const events = [root, ...targets.map((_, index) => ({ kind: "threadstart", pid: String(pid), tid: String(tid(index)),
    seq: "1", observationOrder: "1", site: null, value: null }))];
  const rows: Array<Record<string, string>> = [];
  for (let index = 0; index < 4; index++) rows.push({ kind: "lock-created", site: `g-c-pthread-${1000001 + index}`,
    pid: String(pid), tid: String(pid), seq: String(index + 1), observationOrder: String(index + 2), lockId: String(lock(index)),
    address: String(address(index)), size: "40", status: "0", mode: "pthread-normal", handoff: "normal-private-v1" });
  for (const [index, target] of targets.entries()) {
    const common = { pid: String(pid), tid: String(tid(index)), lockId: String(lock(index)), address: String(address(index)), size: "40", status: "0" };
    rows.push({ ...common, kind: "lock-request", site: `g-c-pthread-${1000005 + index}`, seq: "1", observationOrder: "2" },
      { ...common, kind: "lock-acquired", site: `g-c-pthread-${1000005 + index}`, seq: "2", observationOrder: "3" });
    if (target !== null) rows.push({ ...common, kind: "lock-request", site: `g-c-pthread-${1000009 + index}`,
      lockId: String(lock(target)), address: String(address(target)), seq: "3", observationOrder: "4" });
  }
  const lines = (values: object[]) => values.map((value) => JSON.stringify(value)).join("\n") + "\n";
  const journal = lines(rows);
  recording.rawChannels = { events: { text: lines(events), truncated: false }, native: { text: journal, truncated: false } };
  const tasks = timeline.threads.map(({ nativeId }, index) => {
    const target = index === 0 ? null : targets[index - 1]!;
    return { pid, tid: Number(nativeId), state: "T", wchan: "do_signal_stop",
      syscall: target === null ? "running" : futexCall(`0x${address(target).toString(16)}`) };
  });
  const snapshot = { schemaVersion: 1, probes: journal, streamComplete: true,
    snapshot: { pid, architecture: "x64", before: tasks.map((task) => ({ ...task, state: "S",
      wchan: task.syscall === "running" ? "do_pause" : "futex_wait_queue" })), tasks },
    futexWords: targets.flatMap((target, index) => target === null ? [] :
      [{ pid, tid: tid(index), address: String(address(target)), word: 2 }]) };
  const raw = JSON.stringify(snapshot);
  const visited = new Set<number>();
  const cyclic = targets.some((_, start) => {
    visited.clear();
    let current: number | null = start;
    while (current !== null) {
      if (visited.has(current)) return true;
      visited.add(current);
      current = targets[current] ?? null;
    }
    return false;
  });
  if (cyclic) recording.reports = [{ id: "wait-1", runId: timeline.runId, kind: "active-wait-cycle",
    producer: "linux-futex-snapshot", producerVersion: "1", raw, sha256: await digest(raw) }];
  else recording.waitSample = { producer: "linux-futex-snapshot", producerVersion: "1", raw, sha256: await digest(raw) };
  await setFixtureCPreflight(recording);
  await setFixtureProcessV2(recording);
  return recording;
}

// Converts selected mutex lifetimes to Rust standard-mutex observations
export async function mixedDeadlockRecording(targets: readonly (number | null)[], rustLocks: readonly number[]): Promise<NativeRecordingBundle> {
  const recording = await deadlockRecording(targets);
  const rust = new Set(rustLocks);
  const pureRust = rust.size === 4;
  const source = recording.timeline.sources.find(({ id }) => id === "c")!;
  recording.timeline.sources.push({ ...source, id: "rust" });
  recording.sourceMaps!.push({ ...recording.sourceMaps![0]!, sourceId: "rust" });
  const replacements = new Map<string, string>();
  recording.compilerInventory!.sites = recording.compilerInventory!.sites.map((site, index) => {
    const lock = index < 4 ? index : index < 8 ? index - 4 : targets[index - 8];
    if (!pureRust && (lock === null || lock === undefined || !rust.has(lock))) return site;
    const oldId = `g-c-pthread-${site.id}`;
    const id = site.id + 1_000_000;
    const newId = `g-r-rust-mutex-${id}`;
    replacements.set(oldId, newId);
    return { id, kind: "rust-mutex", language: "rust", functionName: site.functionName,
      line: site.line, column: site.column, atomic: false, volatile: false, operation: "rust-mutex-lock" };
  });
  recording.timeline.siteMap = recording.timeline.siteMap.flatMap((site) => {
    const replacement = replacements.get(site.id);
    if (replacement) return [{ ...site, id: replacement, sourceId: "rust", language: "rust", label: "Rust Mutex::lock" }];
    return pureRust && site.id.startsWith("c-lock-") ? [] : [site];
  });
  if (pureRust) {
    recording.timeline.sources = recording.timeline.sources.filter(({ id }) => id !== "c" && id !== "c-original");
    delete recording.cPreflight;
    recording.sourceMaps = recording.sourceMaps!.filter(({ sourceId }) => sourceId !== "c");
  }
  await setFixtureProcessV2(recording);
  recording.timeline.instrumentation.siteMapHash = await digest(canonical(recording.timeline.siteMap));
  const rows = recording.rawChannels!.native.text.trimEnd().split("\n").map((line) => JSON.parse(line));
  for (const row of rows) {
    if (!rust.has(Number(row.lockId) - 1)) continue;
    row.site = replacements.get(row.site);
    row.size = "4";
    if (row.kind === "lock-created") { row.mode = "rust-std-mutex"; delete row.handoff; }
  }
  const journal = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  recording.rawChannels!.native.text = journal;
  const attachment = recording.reports[0] ?? recording.waitSample!;
  const snapshot = JSON.parse(attachment.raw);
  snapshot.probes = journal;
  attachment.raw = JSON.stringify(snapshot);
  attachment.sha256 = await digest(attachment.raw);
  return recording;
}

// Builds a complete mutex history with copied source and provider evidence


export async function mutexRecording(finding: boolean): Promise<NativeRecordingBundle> {
  const recording = await abstractRecording();
  const timeline = recording.timeline;
  const text = "a\nb\nc\nd\ne\n";
  const sha256 = await digest(text);
  timeline.origin = "native-recording";
  timeline.sources = [{ id: "original", text, sha256 }, { id: "c", text, sha256 },
    ...timeline.sources.filter(({ id }) => id.startsWith("compiler-"))];
  recording.sourceMaps = [{ sourceId: "c", spans: [{ originalStart: 0, generatedStart: 0, length: text.length }] }];
  timeline.threads = [{ id: "t1", nativeId: "77" }];
  timeline.coverage = { eventKinds: ["threadstart", "threadend"], notes: "Mutex observations", sequenceOrigin: 1,
    memory: { status: "enabled", instrumentedSites: 5 } };
  const definitions = [
    { operation: "pthread_mutex_init", label: "lock-init", closed: "closedInitSite" },
    { operation: "pthread_mutex_lock", label: "lock-request", closed: "closedLockSite" },
    { operation: "pthread_mutex_unlock", label: "lock-release", closed: "closedUnlockSite" },
    { operation: "pthread_mutex_unlock", label: "lock-release", closed: "closedUnlockSite" },
    { operation: "pthread_mutex_destroy", label: "lock-destroy", closed: "closedDestroySite" },
  ] as const;
  timeline.siteMap = definitions.map((definition, index) => ({ id: `g-c-pthread-${1000001 + index}`, sourceId: "c",
    range: range(index * 2, index + 1), original: { sourceId: "original", range: range(index * 2, index + 1) },
    language: "c", label: definition.operation, callableId: null, resourceId: null }));
  for (const [index, definition] of definitions.entries()) {
    const suffix = index + 1;
    timeline.siteMap.push({ ...timeline.siteMap[index]!, id: `c-${definition.label}-${suffix}`, label: definition.label });
  }
  recording.compilerInventory = { sites: definitions.map((definition, index) => ({ id: 1000001 + index,
    kind: "pthread", language: "c", functionName: "work", line: index + 1, column: 1, atomic: false, volatile: false,
    operation: definition.operation, abi: "c", [definition.closed]: `c-${definition.label}-${index + 1}` })), skipped: [] };
  timeline.instrumentation.siteMapHash = await digest(canonical(timeline.siteMap));
  const rows: Array<Record<string, string>> = [];
  const row = (kind: string, site: number, status = "0", extra: Record<string, string> = {}) => {
    const seq = String(rows.length + 1);
    rows.push({ kind, site: `g-c-pthread-${1000000 + site}`, pid: "77", tid: "77", seq, observationOrder: String(rows.length + 2),
      lockId: "1", address: "4096", size: "40", status, ...extra });
  };
  row("lock-created", 1, "0", { mode: "pthread-errorcheck" });
  row("lock-request", 2);
  row("lock-acquired", 2);
  row("lock-release-start", 3);
  row("lock-released", 3);
  if (!finding) { row("lock-request", 2); row("lock-acquired", 2); }
  row("lock-release-start", 4);
  row(finding ? "lock-release-failed" : "lock-released", 4, finding ? "1" : "0");
  row("lock-destroyed", 5);
  timeline.events = [event("start", "t1", "1", "1", "threadstart", null, null),
    event("end", "t1", "2", "2", "threadend", null, null)];
  recording.rawChannels = { native: { text: rows.map((item) => JSON.stringify(item)).join("\n") + "\n", truncated: false },
    events: { text: [
      { pid: "77", tid: "77", seq: "1", observationOrder: "1", kind: "threadstart", site: null, value: null,
        libcThreadProvider: "glibc", cThreadCustodyProvider: "glibc",
        libcThreadProviderBuildId: "0123456789abcdef0123456789abcdef01234567" },
      { pid: "77", tid: "77", seq: "2", observationOrder: String(rows.length + 2), kind: "threadend", site: null, value: null },
    ].map((item) => JSON.stringify(item)).join("\n") + "\n", truncated: false } };
  await setFixtureCPreflight(recording);
  await setFixtureProcessV2(recording);
  return recording;
}
