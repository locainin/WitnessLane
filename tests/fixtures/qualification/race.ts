// Describes the exact compiler/storage pairs assessed by native race analysis
// Lets release qualification match a faulty run to the same ordered control

import { compilerSiteId, type CompilerSite } from "../../../src/core/capture/compiler-inventory";
import { cPreflightQualified } from "../../../src/core/coverage/c-preflight";
import type { NativeAccess, NativeRaceInput } from "../../../src/core/race/native/model";
import type { NativeThreadHandoff } from "../../../src/core/thread/native/handoffs";
import { raceQualificationEvidence, type RaceQualificationCandidates } from "./race-evidence";
import { recordedNativeRaceModel } from "../../../src/core/race/recorded/native-model";
import type { NativeRecordingBundle, ValidatedNativeTrace } from "../../../src/core/recording/native";
import type { TraceBundle, ValidatedTrace } from "../../../src/core/trace";

type TraceSite = TraceBundle["siteMap"][number];
type RaceQualificationCandidate = RaceQualificationCandidates & { readonly binding: {
  readonly sources: readonly { readonly id: string; readonly sha256: string }[];
  readonly buildSha256: string;
  readonly observer: NonNullable<NativeRecordingBundle["compilerObserver"]>;
  readonly sites: readonly { readonly id: string; readonly sourceId: string; readonly sourceSha256: string;
    readonly generatedRange: TraceSite["range"]; readonly original: NonNullable<TraceSite["original"]>;
    readonly compiler: CompilerSite }[];
} };
type BoundRaceQualification = RaceQualificationCandidate & { readonly version: 4 };

function siteSemantics(site: CompilerSite | undefined,
  sourceHashes: ReadonlyMap<"c" | "rust", string>): string | null {
  if (!site || !["valueread", "valuewrite"].includes(site.kind) || !("storage" in site) || !site.storage) return null;
  const sourceSha256 = sourceHashes.get(site.language);
  if (!sourceSha256) return null;
  return JSON.stringify({ language: site.language, sourceSha256, functionName: site.functionName, line: site.line,
    column: site.column, kind: site.kind, widthBytes: site.widthBytes, atomic: site.atomic, volatile: site.volatile,
    storage: site.storage });
}

function accessSite(site: CompilerSite | undefined,
  ambiguous: ReadonlySet<string>, sourceHashes: ReadonlyMap<"c" | "rust", string>, linked: ReadonlySet<string>):
  { readonly key: string; readonly language: "c" | "rust" } | null {
  const semantics = siteSemantics(site, sourceHashes);
  if (!site || !semantics || ambiguous.has(semantics) || !linked.has(compilerSiteId(site))) return null;
  // Compiler IDs are compared only after duplicate source identities are rejected
  const key = JSON.stringify({ id: compilerSiteId(site), semantics });
  return { key, language: site.language };
}

function pairIdentity(first: NativeAccess, second: NativeAccess,
  sites: ReadonlyMap<string, CompilerSite>, ambiguous: ReadonlySet<string>, linked: ReadonlySet<string>,
  sourceHashes: ReadonlyMap<"c" | "rust", string>, recording: string): {
    readonly key: string; readonly languages: readonly ["c" | "rust", "c" | "rust"]
  } | null {
  const left = accessSite(sites.get(first.site), ambiguous, sourceHashes, linked);
  const right = accessSite(sites.get(second.site), ambiguous, sourceHashes, linked);
  if (!left || !right) return null;
  const endpoints = [left.key, right.key].sort();
  const languages = [left.language, right.language].sort() as ["c" | "rust", "c" | "rust"];
  return { key: JSON.stringify({ recording, endpoints }), languages };
}

function recordingSources(trace: ValidatedTrace): { id: string; sha256: string }[] {
  return trace.bundle.sources.filter(({ id }) =>
    id === "original" || id === "submitted" || id === "c-original" || id === "c" || id === "rust")
    .map(({ id, sha256 }) => ({ id, sha256 })).sort((a, b) => a.id.localeCompare(b.id));
}

function recordingIdentity(trace: ValidatedTrace, evidence: NativeRecordingBundle,
  sources: readonly { readonly id: string; readonly sha256: string }[]): string | null {
  if (!evidence.compilerObserver || !evidence.buildReceipt || evidence.observationProfile !== "observe" ||
      evidence.captureOptions?.profile !== "observe" || evidence.captureOptions.focus || evidence.rawChannels?.tsan) return null;
  if (!sources.some(({ id }) => id === "original") || !sources.some(({ id }) => id === "c" || id === "rust") ||
      (sources.some(({ id }) => id === "rust") && !evidence.buildReceipt.tools.rustc)) return null;
  return JSON.stringify({ sources, toolchain: trace.bundle.toolchain, recorder: trace.bundle.recorder,
    instrumentation: trace.bundle.instrumentation,
    observer: evidence.compilerObserver, profile: evidence.observationProfile, build: evidence.buildReceipt.sha256,
    cPreflight: evidence.cPreflight ?? null });
}

export function recordedRaceQualification(trace: ValidatedTrace,
  evidence?: NativeRecordingBundle): BoundRaceQualification | null {
  if (!("envelope" in trace) || (trace as ValidatedNativeTrace).envelope !== evidence ||
      evidence?.timeline !== trace.bundle || !cPreflightQualified(trace, evidence)) return null;
  const model = recordedNativeRaceModel(trace, evidence);
  if (!model || "coverageGap" in model) return null;
  const candidate = raceQualificationCandidate(trace, evidence, model);
  return candidate ? { version: 4, ...candidate } : null;
}

// Identity and occurrence matching alone do not qualify a recording
export function raceQualificationCandidate(trace: ValidatedTrace, evidence: NativeRecordingBundle,
  model: { readonly input: NativeRaceInput; readonly handoffs: readonly NativeThreadHandoff[] }): RaceQualificationCandidate | null {
  const sources = recordingSources(trace);
  const recording = recordingIdentity(trace, evidence, sources);
  if (!evidence.compilerInventory || !evidence.buildReceipt || !evidence.compilerObserver || !recording) return null;
  const sites = new Map(evidence.compilerInventory.sites.map((site) => [compilerSiteId(site), site]));
  const sourceHashes = new Map(trace.bundle.sources.flatMap(({ id, sha256 }) =>
    id === "c" || id === "rust" ? [[id, sha256] as const] : []));
  const sourceMaps = new Map(evidence.sourceMaps?.map((map) => [map.sourceId, map.spans]));
  const linked = new Set(trace.bundle.siteMap.flatMap((site) => {
    if (site.original?.sourceId !== "original") return [];
    const spans = sourceMaps.get(site.sourceId);
    if (!spans) return [];
    let left = 0;
    let right = spans.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (spans[middle]!.generatedStart <= site.range.start) left = middle + 1;
      else right = middle;
    }
    const span = spans[left - 1];
    if (!span || site.range.end > span.generatedStart + span.length) return [];
    const original = site.original.range;
    const start = span.originalStart + site.range.start - span.generatedStart;
    return original.start === start && original.end === start + site.range.end - site.range.start ? [site.id] : [];
  }));
  const counts = new Map<string, number>();
  for (const site of evidence.compilerInventory.sites) {
    const semantics = siteSemantics(site, sourceHashes);
    if (semantics) counts.set(semantics, (counts.get(semantics) ?? 0) + 1);
  }
  const ambiguous = new Set([...counts].filter(([, count]) => count > 1).map(([semantics]) => semantics));
  // Preserve each occurrence even when several pairs share one route
  const result = raceQualificationEvidence(model.input, model.handoffs, (first, second) =>
    pairIdentity(first, second, sites, ambiguous, linked, sourceHashes, recording));
  if (!result) return null;
  const accesses = new Map(model.input.events.filter((event): event is NativeAccess => event.kind === "access")
    .map((event) => [event.id, event]));
  const mapEntries = new Map(trace.bundle.siteMap.map((site) => [site.id, site]));
  const siteIds = new Set(result.pairs.flatMap(({ firstEventId, secondEventId }) =>
    [accesses.get(firstEventId)!.site, accesses.get(secondEventId)!.site]));
  const bindingSites: RaceQualificationCandidate["binding"]["sites"][number][] = [];
  for (const id of [...siteIds].sort()) {
    const compiler = sites.get(id);
    const mapping = mapEntries.get(id);
    const sourceSha256 = compiler && sourceHashes.get(compiler.language);
    if (!compiler || !mapping?.original || mapping.sourceId !== compiler.language || !sourceSha256) return null;
    bindingSites.push({ id, sourceId: mapping.sourceId, sourceSha256, generatedRange: mapping.range,
      original: mapping.original, compiler });
  }
  return { ...result, binding: { sources, buildSha256: evidence.buildReceipt.sha256,
    observer: evidence.compilerObserver, sites: bindingSites } };
}
