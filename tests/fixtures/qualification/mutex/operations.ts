// Binds retained mutex findings and completed controls to qualified source operations
// Rejects histories whose provider, storage lifetime, or observation order is uncertain

import { compilerSiteId, isPthreadOperation, isPthreadBarrierOperation, isRustMutexOperation, type CompilerSite } from "../../../../src/core/capture/compiler-inventory";
import { moduleCoverage } from "../../../../src/core/coverage/module";
import { journalReplayOrders } from "../../../../src/core/evidence/native-access-context";
import { decodeNativeChannel, inspectNativeObservations, type NativeObservation } from "../../../../src/core/journal/records";
import { matchesPthreadRecord } from "../../../../src/core/coverage/pthread";
import { evidenceAuthority } from "../../../../src/core/authority";
import { cPreflightQualified } from "../../../../src/core/coverage/c-preflight";
import { recordedMutexJournalAnalysis } from "../../../../src/core/mutex/recorded/journal";
import { mappedBoundary, providerReceipt } from "./evidence";
import type { NativeRecordingBundle, RecordedSourceMap, ValidatedNativeTrace } from "../../../../src/core/recording/native";
import type { ValidatedTrace } from "../../../../src/core/trace";

type Language = "c" | "rust";
type MutexSite = Extract<CompilerSite, { kind: "pthread" }>;
type MutexRecord = Extract<NativeObservation, { lockId: string }>;
type Creation = Extract<MutexRecord, { kind: "lock-created" }>;
export interface RecordedMutexOperationCandidates {
  readonly observedLanguages: readonly Language[];
  readonly operations: readonly { readonly key: string; readonly kind: MutexSite["operation"];
    readonly finding: boolean; readonly languages: readonly Language[] }[];
}
export interface RecordedMutexQualification extends RecordedMutexOperationCandidates { readonly version: 1 }
type Operation = RecordedMutexOperationCandidates["operations"][number];

function sourceLinked(site: MutexSite, mapped: ReadonlyMap<string, ValidatedTrace["bundle"]["siteMap"][number]>,
  map: RecordedSourceMap | undefined): boolean {
  const compiled = mapped.get(compilerSiteId(site));
  const authoredId = site.closedInitSite ?? site.closedLockSite ?? site.closedUnlockSite ?? site.closedDestroySite;
  const authored = authoredId ? mapped.get(authoredId) : compiled;
  if (!compiled?.original || !authored?.original || authored.original.sourceId !== "original" || !map ||
      compiled.original.range.start !== authored.original.range.start || compiled.original.range.end !== authored.original.range.end) return false;
  // The compiler wrapper rewrites the call name, but copied boundaries bind the original call
  return mappedBoundary(authored.range.start, authored.original.range.start, map) &&
    mappedBoundary(authored.range.end, authored.original.range.end, map);
}

function qualifiedSites(trace: ValidatedTrace, evidence: NativeRecordingBundle) {
  const mapped = new Map(trace.bundle.siteMap.map((site) => [site.id, site]));
  const maps = new Map((evidence.sourceMaps ?? []).map((map) => [map.sourceId, map]));
  const entries = evidence.compilerInventory!.sites.filter((site): site is MutexSite => site.kind === "pthread");
  const semantics = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const site of entries) {
    const id = compilerSiteId(site);
    const location = mapped.get(id);
    if (!location || !sourceLinked(site, mapped, maps.get(site.language))) continue;
    const { id: _id, ...meaning } = site;
    const value = JSON.stringify({ meaning, original: location.original!.range });
    semantics.set(id, value);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return new Map(entries.flatMap((site): [string, { site: MutexSite; identity: string }][] => {
    const id = compilerSiteId(site);
    const meaning = semantics.get(id);
    return meaning && counts.get(meaning) === 1 ? [[id, { site, identity: JSON.stringify({ id, meaning }) }]] : [];
  }));
}

function stableEvidence(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined): evidence is NativeRecordingBundle {
  if (!("envelope" in trace) || (trace as ValidatedNativeTrace).envelope !== evidence || evidence?.timeline !== trace.bundle ||
      !evidence.compilerObserver || !evidence.compilerInventory || !evidence.rawChannels ||
      evidence.observationProfile !== "observe" || evidence.captureOptions?.focus || evidence.rawChannels.tsan ||
      evidence.rawChannels.events.truncated || evidence.rawChannels.native.truncated || trace.hasRepresentedEvidenceLoss ||
      trace.bundle.origin !== "native-recording" || trace.bundle.supervisor.completeness !== "complete" ||
      !["exited", "signaled"].includes(trace.bundle.supervisor.termination) || moduleCoverage(trace, evidence) ||
      !cPreflightQualified(trace, evidence)) return false;
  return !evidence.compilerInventory.skipped.some(({ operation }) => operation === "rust-indirect-call" || isPthreadOperation(operation) || isPthreadBarrierOperation(operation) ||
    isRustMutexOperation(operation));
}

function sources(trace: ValidatedTrace) {
  const result = trace.bundle.sources.filter(({ id }) => id === "original" || id === "submitted" || id === "c" || id === "rust")
    .map(({ id, sha256 }) => ({ id, sha256 })).sort((a, b) => a.id.localeCompare(b.id));
  return result.some(({ id }) => id === "original") && result.some(({ id }) => id === "c" || id === "rust") ? result : null;
}

// These candidates still need process-boundary proof before use as qualification
export function recordedMutexOperationCandidates(trace: ValidatedTrace,
  evidence?: NativeRecordingBundle): RecordedMutexOperationCandidates | null {
  if (!stableEvidence(trace, evidence)) return null;
  const sourceIds = sources(trace);
  if (!sourceIds) return null;
  const channels = evidence.rawChannels!;
  const provider = providerReceipt(trace, channels.events.text);
  if (!provider) return null;
  const decoded = decodeNativeChannel(channels.native, new Set(trace.bundle.siteMap.map(({ id }) => id)), false);
  const threads = new Set(trace.bundle.threads.map(({ nativeId }) => nativeId));
  const eventThreads = new Set(trace.bundle.events.map(({ threadId }) => threadId));
  const orders = journalReplayOrders(trace, channels, decoded.records);
  if (decoded.status !== "valid" || threads.size !== trace.bundle.threads.length ||
      trace.bundle.threads.some(({ id }) => !eventThreads.has(id)) ||
      decoded.records.some((record) => record.pid !== trace.bundle.process.nativeId || !threads.has(record.tid)) ||
      !orders || orders.size !== trace.bundle.events.length) return null;
  const analysis = recordedMutexJournalAnalysis(trace, evidence, decoded);
  if (!analysis.mutex || analysis.mutex.evaluatedOperations === analysis.withheld) return null;
  const records = new Map(decoded.records.flatMap((item, index): [string, { item: MutexRecord; index: number }][] =>
    "lockId" in item ? [[JSON.stringify([item.tid, item.seq]), { item, index }]] : []));
  const retained = analysis.findings.flatMap(({ tid, sequence, lockId, operationSite }): { item: MutexRecord; index: number }[] => {
    const entry = records.get(JSON.stringify([tid, sequence]));
    return entry && entry.item.lockId === lockId && entry.item.site === operationSite ? [entry] : [];
  });
  if (retained.length !== analysis.findings.length) return null;
  const firstFinding = retained.reduce((first, entry) => Math.min(first, entry.index), decoded.records.length);
  const sites = qualifiedSites(trace, evidence);
  const creations = decoded.records.filter((record): record is Creation => record.kind === "lock-created");
  const creationCounts = new Map<string, number>();
  for (const item of creations) creationCounts.set(item.site, (creationCounts.get(item.site) ?? 0) + 1);
  const byLock = new Map(creations.map((item) => [item.lockId, item]));
  const failures = analysis.failures;
  const languages = new Map<string, Set<Language>>();
  for (const [index, item] of decoded.records.entries()) {
    if (!("lockId" in item)) continue;
    const creation = byLock.get(item.lockId);
    const origin = creation && sites.get(creation.site);
    const qualified = sites.get(item.site);
    // The creation certificate covers the storage uses, not an address by itself
    const closedOperation = qualified && (qualified.site.closedInitSite || qualified.site.closedLockSite ||
      qualified.site.closedUnlockSite || qualified.site.closedDestroySite || qualified.site.peerClosedSite || qualified.site.rustPthreadCustody);
    const closedCreation = origin?.site.closedInitSite || origin?.site.rustPthreadCustody ||
      ((origin?.site.closedLockSite || origin?.site.peerClosedSite) && creation?.mode === "pthread-default" &&
        creation.handoff === "normal-private-v1");
    if (!creation || !closedCreation || !closedOperation ||
        ((origin?.site.language === "c" || qualified?.site.language === "c") && !provider.cThreadCustody) ||
        creationCounts.get(creation.site) !== 1 ||
        creation.mode === "pthread-unknown" || creation.mode === "rust-std-mutex" ||
        failures.has(`${item.pid}:${item.lockId}`) ||
        !qualified || !matchesPthreadRecord(qualified.site, item) || item.address !== creation.address || item.size !== creation.size) return null;
    if (index <= firstFinding) {
      const current = languages.get(item.lockId) ?? new Set<Language>();
      current.add(qualified.site.language);
      languages.set(item.lockId, current);
    }
  }
  const completed: MutexRecord[] = [];
  const prefix = decoded.records.slice(0, firstFinding);
  for (const item of prefix) {
    if (item.kind === "lock-release-failed" || item.kind === "lock-destroy-failed") return null;
    if (item.kind !== "lock-failed") continue;
    const prior = records.get(JSON.stringify([item.tid, (BigInt(item.seq) - 1n).toString()]))?.item;
    // A busy trylock leaves the mutex unchanged; other failures do not prove the next state
    if (item.status !== "16" || prior?.kind !== "lock-try-request" || prior.lockId !== item.lockId ||
        prior.site !== item.site || prior.address !== item.address || prior.size !== item.size) return null;
  }
  const inspected = inspectNativeObservations(prefix, (item) => {
    if (item.kind === "lock-acquired" || item.kind === "lock-released" || item.kind === "lock-destroyed") completed.push(item);
  });
  if (!inspected) return null;
  const decisive = retained.find(({ index }) => index === firstFinding)?.item;
  for (const [id, thread] of inspected.threads) {
    const target = decisive && id === `${decisive.pid}:${decisive.tid}`;
    if (thread.pending && !(target && decisive.kind === "lock-failed" &&
        thread.pending.lockId === decisive.lockId && thread.pending.site === decisive.site)) return null;
    if (thread.release && !(target && decisive.kind === "lock-release-failed" &&
        thread.release.lockId === decisive.lockId && thread.release.site === decisive.site)) return null;
  }
  for (const lock of inspected.uncertainReleases) {
    if (!decisive || decisive.kind !== "lock-release-failed" || lock !== `${decisive.pid}:${decisive.lockId}`) return null;
  }
  // The decisive attempt must itself agree with the complete pre-attempt state
  if (decisive && (decisive.kind === "lock-release-start" || decisive.kind === "lock-release-failed" ||
      decisive.kind === "lock-failed") && !inspectNativeObservations([...prefix, decisive])) return null;
  const positives = retained.filter(({ index }) => index === firstFinding).map(({ item }) => item);
  const expectedLanguages = sourceIds.flatMap(({ id }): Language[] => id === "c" || id === "rust" ? [id] : []);
  const result = new Map<string, Operation>();
  const successful = trace.bundle.supervisor.termination === "exited" && trace.bundle.supervisor.code === "0";
  for (const [finding, items] of [[false, successful ? completed : []], [true, positives]] as const) for (const item of items) {
    const creation = byLock.get(item.lockId)!;
    const origin = sites.get(creation.site)!;
    const operation = sites.get(item.site)!;
    const observed = [...(languages.get(item.lockId) ?? [])].sort();
    if (expectedLanguages.some((language) => !observed.includes(language))) continue;
    const key = JSON.stringify({ sources: sourceIds, toolchain: trace.bundle.toolchain,
      instrumentation: { name: trace.bundle.instrumentation.name, version: trace.bundle.instrumentation.version },
      recorder: trace.bundle.recorder, observer: evidence.compilerObserver, provider: { family: "glibc", buildId: provider.buildId },
      profile: evidence.observationProfile, cPreflight: evidence.cPreflight ?? null,
      mutex: { backend: "pthread", mode: creation.mode, size: creation.size, handoff: creation.handoff ?? null,
        storage: origin.site.closedInitSite ? "compiler-closed-init" : "compiler-closed-static",
        creation: origin.identity }, operation: { kind: operation.site.operation, site: operation.identity } });
    result.set(JSON.stringify([key, finding]), { key, kind: operation.site.operation, finding, languages: observed });
  }
  // A finding at the same operation cannot also serve as its own valid control
  const positiveKeys = new Set([...result.values()].filter(({ finding }) => finding).map(({ key }) => key));
  for (const [id, operation] of result) if (!operation.finding && positiveKeys.has(operation.key)) result.delete(id);
  if (!result.size) return null;
  return { observedLanguages: [...new Set([...languages.values()].flatMap((set) => [...set]))].sort(),
    operations: [...result.values()].sort((a, b) => a.key.localeCompare(b.key) || Number(a.finding) - Number(b.finding)) };
}

export function recordedMutexQualification(trace: ValidatedTrace,
  evidence?: NativeRecordingBundle): RecordedMutexQualification | null {
  if (!evidenceAuthority(trace, evidence).processComplete) return null;
  const candidates = recordedMutexOperationCandidates(trace, evidence);
  return candidates && { version: 1, ...candidates };
}
