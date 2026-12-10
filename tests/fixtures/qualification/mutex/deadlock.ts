// Binds frozen wait edges to source operations and their observed mutex lifetime
// Keeps positive cycles separate while collecting independently sampled control edges

import { compilerSiteId, isPthreadOperation, isRustMutexOperation, type CompilerSite } from "../../../../src/core/capture/compiler-inventory";
import { moduleCoverage } from "../../../../src/core/coverage/module";
import { journalReplayOrders } from "../../../../src/core/evidence/native-access-context";
import { pthreadMutexCustodyFailures } from "../../../../src/core/mutex/native/custody";
import { parseNativeWaitReportCycles, type NativeWaitCycle, type NativeWaitEdge } from "../../../../src/core/wait/native/analysis";
import { decodeNativeChannel, decodeNativeJournal, type NativeObservation } from "../../../../src/core/journal/records";
import { evidenceAuthority } from "../../../../src/core/authority";
import { cPreflightQualified } from "../../../../src/core/coverage/c-preflight";
import { mappedBoundary, providerReceipt } from "./evidence";
import { assessRetainedNativeWaitSample } from "../../../../src/core/recording/native";
import type { NativeRecordingBundle, ValidatedNativeTrace } from "../../../../src/core/recording/native";
import type { ValidatedTrace } from "../../../../src/core/trace";
import { parseUnambiguousJson } from "../../../../src/core/recording/input";

type MutexSite = Extract<CompilerSite, { kind: "pthread" | "rust-mutex" }>;
type Creation = Extract<NativeObservation, { kind: "lock-created" }>;
export interface RecordedDeadlockCandidates {
  readonly cycles: readonly { readonly edges: readonly string[] }[];
  readonly controls: readonly string[];
}
export interface RecordedDeadlockQualification extends RecordedDeadlockCandidates { readonly version: 1 }

function qualifiedSites(trace: ValidatedTrace, evidence: NativeRecordingBundle) {
  const locations = new Map(trace.bundle.siteMap.map((site) => [site.id, site]));
  const maps = new Map((evidence.sourceMaps ?? []).map((map) => [map.sourceId, map]));
  const entries = evidence.compilerInventory!.sites.filter((site): site is MutexSite => site.kind === "pthread" || site.kind === "rust-mutex");
  const values = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const site of entries) {
    const id = compilerSiteId(site);
    const compiled = locations.get(id);
    const authoredId = site.kind === "pthread" ? site.closedInitSite ?? site.closedLockSite ?? site.closedUnlockSite ?? site.closedDestroySite : undefined;
    const authored = authoredId ? locations.get(authoredId) : compiled;
    const map = maps.get(site.language);
    if (!compiled?.original || !authored?.original || authored.original.sourceId !== "original" || !map ||
        compiled.original.range.start !== authored.original.range.start || compiled.original.range.end !== authored.original.range.end ||
        !mappedBoundary(authored.range.start, authored.original.range.start, map) ||
        !mappedBoundary(authored.range.end, authored.original.range.end, map)) continue;
    const { id: _id, ...meaning } = site;
    const value = JSON.stringify({ meaning, original: authored.original.range });
    values.set(id, value);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return new Map(entries.flatMap((site): [string, { site: MutexSite; identity: string }][] => {
    const id = compilerSiteId(site);
    const value = values.get(id);
    return value && counts.get(value) === 1 ? [[id, { site, identity: JSON.stringify({ id, meaning: value }) }]] : [];
  }));
}

function descriptorBuilder(trace: ValidatedTrace, evidence: NativeRecordingBundle, records: readonly NativeObservation[],
  provider: NonNullable<ReturnType<typeof providerReceipt>>) {
  const sites = qualifiedSites(trace, evidence);
  const creations = records.filter((record): record is Creation => record.kind === "lock-created");
  const counts = new Map<string, number>();
  for (const record of creations) counts.set(record.site, (counts.get(record.site) ?? 0) + 1);
  const byLock = new Map(creations.map((record) => [`${record.pid}:${record.lockId}`, record]));
  const failures = pthreadMutexCustodyFailures(records, evidence);
  const sources = trace.bundle.sources.filter(({ id }) => ["original", "submitted", "c", "rust"].includes(id))
    .map(({ id, sha256 }) => ({ id, sha256 })).sort((a, b) => a.id.localeCompare(b.id));
  if (!sources.some(({ id }) => id === "original") || !sources.some(({ id }) => id === "c" || id === "rust")) return null;
  const binding = { sources, toolchain: trace.bundle.toolchain,
    instrumentation: { name: trace.bundle.instrumentation.name, version: trace.bundle.instrumentation.version },
    recorder: trace.bundle.recorder, observer: evidence.compilerObserver, provider: { family: "glibc", buildId: provider.buildId },
    profile: evidence.observationProfile, cPreflight: evidence.cPreflight ?? null };
  return (edge: NativeWaitEdge): string | null => {
    const creation = byLock.get(`${edge.pid}:${edge.lockId}`);
    const origin = creation && sites.get(creation.site);
    const request = sites.get(edge.requestSite);
    const owner = sites.get(edge.acquisitionSite);
    if (!creation || !origin || !request || !owner || creation.site !== edge.modeSite || creation.mode !== edge.mode ||
        creation.address !== edge.address || creation.size !== edge.size || failures.has(`${edge.pid}:${edge.lockId}`)) return null;
    // C closed-storage proofs require the separate C thread and provider receipt
    if (!provider.cThreadCustody && [origin, request, owner].some(({ site }) => site.language === "c")) return null;
    if (creation.mode === "rust-std-mutex") {
      if (origin.site.kind !== "rust-mutex" || request.site.kind !== "rust-mutex" || owner.site.kind !== "rust-mutex") return null;
    } else {
      const closed = origin.site.kind === "pthread" && (origin.site.closedInitSite || origin.site.rustPthreadCustody ||
        ((origin.site.closedLockSite || origin.site.peerClosedSite) && creation.mode === "pthread-default" && creation.handoff === "normal-private-v1"));
      if (!closed || counts.get(creation.site) !== 1 || request.site.kind !== "pthread" || owner.site.kind !== "pthread" ||
          creation.mode === "pthread-unknown") return null;
    }
    if (request.site.operation !== (request.site.kind === "pthread" ? "pthread_mutex_lock" : "rust-mutex-lock")) return null;
    const acquisition = records.filter((record) => record.kind === "lock-acquired" && record.pid === String(edge.pid) &&
      record.tid === String(edge.ownerTid) && record.lockId === edge.lockId && record.site === edge.acquisitionSite).at(-1);
    if (!records.some((record) => record.kind === "lock-request" && record.pid === String(edge.pid) &&
        record.tid === String(edge.waiterTid) && record.lockId === edge.lockId && record.site === edge.requestSite) ||
        acquisition?.status !== "0") return null;
    return JSON.stringify({ ...binding, mutex: { mode: creation.mode, size: creation.size, handoff: creation.handoff ?? null,
      creation: origin.identity }, request: request.identity, acquisition: owner.identity });
  };
}

function parsedJournal(raw: string, retained: string): string | null {
  try {
    const value = parseUnambiguousJson(raw);
    if (!value || typeof value !== "object" || !("schemaVersion" in value)) return null;
    if (value.schemaVersion === 1 && "probes" in value && typeof value.probes === "string") return value.probes;
    return value.schemaVersion === 2 ? retained : null;
  } catch { return null; }
}

// These candidates still need process-boundary proof before use as qualification
export function recordedDeadlockCandidates(trace: ValidatedTrace,
  evidence?: NativeRecordingBundle): RecordedDeadlockCandidates | null {
  if (!("envelope" in trace) || (trace as ValidatedNativeTrace).envelope !== evidence || evidence?.timeline !== trace.bundle ||
      trace.bundle.origin !== "native-recording" || !evidence.compilerObserver || !evidence.compilerInventory || !evidence.rawChannels ||
      evidence.observationProfile !== "observe" || evidence.captureOptions?.focus || evidence.rawChannels.tsan) return null;
  if (!cPreflightQualified(trace, evidence)) return null;
  const channels = evidence.rawChannels;
  const provider = providerReceipt(trace, channels.events.text);
  if (!provider) return null;
  const sites = new Set(trace.bundle.siteMap.map(({ id }) => id));
  const retained = decodeNativeChannel(channels.native, sites);
  if (channels.events.truncated || retained.status !== "valid") return null;
  const orders = journalReplayOrders(trace, channels, retained.records);
  const eventThreads = new Set(trace.bundle.events.map(({ threadId }) => threadId));
  const recordedThreads = new Set(trace.bundle.threads.filter(({ id }) => eventThreads.has(id)).map(({ nativeId }) => nativeId));
  // Each journal participant needs a bound event as well as a complete local order
  if (!orders || orders.size !== trace.bundle.events.length || retained.records.some(({ tid }) => !recordedThreads.has(tid))) return null;
  const cycles: { edges: string[] }[] = [];
  const addCycles = (observed: readonly NativeWaitCycle[], records: readonly NativeObservation[]) => {
    const describe = descriptorBuilder(trace, evidence, records, provider);
    if (!describe) return;
    for (const cycle of observed) {
      const edges = cycle.edges.map(describe);
      if (edges.every((edge): edge is string => edge !== null)) cycles.push({ edges: [...new Set(edges)].sort() });
    }
  };
  for (const report of evidence.reports) {
    if (report.kind !== "active-wait-cycle" || report.producerVersion !== "1") continue;
    const journal = parsedJournal(report.raw, channels.native.text);
    if (journal === null) continue;
    const decoded = journal === channels.native.text ? retained : decodeNativeJournal(journal, sites, false);
    if (decoded.status !== "valid") continue;
    addCycles(parseNativeWaitReportCycles(report.raw, sites, channels.native.text), decoded.records);
  }
  const controls: string[] = [];
  const assessment = assessRetainedNativeWaitSample(evidence);
  if (assessment?.kind === "cycle") addCycles(assessment.cycles, retained.records);
  else if (assessment?.kind === "sampled" && !moduleCoverage(trace, evidence) &&
      !evidence.compilerInventory.skipped.some(({ operation }) =>
        isPthreadOperation(operation) || isRustMutexOperation(operation) || operation === "rust-indirect-call")) {
    const describe = descriptorBuilder(trace, evidence, retained.records, provider);
    if (describe) {
      for (const edge of assessment.edges) {
        const key = describe(edge);
        if (key) controls.push(key);
      }
    }
  }
  return cycles.length || controls.length ? { cycles, controls: [...new Set(controls)].sort() } : null;
}

export function recordedDeadlockQualification(trace: ValidatedTrace,
  evidence?: NativeRecordingBundle): RecordedDeadlockQualification | null {
  if (!evidenceAuthority(trace, evidence).processComplete) return null;
  const candidates = recordedDeadlockCandidates(trace, evidence);
  return candidates && { version: 1, ...candidates };
}
