// Normalizes CLI capture channels into the viewer recording
// Reuses source planning and generic native evidence mapping
// Validates the artifact before returning it to the CLI

import { validateNativeWaitSnapshot, type WaitSamplingFailure } from "../../src/core/wait/native/analysis";
import { decodeNativeJournal } from "../../src/core/journal/records";
import { sha256 } from "../../src/core/trace";
import { parseUnambiguousJson } from "../../src/core/recording/input";
import { CapturePlanSchema, type SourceCapturePlan } from "../../src/core/capture";
import { SourceError } from "../../src/core/source/input";
import { nativeRecordingSchemaVersion, type NativeRecordingBundle, type RawCaptureChannels } from "../../src/core/recording/native";
import { genericBundle, type RecordedSource } from "../capture/generic/bundle";
import { commandAudit } from "../capture/bundle";
import { recordedBuildReceipt, type RecordedBuildTools, type RecordedBuildToolVersions,
  type RecordedBuildUnitInput, type RecordedBuildAuxiliaryUnitInput } from "../../src/core/recording/build-receipt";
import type { PeerLinkProof } from "../../src/core/recording/peer-link-proof";
import type { LaunchReceiptV2 } from "../../src/core/recording/launch-receipt-v2";
import type { PrelaunchIdentity } from "../../src/core/recording/prelaunch-identity";
import { prepareCapturedRecording } from "../capture/bundle";
import { prepareGeneric, sanitizerOnly } from "../capture/generic/prepare";
import type { CPreflight } from "../../src/core/capture/c-preflight";
import { reconcileAssertions } from "../capture/llvm-observer/inventory";
import { tsanReports } from "../capture/generic/tsan";
import type { RunResult } from "../capture/supervisor";
import { planSource } from "./plan";
import { CompilerInventorySchema, type CompilerInventory } from "../../src/core/capture/compiler-inventory";
import type { CaptureResources, ObservationProfile } from "../../src/core/capture/options";

export interface NormalizeRequest {
  plan: SourceCapturePlan;
  mode: "instrumented" | "sanitizer-only" | "compiler";
  profile?: ObservationProfile | undefined;
  runResult: RunResult & { tsan?: RawCaptureChannels["tsan"] };
  sources: RecordedSource[];
  toolchain: string;
  waitEvidence?: string | undefined;
  waitSamplingFailure?: WaitSamplingFailure | undefined;
  buildCommands?: string[][] | undefined;
  buildRoot?: string | undefined;
  buildDependencies?: Record<string, string> | undefined;
  buildTools?: RecordedBuildTools | undefined;
  buildToolVersions?: RecordedBuildToolVersions | undefined;
  buildUnits?: RecordedBuildUnitInput[] | undefined;
  buildAuxiliaryUnits?: RecordedBuildAuxiliaryUnitInput[] | undefined;
  buildLinkProof?: PeerLinkProof | undefined;
  launchReceipt?: LaunchReceiptV2 | undefined;
  prelaunchIdentity?: PrelaunchIdentity | undefined;
  compilerInventory?: CompilerInventory | undefined;
  observerDiagnostic?: string | undefined;
  compilerSources?: { pass: string; bridge: string } | undefined;
  captureResources?: CaptureResources | undefined;
  binarySha256?: string | undefined;
  cPreflight?: CPreflight | undefined;
}

export async function verifyPlan(input: SourceCapturePlan): Promise<SourceCapturePlan> {
  const plan = CapturePlanSchema.parse(input);
  const foreign = plan.host === "c" ? "rust" : "c";
  const range = plan.unitRanges[foreign];
  const checked = await planSource({ source: plan.submittedText, runId: plan.runId, inspectionId: plan.inspectionId,
    selection: range ? `region:${foreign}:${range.start}:${range.end}` : "none", targetEnv: plan.targetEnv,
    captureOptions: plan.captureOptions });
  if (!checked.ok) throw new SourceError(checked.code, checked.message);
  if (checked.plan.host !== plan.host || checked.plan.sourceHash !== plan.sourceHash ||
      checked.plan.canonicalText !== plan.canonicalText || checked.plan.units.c !== plan.units.c ||
      checked.plan.units.rust !== plan.units.rust || JSON.stringify(checked.plan.unitRanges) !== JSON.stringify(plan.unitRanges)) {
    throw new Error("Source plan does not match the submitted document");
  }
  return plan;
}

function checkSources(plan: SourceCapturePlan, compiled: { c: string; rust: string }, sources: RecordedSource[]): void {
  const seen = new Set<string>();
  for (const source of sources) {
    if ((source.id !== "c" && source.id !== "rust") || !source.file || seen.has(source.id) ||
        !plan.units[source.id] || source.text !== compiled[source.id]) {
      throw new Error("Compiled source does not match its capture plan");
    }
    seen.add(source.id);
  }
  for (const language of ["c", "rust"] as const) {
    if (plan.units[language] && !seen.has(language)) throw new Error("Compiled source does not match its capture plan");
  }
}

export async function normalizeCapture(request: NormalizeRequest): Promise<NativeRecordingBundle> {
  const plan = await verifyPlan(request.plan);
  const profile = request.profile;
  if (profile !== plan.captureOptions?.profile) throw new Error("Executed profile does not match the capture plan");
  if (profile !== undefined && request.mode !== "compiler") throw new Error("The requested profile requires compiler observation");
  if ((request.mode === "compiler") !== (request.compilerInventory !== undefined)) throw new Error("Compiler inventory does not match capture mode");
  if ((request.mode === "compiler") !== (request.compilerSources !== undefined)) throw new Error("Compiler source snapshots do not match capture mode");
  const inventory = request.compilerInventory === undefined ? undefined : CompilerInventorySchema.parse(request.compilerInventory);
  const initial = await prepareGeneric(plan, request.mode === "compiler" ? "compiler" : "full", request.cPreflight);
  if (request.cPreflight && initial.probeDiagnostic) throw new Error(initial.probeDiagnostic);
  let prepared = initial.adapted;
  if (inventory) prepared = reconcileAssertions(prepared, inventory);
  const adapted = request.mode !== "sanitizer-only" ? prepared :
    sanitizerOnly(plan, "Source-operation probes were not installed for this run", prepared.metadata.siteMap);
  checkSources(plan, adapted.source, request.sources);
  const { runResult: result, toolchain } = request;
  const compilerSources: RecordedSource[] = request.compilerSources ? [
    { id: "compiler-pass-cpp", text: request.compilerSources.pass, file: null },
    { id: "compiler-probe-c", text: request.compilerSources.bridge, file: null },
  ] : [];
  const originalC = request.cPreflight ? [{ id: "c-original", text: plan.units.c, file: null }] : [];
  const bundle = await genericBundle(adapted, plan.runId, plan.submittedText, toolchain, result,
    [...request.sources, ...compilerSources, ...originalC], inventory);
  const { timeline, sourceFiles } = bundle;
  if (request.observerDiagnostic) timeline.coverage.notes = [request.observerDiagnostic, timeline.coverage.notes].join("; ").slice(0, 512);
  if (request.buildCommands) timeline.commandAudit = commandAudit(plan.runId,
    request.buildCommands.map((command) => ({ command })), result);
  let buildReceipt: NativeRecordingBundle["buildReceipt"];
  if (request.buildRoot !== undefined || request.buildDependencies !== undefined || request.buildTools !== undefined ||
      request.buildToolVersions !== undefined || request.buildUnits !== undefined || request.buildAuxiliaryUnits !== undefined ||
      request.buildLinkProof !== undefined) {
    if (!timeline.commandAudit || !request.buildRoot || !request.buildDependencies || !request.buildTools) throw new Error("Incomplete build receipt");
    buildReceipt = await recordedBuildReceipt(timeline.commandAudit, request.buildRoot, request.buildDependencies, request.buildTools,
      { ...(request.buildUnits ? { units: request.buildUnits } : {}),
        ...(request.buildAuxiliaryUnits ? { auxiliaryUnits: request.buildAuxiliaryUnits } : {}),
        ...(request.buildToolVersions ? { toolVersions: request.buildToolVersions } : {}),
        ...(request.buildLinkProof ? { linkProof: request.buildLinkProof } : {}),
        ...(request.binarySha256 ? { executableSha256: request.binarySha256 } : {}) }) ?? undefined;
    if (!buildReceipt) throw new Error("Invalid build receipt");
    // Keep the transient command audit out of the retained recording
    delete timeline.commandAudit;
  }
  if (profile === "observe" && result.tsan) throw new Error("Observer-only capture returned detector evidence");
  const tsan = profile === "observe" ? undefined : result.tsan ?? { text: "", truncated: true };
  if (request.buildRoot) {
    // A path digest keeps report-to-source matching without storing host filenames
    bundle.sourceFiles = await Promise.all(sourceFiles.map(async ({ file, sourceId }) => ({
      file: `source-${sourceId}`, sourceId,
      pathSha256: sourceFiles.filter((item) => item.file === file).length === 1 ? await sha256(file) : null,
    })));
    // Keep unmapped report paths private even when no source file is eligible
    if (!bundle.sourceFiles.length) bundle.sourceFiles = [{ file: "source-original", sourceId: "original", pathSha256: null }];
  }
  const reports: NativeRecordingBundle["reports"] = tsan
    ? await tsanReports(tsan.text, plan.runId, toolchain, timeline.sources, bundle.sourceFiles) : [];
  if (request.buildRoot && reports.length === 0) {
    bundle.sourceFiles = sourceFiles.map(({ sourceId }) => ({ file: `source-${sourceId}`, sourceId }));
  }
  const compilerObserver = request.compilerSources ? { llvm: "23.1.5" as const,
    passSha256: await sha256(request.compilerSources.pass), bridgeSha256: await sha256(request.compilerSources.bridge) } : undefined;
  let waitSamplingFailure = request.waitSamplingFailure;
  let waitSnapshot: NativeRecordingBundle["waitSnapshot"];
  if (request.waitEvidence && result.execution.termination === "timeout" && !result.nativeTruncated && !result.processBoundaryMarker?.observed) {
    let evidence: unknown;
    try { evidence = parseUnambiguousJson(request.waitEvidence); } catch { evidence = null; }
    const sites = new Set(timeline.siteMap.map((site) => site.id));
    const journal = result.native === undefined ? null : decodeNativeJournal(result.native, sites, false);
    const verifiedJournalSha256 = result.native === undefined ? undefined : await sha256(result.native);
    const context = { sites, journal: result.native ?? "", journalTruncated: result.nativeTruncated ?? false,
      targetPid: Number(result.execution.pid), unqualifiedLocks: new Set<string>(), verifiedJournalSha256 };
    const valid = journal?.status === "valid" && journal.records.every((record) => record.pid === result.execution.pid) &&
      validateNativeWaitSnapshot(evidence, context);
    if (valid) {
      // Keep the stopped state before asking the analyzer what it means
      waitSnapshot = { runId: plan.runId, producer: "linux-futex-snapshot", producerVersion: "1",
        raw: request.waitEvidence, sha256: await sha256(request.waitEvidence) };
      waitSamplingFailure = undefined;
    } else {
      waitSamplingFailure = "snapshot-rejected";
    }
  }
  const recording: NativeRecordingBundle = { schemaVersion: nativeRecordingSchemaVersion(timeline, result.raw, tsan), ...bundle, reports, ...(compilerObserver ? { compilerObserver } : {}), targetEnv: plan.targetEnv ?? [],
    ...(buildReceipt ? { buildReceipt } : {}), ...(request.cPreflight ? { cPreflight: request.cPreflight } : {}),
    ...(request.launchReceipt ? { launchReceipt: request.launchReceipt } : {}),
    ...(request.prelaunchIdentity ? { prelaunchIdentity: request.prelaunchIdentity } : {}),
    ...(result.processBoundaryMarker ? { processBoundaryMarker: result.processBoundaryMarker } : {}),
    ...(waitSamplingFailure ? { waitSamplingFailure } : {}),
    ...(waitSnapshot ? { waitSnapshot } : {}),
    ...(profile ? { observationProfile: profile } : {}),
    ...(plan.captureOptions ? { captureOptions: plan.captureOptions } : {}),
    ...(request.captureResources ? { captureResources: request.captureResources } : {}),
    ...(request.binarySha256 ? { binarySha256: request.binarySha256 } : {}),
    output: { stdout: result.stdout, stderr: result.stderr, truncated: { stdout: result.stdoutTruncated, stderr: result.stderrTruncated } },
    rawChannels: { events: { text: result.raw, truncated: result.rawTruncated },
      native: { text: result.native ?? "", truncated: result.nativeTruncated ?? false }, failedChecks: result.failedChecks,
      ...(tsan ? { tsan } : {}) } };
  // Use the browser's importer so retained output has the same evidence checks
  const { validated } = await prepareCapturedRecording(recording);
  if (validated.native?.envelope.processBoundaryMarker?.observed) return validated.native.envelope;
  const raceOrdering = validated.native?.envelope.raceOrdering ?? validated.native?.unqualifiedRaceOrdering;
  if (raceOrdering) recording.raceOrdering = raceOrdering;
  return recording;
}
