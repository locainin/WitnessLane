// Validates native recordings and detector reports
// Checks source maps, compiler inventories and report evidence
// Retains capture metadata alongside the validated timeline

import { z } from "zod";
import { FAILED_CHECK_BYTES, additionalFailedChecks, type RetainedFailedCheck } from "../evidence/failed-checks";
import { TargetEnvSchema, type TargetEnv } from "../capture/target-env";
import { RecordedCaptureOptionsSchema, CaptureResourcesSchema, ObservationProfileSchema, propertyMatchesSource, selectedPropertySpan,
  type RecordedCaptureOptions, type CaptureResources, type ObservationProfile } from "../capture/options";
import { canonicalJson, sha256, TraceError, validateTraceValue, type TraceBundle, type ValidatedTrace } from "../trace";
import type { RecordingProvenance } from "./input";
import { freezeSnapshot } from "../trace/snapshot";
import { assessProvenanceWire, provenanceEventsMatchRaw, rawHasProvenance, type ProvenanceWireAssessment } from "./provenance";
import { RecordedBuildReceiptSchema, recordedBuildReceipt, recordedBuildReceiptV1, recordedBuildRoot,
  recordedBuildAuditAuxiliariesMatch, type RecordedBuildReceipt } from "./build-receipt";
import { BuildProofV2Schema, buildProofConsistency, type BuildProofV2, type SemanticConsistency } from "./build-proof-v2";
import { peerLinkProofMatchesClaims } from "./peer-link-proof";
import { LaunchReceiptV2Schema, type LaunchReceiptV2 } from "./launch-receipt-v2";
import { PrelaunchIdentitySchema, interpreterMatchesObjects, type PrelaunchIdentity } from "./prelaunch-identity";
import { CPreflightSchema, cPreflightSourceMatches, type CPreflight } from "../capture/c-preflight";
import { maxDetectorReports } from "../evidence/tsan-report";
import { detectorSourceResolver } from "../evidence/detector-source-files";
export { detectorCoverageIncomplete } from "../coverage/detector";
import { assessNativeWaitSample, WaitSamplingFailureSchema, type NativeWaitSampleAssessment, type WaitSamplingFailure } from "../wait/native/analysis";
import { pthreadMutexCustodyFailures } from "../mutex/native/custody";
import { WaitCustodyRejectionSchema, type WaitCustodyRejection } from "../wait/native/custody-rejections";
import { CompilerInventorySchema, type CompilerInventory } from "../capture/compiler-inventory";
import { decodeNativeChannel } from "../journal/records";
import { validIndirectCallRaw } from "../evidence/indirect-calls";
import { validRaceOrdering, validRaceOrderingCandidate, RaceOrderingSchema, type RaceOrdering } from "../race/recorded/ordering";
import { processBoundaryCoverageGap } from "../coverage/process-boundary";

import { checkReports } from "./reports";
import { checkCompilerInventory, checkMutexJournal } from "./compiler-validation";
import { checkNativeWaitEvidence } from "./wait-validation";
import { nativeRecordingVersions, type NativeRecordingVersion } from "./version";
import { parseUnambiguousJson, utf8Exceeds } from "./input";

const id = z.string().min(1).max(128);
const boundedText = (limit: number) => z.string().max(limit).refine((value) => !utf8Exceeds(value, limit));
const range = z.strictObject({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative(),
  startLine: z.number().int().positive(), endLine: z.number().int().positive() });
const frame = z.strictObject({ function: z.string().max(512).nullable(), file: z.string().min(1).max(2048).nullable(),
  line: z.number().int().positive().nullable(), column: z.number().int().positive().nullable(), sourceId: id.nullable(), range: range.nullable() });
const access = z.strictObject({ id, mode: z.enum(["read", "write"]), size: z.number().int().positive().max(1_073_741_824),
  address: z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/), atomic: z.boolean(),
  threadId: id.nullable(), nativeThreadId: id.nullable(), frames: z.array(frame).max(64) });
const race = z.strictObject({ id, runId: id, kind: z.literal("data-race"), producer: z.literal("ThreadSanitizer"),
  producerVersion: id, raw: boundedText(262_144), sha256: z.string().regex(/^[a-f0-9]{64}$/), accesses: z.array(access).min(2).max(64) });
const wait = z.strictObject({ id, runId: id, kind: z.literal("active-wait-cycle"), producer: z.literal("linux-futex-snapshot"),
  producerVersion: id, raw: boundedText(262_144), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const report = z.discriminatedUnion("kind", [race, wait]);
const waitSample = z.strictObject({ producer: z.literal("linux-futex-snapshot"), producerVersion: z.literal("1"), raw: boundedText(262_144), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const waitSnapshot = waitSample.extend({ runId: id });
const output = z.strictObject({ stdout: boundedText(65_536), stderr: boundedText(65_536),
  truncated: z.strictObject({ stdout: z.boolean(), stderr: z.boolean() }) });
const rawChannel = z.strictObject({ text: boundedText(2_097_152), truncated: z.boolean() });
const rawChannels = z.strictObject({ events: rawChannel, native: rawChannel,
  failedChecks: z.strictObject({ text: boundedText(FAILED_CHECK_BYTES), truncated: z.boolean() }).optional(),
  tsan: z.strictObject({ text: boundedText(65_536), truncated: z.boolean(), haltOnError: z.boolean().optional() }).optional() });
const sourceFile = z.strictObject({ file: z.string().min(1).max(2048), sourceId: id,
  pathSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional() });
const copiedSpan = z.strictObject({ originalStart: z.number().int().nonnegative(), generatedStart: z.number().int().nonnegative(),
  length: z.number().int().positive() });
const sourceMap = z.strictObject({ sourceId: id, spans: z.array(copiedSpan).min(1).max(4096) });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const compilerObserver = z.strictObject({ llvm: z.literal("23.1.5"), passSha256: digest, bridgeSha256: digest });
export const ProcessBoundaryMarkerSchema = z.strictObject({ version: z.literal(1), observed: z.boolean() });
const untrustedReport = z.strictObject({ producer: id, text: boundedText(262_144) });
const schema = z.strictObject({ schemaVersion: z.literal(nativeRecordingVersions), timeline: z.unknown(), reports: z.array(report).max(maxDetectorReports),
  untrustedReports: z.array(untrustedReport).max(maxDetectorReports + 1).optional(),
  sourceFiles: z.array(sourceFile).max(32), output, rawChannels: rawChannels.optional(), sourceMaps: z.array(sourceMap).max(2).optional(),
  compilerInventory: CompilerInventorySchema.optional(), compilerObserver: compilerObserver.optional(), targetEnv: TargetEnvSchema.optional(),
  captureOptions: RecordedCaptureOptionsSchema.optional(), captureResources: CaptureResourcesSchema.optional(), binarySha256: digest.optional(),
  buildReceipt: RecordedBuildReceiptSchema.optional(), cPreflight: CPreflightSchema.optional(), buildProofV2: BuildProofV2Schema.optional(),
  launchReceipt: LaunchReceiptV2Schema.optional(),
  prelaunchIdentity: PrelaunchIdentitySchema.optional(),
  observationProfile: ObservationProfileSchema.optional(), waitSample: waitSample.optional(), waitSnapshot: waitSnapshot.optional(), waitSamplingFailure: WaitSamplingFailureSchema.optional(),
  waitCustodyRejection: WaitCustodyRejectionSchema.optional(), raceOrdering: RaceOrderingSchema.optional(),
  processBoundaryMarker: ProcessBoundaryMarkerSchema.optional() });

export type DetectorReport = z.infer<typeof report>;
export type DetectorAccess = z.infer<typeof access>;
export type DetectorFrame = z.infer<typeof frame>;
export type RecordedOutput = z.infer<typeof output>;
export type RawCaptureChannels = z.infer<typeof rawChannels>;
export type RecordedSourceMap = z.infer<typeof sourceMap>;
export type CompilerObserver = z.infer<typeof compilerObserver>;
export type NativeRecordingBundle = { schemaVersion: NativeRecordingVersion; timeline: TraceBundle; reports: DetectorReport[];
  untrustedReports?: z.infer<typeof untrustedReport>[] | undefined;
  sourceFiles: z.infer<typeof sourceFile>[]; output: RecordedOutput; rawChannels?: RawCaptureChannels | undefined;
  sourceMaps?: RecordedSourceMap[] | undefined; compilerInventory?: CompilerInventory | undefined;
  compilerObserver?: CompilerObserver | undefined; targetEnv?: TargetEnv | undefined; captureOptions?: RecordedCaptureOptions | undefined;
  buildReceipt?: RecordedBuildReceipt | undefined; cPreflight?: CPreflight | undefined; buildProofV2?: BuildProofV2 | undefined;
  launchReceipt?: LaunchReceiptV2 | undefined;
  prelaunchIdentity?: PrelaunchIdentity | undefined;
  captureResources?: CaptureResources | undefined; binarySha256?: string | undefined; observationProfile?: ObservationProfile | undefined;
  waitSample?: z.infer<typeof waitSample> | undefined; waitSnapshot?: z.infer<typeof waitSnapshot> | undefined; waitSamplingFailure?: WaitSamplingFailure | undefined; waitCustodyRejection?: WaitCustodyRejection | undefined;
  raceOrdering?: RaceOrdering | undefined; processBoundaryMarker?: z.infer<typeof ProcessBoundaryMarkerSchema> | undefined };

const validatedWaitJournals = new WeakMap<NativeRecordingBundle, string>();

// Read only an attachment that was bound to this exact immutable envelope
export function assessRetainedNativeWaitSample(evidence: NativeRecordingBundle): NativeWaitSampleAssessment | undefined {
  const journalSha256 = validatedWaitJournals.get(evidence);
  const attachment = evidence.waitSnapshot ?? evidence.waitSample;
  const journal = evidence.rawChannels?.native;
  if (!journalSha256 || !attachment || !journal) return undefined;
  const sites = new Set(evidence.timeline.siteMap.map(({ id }) => id));
  const decoded = decodeNativeChannel(journal, sites);
  if (decoded.status !== "valid") return undefined;
  let parsed: unknown;
  try { parsed = parseUnambiguousJson(attachment.raw); }
  catch { return undefined; }
  const targetPid = Number(evidence.timeline.process.nativeId);
  if (!Number.isSafeInteger(targetPid) || targetPid <= 0) return undefined;
  return assessNativeWaitSample(parsed, { sites, journal: journal.text,
    journalChannel: journal, journalTruncated: journal.truncated, verifiedJournalSha256: journalSha256,
    targetPid, unqualifiedLocks: new Set(pthreadMutexCustodyFailures(decoded.records, evidence).keys()) });
}

export function nativeRecordingSchemaVersion(timeline: TraceBundle, raw: string, tsan?: RawCaptureChannels["tsan"]): NativeRecordingVersion {
  const provenance = timeline.events.some((event) => event.kind === "provenance") || rawHasProvenance(raw);
  if (tsan?.haltOnError !== undefined) return provenance ? 6 : 5;
  return provenance ? 4 : 3;
}

export interface ValidatedNativeTrace extends ValidatedTrace {
  readonly envelope: NativeRecordingBundle;
  readonly unqualifiedRaceOrdering?: RaceOrdering;
  readonly reports: DetectorReport[];
  readonly diagnosticReports: readonly { readonly producer: string; readonly text: string }[];
  readonly additionalFailedChecks: readonly RetainedFailedCheck[];
  readonly invalidRetainedChecks?: true;
  readonly selectedPropertySiteId?: string;
  readonly output: RecordedOutput;
  readonly provenance: RecordingProvenance;
  readonly semanticConsistency: SemanticConsistency;
  readonly provenanceAssessment: ProvenanceWireAssessment;
}

function checkSourceMaps(maps: readonly RecordedSourceMap[], sources: TraceBundle["sources"]): void {
  const original = sources.find((source) => source.id === "original");
  const seen = new Set<string>(["original", "submitted"]);
  for (const map of maps) {
    const generated = sources.find((source) => source.id === map.sourceId);
    if (!original || !generated || seen.has(map.sourceId)) throw new TraceError("Invalid recorded source map");
    seen.add(map.sourceId);
    let originalEnd = 0;
    let generatedEnd = 0;
    // Validate text and monotonicity before using a copied span to link an authored line
    for (const { originalStart, generatedStart, length } of map.spans) {
      if (originalStart < originalEnd || generatedStart < generatedEnd) throw new TraceError("Invalid recorded source span");
      originalEnd = originalStart + length;
      generatedEnd = generatedStart + length;
      if (originalEnd > original.text.length || generatedEnd > generated.text.length ||
          original.text.slice(originalStart, originalEnd) !== generated.text.slice(generatedStart, generatedEnd)) {
        throw new TraceError("Invalid recorded source span");
      }
    }
  }
}

function diagnosticTimeline(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input) || !("supervisor" in input) ||
      !input.supervisor || typeof input.supervisor !== "object" || Array.isArray(input.supervisor) ||
      !("coverage" in input) || !input.coverage || typeof input.coverage !== "object" || Array.isArray(input.coverage)) {
    throw new TraceError("Invalid process boundary diagnostic recording");
  }
  const coverage = input.coverage;
  let memory: unknown;
  if ("memory" in coverage && coverage.memory && typeof coverage.memory === "object" && !Array.isArray(coverage.memory)) {
    const { droppedEvents: _droppedEvents, ...staticMemory } = coverage.memory as Record<string, unknown>;
    memory = { ...staticMemory, status: "incomplete" };
  } else if ("memory" in coverage) memory = coverage.memory;
  // A fork during a reserved slot can commit a child's bytes under the parent's identity
  return { ...input, threads: [], resourceInstances: [], calls: [], events: [], relations: [],
    coverage: { ...coverage, eventKinds: [], notes: "Process boundary observed; replay evidence was withheld.",
      ...("memory" in coverage ? { memory } : {}) },
    supervisor: { ...input.supervisor, completeness: "incomplete",
      reason: "Process boundary observed; normalized application evidence was withheld. Raw channels remain available for diagnosis." } };
}

export async function validateNativeTraceValue(input: unknown, provenance: RecordingProvenance): Promise<ValidatedNativeTrace> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    if (input !== null && typeof input === "object" && "raceOrdering" in input && !RaceOrderingSchema.safeParse(input.raceOrdering).success) {
      throw new TraceError("Invalid race ordering attachment");
    }
    throw new TraceError("Recording does not match a supported native schema version");
  }
  const custodyFailure = parsed.data.waitSamplingFailure === "candidate-custody-unqualified" ||
    parsed.data.waitSamplingFailure === "snapshot-custody-unqualified";
  const rejected = parsed.data.waitCustodyRejection;
  if (custodyFailure !== (rejected !== undefined) ||
      (rejected && new Set(rejected.mutexes.map(({ pid, lockId }) => `${pid}:${lockId}`)).size !== rejected.mutexes.length)) {
    throw new TraceError("Invalid wait custody rejection");
  }
  const { observationProfile, captureOptions, rawChannels, reports } = parsed.data;
  const policyVersion = parsed.data.schemaVersion === 5 || parsed.data.schemaVersion === 6;
  if (policyVersion !== (rawChannels?.tsan?.haltOnError !== undefined)) throw new TraceError("Detector policy does not match recording version");
  if (parsed.data.waitSnapshot && (parsed.data.waitSample || parsed.data.waitSamplingFailure || parsed.data.waitCustodyRejection ||
      reports.some(({ kind }) => kind === "active-wait-cycle"))) {
    throw new TraceError("Contradictory wait snapshot evidence");
  }
  if ((parsed.data.waitSamplingFailure && reports.some(({ kind }) => kind === "active-wait-cycle")) ||
      (parsed.data.waitSample && (parsed.data.waitSamplingFailure || parsed.data.waitCustodyRejection ||
        reports.some(({ kind }) => kind === "active-wait-cycle")))) {
    throw new TraceError("Contradictory wait sampling outcome");
  }
  if (captureOptions?.profile !== undefined && captureOptions.profile !== observationProfile) {
    throw new TraceError("Recording profile does not match its requested capture profile");
  }
  if (observationProfile === "observe" && (rawChannels?.tsan || reports.some(({ kind }) => kind === "data-race"))) {
    throw new TraceError("An observer-only recording cannot contain ThreadSanitizer evidence");
  }
  const boundaryObserved = parsed.data.processBoundaryMarker?.observed === true;
  if (!boundaryObserved && parsed.data.untrustedReports !== undefined) throw new TraceError("Untrusted reports require an observed process boundary");
  const timeline = await validateTraceValue(boundaryObserved ? diagnosticTimeline(parsed.data.timeline) : parsed.data.timeline,
    boundaryObserved || parsed.data.rawChannels?.events.truncated, parsed.data.compilerObserver);
  const hasProvenance = timeline.bundle.events.some((event) => event.kind === "provenance");
  const rawProvenance = rawHasProvenance(rawChannels?.events.text ?? "");
  const provenanceVersion = parsed.data.schemaVersion === 4 || parsed.data.schemaVersion === 6;
  if (!provenanceVersion && (hasProvenance || rawProvenance)) throw new TraceError("Provenance observations require a provenance recording version");
  if (provenanceVersion && !rawProvenance) throw new TraceError("Provenance recording has no retained raw observation");
  const provenanceBinding = provenanceVersion && !boundaryObserved && rawChannels
    ? provenanceEventsMatchRaw(timeline.bundle, rawChannels.events) : null;
  if (provenanceVersion && !boundaryObserved && (!rawChannels || provenanceBinding === "invalid")) {
    throw new TraceError("Provenance observations do not match retained raw evidence");
  }
  const provenanceAssessment = Object.freeze(assessProvenanceWire(timeline.bundle.events, timeline.bundle.threads, rawProvenance,
    boundaryObserved ? "Process boundary observed" : timeline.hasRepresentedEvidenceLoss || provenanceBinding === "incomplete" ? "Evidence loss" : null));
  if (parsed.data.cPreflight) {
    const original = timeline.bundle.sources.find(({ id }) => id === "original");
    const cOriginal = timeline.bundle.sources.find(({ id }) => id === "c-original");
    if (!original || !cOriginal || !timeline.bundle.sources.some(({ id }) => id === "c") ||
        (parsed.data.buildReceipt && parsed.data.buildReceipt.tools.clang !== parsed.data.cPreflight.compilerSha256) ||
        !cPreflightSourceMatches(parsed.data.cPreflight, original.text, cOriginal)) {
      throw new TraceError("C semantic preflight does not match recorded source");
    }
  }
  if (parsed.data.buildReceipt) {
    const receipt = parsed.data.buildReceipt;
    const audit = timeline.bundle.commandAudit;
    const root = audit && recordedBuildRoot(audit);
    if (receipt.version === 1) {
      const expected = audit && root && await recordedBuildReceiptV1(audit, root, receipt.dependencies, receipt.tools);
      if (!expected || expected.sha256 !== receipt.sha256 || JSON.stringify(expected.commands) !== JSON.stringify(receipt.commands)) {
        throw new TraceError("Invalid recorded build receipt");
      }
    } else {
      const { sha256: identity, ...body } = receipt;
      const languages = timeline.bundle.sources.filter(({ id }) => id === "c" || id === "rust");
      if (await sha256(canonicalJson(body)) !== identity ||
          receipt.units.some((unit) => !languages.some((source) => source.id === unit.language && source.sha256 === unit.sourceSha256)) ||
          (receipt.completeness.units && receipt.units.length !== languages.length) ||
          (receipt.executableSha256 !== null && receipt.executableSha256 !== parsed.data.binarySha256)) {
        throw new TraceError("Invalid recorded build receipt");
      }
      if (audit) {
        const units = receipt.units.map(({ invocationSha256: _invocationSha256, ...unit }) => unit);
        const expected = root && await recordedBuildReceipt(audit, root, receipt.dependencies, receipt.tools,
          { units, ...(receipt.executableSha256 ? { executableSha256: receipt.executableSha256 } : {}) });
        if (!expected || !root || !await recordedBuildAuditAuxiliariesMatch(audit, root, receipt) ||
            expected.invocationSha256 !== receipt.invocationSha256 ||
            canonicalJson(expected.units) !== canonicalJson(receipt.units) || expected.completeness.units !== receipt.completeness.units) {
          throw new TraceError("Invalid recorded build receipt");
        }
      }
    }
  }
  const boundaryProfiles = [...(parsed.data.compilerInventory?.processBoundaryProfiles ?? []),
    ...(parsed.data.compilerInventory?.processBoundaryProfilesV2 ?? [])];
  if ((boundaryProfiles.length && (!parsed.data.compilerObserver || boundaryProfiles.some((language) =>
      !timeline.bundle.sources.some(({ id }) => id === language)))) ||
      (parsed.data.processBoundaryMarker && (!parsed.data.compilerObserver || !parsed.data.compilerInventory || !rawChannels ||
        timeline.bundle.origin !== "native-recording"))) {
    throw new TraceError("Invalid process boundary marker evidence");
  }
  if (!parsed.data.compilerObserver && timeline.bundle.events.some((event) => event.heap !== undefined)) {
    throw new TraceError("Heap observations require compiler observer evidence");
  }
  if (timeline.bundle.events.some((event) => event.indirectCall) &&
      (!parsed.data.compilerObserver || !validIndirectCallRaw(timeline, rawChannels?.events.text))) {
    throw new TraceError("Indirect call observation does not match retained raw evidence");
  }
  const property = parsed.data.captureOptions?.property;
  let selectedPropertySiteId: string | undefined;
  if (property) {
    const original = timeline.bundle.sources.find((source) => source.id === "original");
    if (!original || !propertyMatchesSource(property, original)) throw new TraceError("Property selection does not match the original source");
    const { start, end } = selectedPropertySpan(original.text, property);
    const sites = timeline.bundle.siteMap.filter((site) => site.checkKind === "predicate" && site.original?.sourceId === original.id &&
      site.original.range.start === start && site.original.range.end === end);
    if (sites.length !== 1 || !sites[0]) throw new TraceError("Property selection does not match a unique recorded predicate site");
    selectedPropertySiteId = sites[0].id;
  }
  if (parsed.data.compilerInventory) await checkCompilerInventory(parsed.data.compilerInventory, timeline.bundle, parsed.data);
  const receipt = parsed.data.buildReceipt;
  const runtime = parsed.data.compilerInventory?.runtimeEffects;
  if (runtime && (receipt?.version !== 2 || runtime.units.some((item) => !receipt.auxiliaryUnits.some((unit) =>
    unit.role === item.role && unit.sourceSha256 === item.sourceSha256 && unit.irSha256 === item.irSha256 &&
    unit.objectSha256 === item.objectSha256 && unit.archiveSha256 === item.archiveSha256)))) {
    throw new TraceError("Invalid runtime effect binding");
  }
  if (receipt?.version === 2 && receipt.linkProof) {
    const provider = parsed.data.compilerInventory?.processProviderEvidence;
    if (!provider || !("version" in provider) || !provider.peerObligations ||
        !peerLinkProofMatchesClaims(receipt.linkProof, provider.peerObligations)) throw new TraceError("Invalid peer link binding");
  }
  const launch = parsed.data.launchReceipt;
  const prelaunch = parsed.data.prelaunchIdentity;
  if (prelaunch && (prelaunch.runId !== timeline.bundle.runId || prelaunch.executableSha256 !== parsed.data.binarySha256 ||
      receipt?.version !== 2 || receipt.executableSha256 !== prelaunch.executableSha256)) {
    throw new TraceError("Invalid prelaunch identity binding");
  }
  if (launch) {
    const executable = launch.objects.find(({ role }) => role === "executable");
    const expected = parsed.data.buildProofV2?.expectedLaunch?.objects;
    if (launch.runId !== timeline.bundle.runId || launch.pid !== timeline.bundle.process.nativeId ||
        launch.executableSha256 !== parsed.data.binarySha256 || receipt?.version !== 2 ||
        receipt.executableSha256 !== launch.executableSha256 || executable?.sha256 !== launch.executableSha256 ||
        (prelaunch && !interpreterMatchesObjects(prelaunch, launch.objects)) ||
        (expected && (launch.objects.some((item) => !expected.some((candidate) => canonicalJson(candidate) === canonicalJson(item))) ||
          expected.some((item) => item.required && !launch.objects.some((candidate) => canonicalJson(candidate) === canonicalJson(item)))))) {
      throw new TraceError("Invalid launch observation binding");
    }
  }
  if (!boundaryObserved && parsed.data.compilerInventory && rawChannels?.native) checkMutexJournal(parsed.data.compilerInventory, timeline.bundle, rawChannels.native);
  const waitJournalSha256 = !boundaryObserved && (parsed.data.waitSample || parsed.data.waitSnapshot)
    ? await checkNativeWaitEvidence(parsed.data, timeline.bundle) : undefined;
  const observer = parsed.data.compilerObserver;
  if (observer && (!parsed.data.compilerInventory ||
      timeline.bundle.sources.find(({ id }) => id === "compiler-pass-cpp")?.sha256 !== observer.passSha256 ||
      timeline.bundle.sources.find(({ id }) => id === "compiler-probe-c")?.sha256 !== observer.bridgeSha256)) {
    throw new TraceError("Invalid compiler observer provenance");
  }
  if (parsed.data.sourceMaps) checkSourceMaps(parsed.data.sourceMaps, timeline.bundle.sources);
  const sourceIds = new Set(timeline.bundle.sources.map((source) => source.id));
  const files = new Map<string, string>();
  for (const item of parsed.data.sourceFiles) {
    if (files.has(item.file) || !sourceIds.has(item.sourceId)) throw new TraceError("Invalid recorded source file mapping");
    files.set(item.file, item.sourceId);
  }
  // A detector report is retained only after its run, source and raw text match
  const retainedReports = boundaryObserved ? parsed.data.reports.filter((report) => report.kind === "data-race") : parsed.data.reports;
  await checkReports(retainedReports, timeline.bundle, files,
    detectorSourceResolver(parsed.data.sourceFiles), parsed.data.output, parsed.data.rawChannels);
  // Boundary records do not become replay events or establish thread ordering
  let checks: readonly RetainedFailedCheck[];
  let invalidRetainedChecks = false;
  try {
    const retained = additionalFailedChecks(parsed.data.rawChannels?.failedChecks?.text ?? "", timeline.bundle,
      timeline.hasRepresentedEvidenceLoss || timeline.bundle.supervisor.completeness !== "complete");
    checks = retained.checks;
    invalidRetainedChecks = retained.unbound;
  } catch (error) {
    if (!boundaryObserved || !(error instanceof TraceError)) throw error;
    // A boundary can corrupt the channel; preserve its bytes without assigning findings
    checks = [];
    invalidRetainedChecks = true;
  }
  const { raceOrdering: _raceOrdering, reports: capturedReports, waitSample, waitSnapshot, waitSamplingFailure: _waitSamplingFailure,
    waitCustodyRejection: _waitCustodyRejection,
    untrustedReports, ...diagnostic } = parsed.data;
  const diagnosticReports = boundaryObserved ? [
    ...(untrustedReports ?? []),
    ...capturedReports.filter(({ kind }) => kind !== "data-race").map(({ producer, raw }) => ({ producer, text: raw })),
    ...(waitSample ? [{ producer: waitSample.producer, text: waitSample.raw }] : []),
    ...(waitSnapshot ? [{ producer: waitSnapshot.producer, text: waitSnapshot.raw }] : []),
  ] : [];
  if (diagnosticReports.length > maxDetectorReports + 1) throw new TraceError("Too many untrusted reports");
  let envelope: NativeRecordingBundle = boundaryObserved
    ? { ...diagnostic, timeline: timeline.bundle, reports: retainedReports, ...(diagnosticReports.length ? { untrustedReports: diagnosticReports } : {}) }
    : { ...parsed.data, timeline: timeline.bundle };
  const semanticConsistency = await buildProofConsistency(timeline.bundle, envelope);
  let unqualifiedRaceOrdering: RaceOrdering | undefined;
  // Replay the saved picture before placing it on either evidence path
  if (envelope.raceOrdering) {
    const context = { ...timeline, envelope, semanticConsistency, provenance };
    if (processBoundaryCoverageGap(envelope, context)) {
      if (!validRaceOrderingCandidate(context, envelope, envelope.raceOrdering)) throw new TraceError("Invalid race ordering evidence");
      const { raceOrdering, ...remaining } = envelope;
      unqualifiedRaceOrdering = raceOrdering;
      envelope = remaining;
    } else if (!validRaceOrdering(context, envelope, envelope.raceOrdering)) throw new TraceError("Invalid race ordering evidence");
  }
  freezeSnapshot(envelope);
  freezeSnapshot(unqualifiedRaceOrdering);
  if (waitJournalSha256) validatedWaitJournals.set(envelope, waitJournalSha256);
  freezeSnapshot(diagnosticReports);
  return Object.freeze({ ...timeline, envelope, reports: envelope.reports, diagnosticReports, additionalFailedChecks: checks, output: envelope.output, provenance, semanticConsistency, provenanceAssessment,
    ...(unqualifiedRaceOrdering ? { unqualifiedRaceOrdering } : {}),
    ...(invalidRetainedChecks ? { invalidRetainedChecks: true as const } : {}),
    ...(selectedPropertySiteId === undefined ? {} : { selectedPropertySiteId }),
    ...(envelope.binarySha256 === undefined ? {} : { binarySha256: envelope.binarySha256 }) });
}
