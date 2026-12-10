// Identifies the heap operations actually evaluated in a retained native recording
// Cross-run keys use source and compiler semantics instead of addresses or event IDs

import { compilerSiteId, type CompilerSite } from "../../../src/core/capture/compiler-inventory";
import type { HeapAnalysis, HeapEvaluation } from "../../../src/core/heap/analyze";
import type { HeapAllocation, HeapEvidence, HeapEvent, HeapRuleId } from "../../../src/core/heap/evidence";
import { projectHeapEvidence, type HeapProjection } from "../../../src/core/heap/recorded/projection";
import type { NativeRecordingBundle, RecordedSourceMap, ValidatedNativeTrace } from "../../../src/core/recording/native";
import type { ValidatedTrace } from "../../../src/core/trace";
import { cPreflightQualified } from "../../../src/core/coverage/c-preflight";
import { evidenceAuthority } from "../../../src/core/authority";

type Language = "c" | "rust";
interface SourceIdentity { readonly id: string; readonly sha256: string }
export interface RecordedHeapOperationCandidates {
  readonly observedLanguages: readonly Language[];
  readonly operations: readonly { readonly rule: HeapRuleId; readonly key: string; readonly eventId: string; readonly finding: boolean;
    readonly languages: readonly Language[] }[];
}
export interface RecordedHeapQualification extends RecordedHeapOperationCandidates { readonly version: 1 }
type Operation = RecordedHeapOperationCandidates["operations"][number];
type HeapOperation = Extract<HeapEvent, { kind: "heapaccess" | "heapfreeattempt" }>;

function copiedSite(site: ValidatedTrace["bundle"]["siteMap"][number], map: RecordedSourceMap | undefined): boolean {
  if (!site.original || site.original.sourceId !== "original" || !map) return false;
  const spans = map.spans;
  let left = 0;
  let right = spans.length;
  // Recorded source spans are validated and sorted by generated offset
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (spans[middle]!.generatedStart <= site.range.start) left = middle + 1;
    else right = middle;
  }
  const span = spans[left - 1];
  if (!span || site.range.end > span.generatedStart + span.length) return false;
  const start = span.originalStart + site.range.start - span.generatedStart;
  return site.original.range.start === start && site.original.range.end === start + site.range.end - site.range.start;
}

function siteIdentity(site: CompilerSite | undefined, sites: ReadonlyMap<string, ValidatedTrace["bundle"]["siteMap"][number]>,
  maps: ReadonlyMap<string, RecordedSourceMap>): string | null {
  if (!site || !["heapallocate", "heapfree", "heapaccess"].includes(site.kind)) return null;
  const mapped = sites.get(compilerSiteId(site));
  if (!mapped?.original || !copiedSite(mapped, maps.get(site.language))) return null;
  const { id: _id, ...semantics } = site;
  return JSON.stringify({ semantics, original: mapped.original.range });
}

function qualificationSites(trace: ValidatedTrace, evidence: NativeRecordingBundle) {
  const sites = new Map(evidence.compilerInventory!.sites.map((site) => [compilerSiteId(site), site]));
  const mapped = new Map(trace.bundle.siteMap.map((site) => [site.id, site]));
  const maps = new Map((evidence.sourceMaps ?? []).map((map) => [map.sourceId, map]));
  const semantics = new Map([...sites].map(([id, site]) => [id, siteIdentity(site, mapped, maps)]));
  const counts = new Map<string, number>();
  for (const value of semantics.values()) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  const identity = (id: string | null): string | null => {
    const site = id ? sites.get(id) : undefined;
    const semantic = id ? semantics.get(id) : undefined;
    return site && semantic && counts.get(semantic) === 1 ? JSON.stringify({ id: compilerSiteId(site), semantic }) : null;
  };
  return { sites, identity };
}

type QualificationSites = ReturnType<typeof qualificationSites>;

interface OperationContext {
  readonly trace: ValidatedTrace;
  readonly evidence: NativeRecordingBundle;
  readonly sources: readonly SourceIdentity[];
  readonly sites: QualificationSites;
  readonly events: ReadonlyMap<string, HeapEvent>;
  readonly allocations: ReadonlyMap<string, HeapAllocation>;
  readonly findings: ReadonlySet<string>;
  readonly repeatedReleases: ReadonlySet<string>;
  readonly unresolvedAddresses: readonly bigint[];
}

function operationKey(evaluation: HeapEvaluation, allocation: HeapAllocation, event: HeapOperation, context: OperationContext): string | null {
  const allocationSite = context.sites.identity(allocation.siteId);
  const operationSite = context.sites.identity(event.siteId);
  if (!allocationSite || !operationSite) return null;
  const decisiveRelease = releaseIdentity(evaluation, event, context);
  if (evaluation.rule !== "invalid-free" && !decisiveRelease) return null;
  const operation = event.kind === "heapaccess" ? { kind: event.kind, mode: event.heap.mode,
    widthBytes: event.heap.widthBytes, atomicity: event.heap.atomicity } :
    { kind: event.kind, allocator: event.heap.allocator, operation: event.heap.operation ?? "free" };
  return JSON.stringify({ rule: evaluation.rule, sources: context.sources, toolchain: context.trace.bundle.toolchain,
    instrumentation: { name: context.trace.bundle.instrumentation.name, version: context.trace.bundle.instrumentation.version },
    observer: context.evidence.compilerObserver, profile: context.evidence.observationProfile, cPreflight: context.evidence.cPreflight ?? null,
    allocation: { site: allocationSite, allocator: allocation.heap.allocator, size: allocation.heap.size,
      layout: allocation.heap.layout ?? null }, decisiveRelease, operation: { site: operationSite, ...operation } });
}

function releaseIdentity(evaluation: HeapEvaluation, event: HeapOperation, context: OperationContext) {
  // The evaluator selects a completed release and proves its order for this operation
  if (evaluation.rule === "invalid-free" || !evaluation.releaseEventId) return null;
  const release = context.events.get(evaluation.releaseEventId);
  if (release?.kind !== "heapfreeattempt" ||
      (release.heap.allocator !== "c-malloc" && release.heap.allocator !== "rust-global") ||
      release.heap.allocationId !== event.heap.allocationId) return null;
  const site = context.sites.identity(release.siteId);
  if (!site) return null;
  return { site, allocator: release.heap.allocator, operation: release.heap.operation ?? "free",
    layout: release.heap.layout ?? null };
}

function qualificationOperation(evaluation: HeapEvaluation, context: OperationContext,
  supportingLanguages: ReadonlyMap<string, ReadonlySet<Language>>): Operation | null {
  const event = heapOperation(context.events.get(evaluation.eventId));
  const generation = event?.heap.allocationId;
  if (!event || !generation) return null;
  const allocation = context.allocations.get(generation);
  if (!allocation || (allocation.heap.allocator !== "c-malloc" && allocation.heap.allocator !== "rust-global")) return null;
  const supervisor = context.trace.bundle.supervisor;
  if (!evaluation.finding && (context.trace.hasRepresentedEvidenceLoss || supervisor.termination !== "exited" ||
      supervisor.code !== "0")) return null;
  if (!evaluationAllowed(evaluation, allocation, event, context)) return null;
  const key = operationKey(evaluation, allocation, event, context);
  if (!key) return null;
  const release = evaluation.rule !== "invalid-free" && evaluation.releaseEventId
    ? context.events.get(evaluation.releaseEventId) : undefined;
  // The operation and evaluated accesses establish its language route
  const languages = new Set([allocation.siteId, event.siteId, release?.siteId].flatMap((id) => {
    const site = id ? context.sites.sites.get(id) : undefined;
    return site ? [site.language] : [];
  }));
  for (const language of supportingLanguages.get(generation) ?? []) languages.add(language);
  return { rule: evaluation.rule, key, eventId: event.id, finding: evaluation.finding, languages: [...languages].sort() };
}

function heapOperation(event: HeapEvent | undefined): HeapOperation | null {
  return event && (event.kind === "heapaccess" || event.kind === "heapfreeattempt") ? event : null;
}

function evaluationAllowed(evaluation: HeapEvaluation, allocation: HeapAllocation, event: HeapOperation, context: OperationContext): boolean {
  // An unresolved pointer can affect its allocation or the operation's address
  if (unresolvedAtEvidence(allocation, event, context.unresolvedAddresses)) return false;
  if (!evaluation.finding && evaluation.rule === "invalid-free") {
    return !context.repeatedReleases.has(JSON.stringify([event.heap.allocationId, event.siteId]));
  }
  if (!evaluation.finding) return true;
  // Positive operations must also survive the detector's retained finding limit
  return context.findings.has(JSON.stringify([evaluation.rule, evaluation.eventId]));
}

function evaluatedAccessLanguages(result: HeapAnalysis, context: OperationContext): ReadonlyMap<string, ReadonlySet<Language>> {
  const generations = new Map<string, Set<Language>>();
  for (const evaluation of result.evaluations) {
    if (evaluation.rule !== "heap-use-after-free") continue;
    const event = heapOperation(context.events.get(evaluation.eventId));
    const generation = event?.heap.allocationId;
    if (!event || event.kind !== "heapaccess" || !generation) continue;
    const allocation = context.allocations.get(generation);
    if (!allocation || (allocation.heap.allocator !== "c-malloc" && allocation.heap.allocator !== "rust-global") ||
        !context.sites.identity(allocation.siteId) ||
        !context.sites.identity(event.siteId) || !evaluationAllowed(evaluation, allocation, event, context) ||
        ((evaluation.finding || evaluation.releaseEventId) && !releaseIdentity(evaluation, event, context))) continue;
    const site = event.siteId ? context.sites.sites.get(event.siteId) : undefined;
    if (!site) continue;
    const languages = generations.get(generation) ?? new Set<Language>();
    languages.add(site.language);
    generations.set(generation, languages);
  }
  return generations;
}

function unresolvedInRange(start: bigint, end: bigint, addresses: readonly bigint[]): boolean {
  let left = 0;
  let right = addresses.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (addresses[middle]! < start) left = middle + 1;
    else right = middle;
  }
  return left < addresses.length && addresses[left]! < end;
}

function unresolvedAtEvidence(allocation: HeapAllocation, event: HeapOperation, addresses: readonly bigint[]): boolean {
  const allocationStart = BigInt(allocation.heap.address);
  const size = BigInt(allocation.heap.size);
  const operationStart = BigInt(event.heap.address);
  const operationSize = event.kind === "heapaccess" ? BigInt(event.heap.widthBytes) : 1n;
  return unresolvedInRange(allocationStart, allocationStart + (size || 1n), addresses) ||
    unresolvedInRange(operationStart, operationStart + operationSize, addresses);
}

function operationContext(trace: ValidatedTrace, evidence: NativeRecordingBundle, sources: readonly SourceIdentity[],
  sites: QualificationSites, input: HeapEvidence, result: HeapAnalysis): OperationContext {
  const events = new Map(input.events.map((event) => [event.id, event]));
  const repeatedReleases = new Set(result.evaluations.flatMap((evaluation) => {
    if (evaluation.rule !== "double-free" || !evaluation.finding) return [];
    const event = events.get(evaluation.eventId);
    return event?.kind === "heapfreeattempt" ? [JSON.stringify([event.heap.allocationId, event.siteId])] : [];
  }));
  return { trace, evidence, sources, sites, events, repeatedReleases,
    allocations: new Map(input.events.flatMap((event): [string, HeapAllocation][] =>
      event.kind === "heapallocate" ? [[event.heap.allocationId, event]] : [])),
    findings: new Set(result.rules.flatMap(({ rule, findings }) =>
      findings.map(({ attemptEventId }) => JSON.stringify([rule, attemptEventId])))),
    unresolvedAddresses: input.events.flatMap((event) => event.kind === "heapfreeattempt" &&
      event.heap.allocationId === null && event.heap.address !== "0" && !event.heap.provenance &&
      (event.heap.allocator === null || event.heap.allocator === "c-malloc" || event.heap.allocator === "rust-global") ? [BigInt(event.heap.address)] : [])
      .sort((a, b) => a < b ? -1 : a > b ? 1 : 0) };
}

function nativeEvidence(trace: ValidatedTrace, evidence?: NativeRecordingBundle): evidence is NativeRecordingBundle {
  if (!("envelope" in trace) || (trace as ValidatedNativeTrace).envelope !== evidence || evidence?.timeline !== trace.bundle) return false;
  return nativeProfile(trace, evidence) && cPreflightQualified(trace, evidence);
}

function nativeProfile(trace: ValidatedTrace, evidence: NativeRecordingBundle): boolean {
  return !!evidence.compilerObserver && !!evidence.compilerInventory && !!evidence.rawChannels &&
    evidence.observationProfile === "observe" && !evidence.captureOptions?.focus && !evidence.rawChannels.tsan &&
    !evidence.rawChannels.events.truncated && !evidence.rawChannels.native.truncated && trace.bundle.origin === "native-recording";
}

function sourceIdentities(trace: ValidatedTrace): readonly SourceIdentity[] | null {
  const sources = trace.bundle.sources.filter(({ id }) => id === "original" || id === "submitted" || id === "c" || id === "rust")
    .map(({ id, sha256 }) => ({ id, sha256 })).sort((a, b) => a.id.localeCompare(b.id));
  return sources.some(({ id }) => id === "original") && sources.some(({ id }) => id === "c" || id === "rust") ? sources : null;
}

function validProjection(projection: HeapProjection): projection is Extract<HeapProjection, { input: HeapEvidence }> {
  return !("checks" in projection) && !projection.firstUnbound && !projection.firstOmitted &&
    !projection.anchorLimit && projection.result.runId !== null;
}

// These candidates still need process-boundary proof before use as qualification
export function recordedHeapOperationCandidates(trace: ValidatedTrace,
  evidence?: NativeRecordingBundle): RecordedHeapOperationCandidates | null {
  if (!nativeEvidence(trace, evidence)) return null;
  const sources = sourceIdentities(trace);
  if (!sources) return null;
  const projection = projectHeapEvidence(trace, evidence.rawChannels, evidence);
  if (!validProjection(projection)) return null;
  const { input, result } = projection;
  const sites = qualificationSites(trace, evidence);
  const context = operationContext(trace, evidence, sources, sites, input, result);
  const supportingLanguages = evaluatedAccessLanguages(result, context);
  const operations = new Map<string, Operation>();
  for (const evaluation of result.evaluations) {
    const entry = qualificationOperation(evaluation, context, supportingLanguages);
    if (entry) operations.set(JSON.stringify([entry.key, entry.eventId, entry.finding, entry.languages]), entry);
  }
  return { observedLanguages: [...new Set([...operations.values()].flatMap((item) => item.languages))].sort(),
    operations: [...operations.values()]
    .sort((a, b) => a.key.localeCompare(b.key) || a.eventId.localeCompare(b.eventId) || Number(a.finding) - Number(b.finding)) };
}

export function recordedHeapQualification(trace: ValidatedTrace,
  evidence?: NativeRecordingBundle): RecordedHeapQualification | null {
  if (!evidenceAuthority(trace, evidence).processComplete) return null;
  const candidates = recordedHeapOperationCandidates(trace, evidence);
  return candidates && { version: 1, ...candidates };
}
