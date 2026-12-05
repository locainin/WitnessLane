// Defines the request boundary for the bundled CLI helper
// Validates planner, build and normalization payloads
// Returns bounded errors on invalid requests

import { z } from "zod";
import { readRecording } from "../../src/core/recording";
import { parseUnambiguousJson } from "../../src/core/recording/input";
import { assessDetector } from "../../src/core/coverage/detector";
import { ProcessBoundaryMarkerSchema, validateNativeTraceValue } from "../../src/core/recording/native";
import { reviewRecording, reviewSummary } from "../../src/core/review/recording";
import { FAILED_CHECK_BYTES } from "../../src/core/evidence/failed-checks";
import { WaitSamplingFailureSchema } from "../../src/core/wait/native/analysis";
import { isAbsolute, join } from "node:path";
import { CapturePlanSchema } from "../../src/core/capture";
import { truncateText } from "../../src/core/text";
import { COMPILER_PASS_BYTES, COMPILER_SOURCE_BYTES, SOURCE_BYTES, SourceError } from "../../src/core/source/input";
import { prepareGeneric } from "../capture/generic/prepare";
import { CPreflightSchema } from "../../src/core/capture/c-preflight";
import { cSemanticAstBytes, cSemanticPreflight } from "../capture/generic/c-preflight/semantic";
import { normalizeCapture, verifyPlan } from "./normalize";
import { planSource } from "./plan";
import { CompilerInventorySchema } from "../../src/core/capture/compiler-inventory";
import { appendCompilerInventory, compilerInventory, compilerSites, reconcileAssertions } from "../capture/llvm-observer/inventory";
import { compilerFocus } from "../capture/llvm-observer/focus";
import { CaptureResourcesSchema, ObservationProfileSchema } from "../../src/core/capture/options";
import { RecordedBuildToolsSchema, RecordedBuildToolVersionsSchema, RecordedBuildUnitInputSchema,
  RecordedBuildAuxiliaryUnitInputSchema } from "../../src/core/recording/build-receipt";
import { captureBudget, inspectResources } from "../../src/server/resources/host";
import { readBoundedFile } from "../capture/files";
import { PROCESS_PROVIDER_PROFILE_SHA256 } from "../../src/core/capture/process-provider-obligation";
import { canonicalJson, sha256 } from "../../src/core/trace";
import { MixedPeerIdentitySchema, mixedProcessProviders } from "../capture/llvm-observer/mixed-process-provider";
import { readLinkerAudit } from "../capture/linker/audit";
import { digestCaptureFile, readCaptureBytes } from "../capture/files";
import { buildEnvironmentDescriptor, buildToolRoles } from "../capture/build/environment";
import { buildLinkDescriptor } from "../capture/build/link";
import { verifyPeerBindings } from "../capture/linker/peer-binding";
import { PeerLinkProofSchema, type PeerLinkProof } from "../../src/core/recording/peer-link-proof";
import { LaunchReceiptV2Schema } from "../../src/core/recording/launch-receipt-v2";
import { PrelaunchIdentitySchema } from "../../src/core/recording/prelaunch-identity";
import { AuxiliaryRoleSchema, RuntimeEffectsSchema, RuntimeIrEffectsSchema } from "../../src/core/capture/runtime-effects";
import { FilenameComparisonSchema } from "../../src/core/capture/c-preflight";

const bounded = (bytes: number) => z.string().max(bytes).refine((text) => new TextEncoder().encode(text).length <= bytes);
const identity = z.string().uuid();
const buildDigest = z.string().regex(/^[a-f0-9]{64}$/);
const absolutePath = bounded(4096).refine(isAbsolute);
const linkerAuditSchema = z.strictObject({ work: absolutePath, directory: absolutePath, linker: absolutePath, wrapper: absolutePath,
  linkerSha256: buildDigest, wrapperSha256: buildDigest, output: absolutePath });
const buildEnvironmentRequest = z.strictObject({ op: z.literal("build-environment-descriptor"), root: absolutePath,
  sysroot: absolutePath.optional(), profile: ObservationProfileSchema, target: z.literal("x86_64-unknown-linux-gnu"),
  tools: z.array(z.strictObject({ role: z.enum(buildToolRoles), path: absolutePath, sha256: buildDigest,
    versionLine: bounded(512).nullable(), versionSha256: buildDigest.nullable() })).min(1).max(8),
  commands: z.array(z.strictObject({ argv: z.array(bounded(4096).min(1)).min(1).max(4096),
    environment: z.array(z.tuple([bounded(128).min(1), bounded(4096)])).max(64) })).min(1).max(4096)
    .refine((items) => new TextEncoder().encode(JSON.stringify(items)).length <= 2_097_152) });
const buildLinkRequest = z.strictObject({ op: z.literal("build-link-descriptor"), linkerAudit: linkerAuditSchema,
  linkerVersion: bounded(512), linkerVersionSha256: buildDigest, profile: ObservationProfileSchema, target: z.literal("x86_64-unknown-linux-gnu"),
  interpreter: z.strictObject({ sha256: buildDigest, buildId: bounded(128), profileSha256: buildDigest }),
  known: z.array(z.strictObject({ path: absolutePath, role: z.union([AuxiliaryRoleSchema, z.enum(["c-object", "rust-object"])]),
    sha256: buildDigest })).min(1).max(10) });
const resourcesRequest = z.strictObject({ op: z.literal("capture-resources"), directory: bounded(4096).refine(isAbsolute) });
const planRequest = z.strictObject({ op: z.literal("plan"), source: bounded(SOURCE_BYTES), runId: identity, inspectionId: identity,
  selection: z.string().min(1).max(128).optional(), targetEnv: z.unknown().optional(), captureOptions: z.unknown().optional() });
const cPreflightRequest = z.strictObject({ op: z.literal("c-preflight"), plan: z.unknown(),
  sourceFile: bounded(4096).refine(isAbsolute), astBase64: z.string().max(Math.ceil(cSemanticAstBytes / 3) * 4),
  compilerSha256: z.string().regex(/^[a-f0-9]{64}$/), invocationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  dependenciesSha256: z.string().regex(/^[a-f0-9]{64}$/), baselineSha256: z.string().regex(/^[a-f0-9]{64}$/),
  filenameComparison: FilenameComparisonSchema.optional() });
const prepareRequest = z.strictObject({ op: z.literal("prepare"), plan: z.unknown(), mode: z.enum(["full", "compiler"]).optional(),
  cPreflight: CPreflightSchema.optional() });
const compilerPlanRequest = z.strictObject({ op: z.literal("compiler-plan"), plan: z.unknown(),
  outputs: z.array(z.strictObject({ language: z.enum(["c", "rust"]), text: bounded(2_097_152),
    identity: MixedPeerIdentitySchema.optional() })).min(1).max(2),
  cPreflight: CPreflightSchema.optional(), buildTools: RecordedBuildToolsSchema.optional(),
  runtimeOutputs: z.array(z.strictObject({ role: AuxiliaryRoleSchema, text: bounded(2_097_152) })).min(1).max(8).optional(),
  buildAuxiliaryUnits: z.array(RecordedBuildAuxiliaryUnitInputSchema).max(8).optional(),
  linkerAudit: linkerAuditSchema.optional() });
const outcome = z.strictObject({ pid: z.string().regex(/^[1-9][0-9]{0,19}$/), termination: z.enum(["exited", "signaled", "timeout", "unknown"]),
  code: z.string().max(32).nullable(), signal: z.string().max(32).nullable(), elapsedNs: z.string().regex(/^(0|[1-9][0-9]{0,19})$/) });
const runResult = z.strictObject({ command: z.array(bounded(4096)).min(1).max(64), execution: outcome,
  stdout: bounded(65_536), stderr: bounded(65_536), raw: bounded(2_097_152), stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(), rawTruncated: z.boolean(), native: bounded(2_097_152).optional(),
  nativeTruncated: z.boolean().optional(), tsan: z.strictObject({ text: bounded(65_536), truncated: z.boolean(), haltOnError: z.boolean().optional() }).optional(),
  failedChecks: z.strictObject({ text: bounded(FAILED_CHECK_BYTES), truncated: z.boolean() }).optional(),
  processBoundaryMarker: ProcessBoundaryMarkerSchema.optional(),
  controlledStop: z.boolean() });
const normalizeRequest = z.strictObject({ op: z.literal("normalize"), plan: z.unknown(), mode: z.enum(["instrumented", "sanitizer-only", "compiler"]),
  profile: ObservationProfileSchema.optional(),
  waitEvidence: bounded(262_144).optional(), waitSamplingFailure: WaitSamplingFailureSchema.optional(),
  runResult, sources: z.array(z.strictObject({ id: z.enum(["c", "rust"]), text: bounded(SOURCE_BYTES), file: bounded(2048).min(1) })).max(2),
  toolchain: bounded(512).min(1), buildCommands: z.array(z.array(bounded(2048).min(1)).min(1))
    .refine((commands) => new TextEncoder().encode(JSON.stringify(commands)).length <= 65_536).optional(),
  buildRoot: bounded(2048).min(1).optional(),
  buildDependencies: z.record(bounded(128).min(1), z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  buildTools: RecordedBuildToolsSchema.optional(), buildToolVersions: RecordedBuildToolVersionsSchema.optional(),
  buildUnits: z.array(RecordedBuildUnitInputSchema).max(2).optional(),
  buildAuxiliaryUnits: z.array(RecordedBuildAuxiliaryUnitInputSchema).max(8).optional(),
  buildLinkProof: PeerLinkProofSchema.optional(),
  launchReceipt: LaunchReceiptV2Schema.optional(),
  prelaunchIdentity: PrelaunchIdentitySchema.optional(),
  compilerInventory: CompilerInventorySchema.optional(), observerDiagnostic: bounded(512).optional(),
  compilerSources: z.strictObject({ pass: bounded(COMPILER_PASS_BYTES), bridge: bounded(COMPILER_SOURCE_BYTES) }).optional(),
  captureResources: CaptureResourcesSchema.optional(), binarySha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  cPreflight: CPreflightSchema.optional() });
const reviewRequest = z.strictObject({ op: z.literal("review"), recording: z.unknown(),
  provenance: z.enum(["imported", "supervised"]).optional() });
const validateRequest = z.strictObject({ op: z.literal("validate"), recording: z.unknown() });
const requestSchema = z.discriminatedUnion("op", [resourcesRequest, planRequest, cPreflightRequest, prepareRequest, compilerPlanRequest,
  buildEnvironmentRequest, buildLinkRequest, normalizeRequest, reviewRequest, validateRequest]);

function resourceBytes(value: bigint | null): number | null {
  return value === null || value > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(value);
}

export async function handleRequest(input: unknown): Promise<unknown> {
  try {
    const request = requestSchema.parse(input);
    if (request.op === "build-environment-descriptor") {
      for (const tool of request.tools) {
        if ((await digestCaptureFile(tool.path, 512 * 1024 * 1024)).hash !== tool.sha256) throw new Error("Build tool identity changed");
      }
      const canonical = canonicalJson(buildEnvironmentDescriptor(request));
      return { ok: true, canonical, sha256: await sha256(canonical) };
    }
    if (request.op === "build-link-descriptor") {
      const audit = await readLinkerAudit(request.linkerAudit);
      const image = await readCaptureBytes(request.linkerAudit.output, 512 * 1024 * 1024);
      const canonical = canonicalJson(buildLinkDescriptor({ archive: audit.reproduction, audit, image,
        work: request.linkerAudit.work, output: request.linkerAudit.output, linkerVersion: request.linkerVersion,
        linkerVersionSha256: request.linkerVersionSha256,
        profile: request.profile, target: request.target, interpreter: request.interpreter, known: request.known }));
      return { ok: true, canonical, sha256: await sha256(canonical) };
    }
    if (request.op === "capture-resources") {
      const snapshot = await inspectResources(request.directory);
      const budget = captureBudget(snapshot, 0n);
      return { ok: true, memoryAvailableBytes: resourceBytes(snapshot.memoryAvailableBytes),
        storageAvailableBytes: resourceBytes(snapshot.diskAvailableBytes), bufferBytes: resourceBytes(budget.bufferBytes),
        aggregateBytes: resourceBytes(budget.aggregateLimitBytes), reserveBytes: resourceBytes(budget.diskReserveBytes),
        diskBackedByMemory: snapshot.diskBackedByMemory };
    }
    if (request.op === "plan") return await planSource({ source: request.source, runId: request.runId, inspectionId: request.inspectionId,
      targetEnv: request.targetEnv, captureOptions: request.captureOptions,
      ...(request.selection === undefined ? {} : { selection: request.selection }) });
    if (request.op === "review" || request.op === "validate") {
      const recording = await readRecording(JSON.stringify(request.recording),
        request.op === "review" ? request.provenance ?? "imported" : "imported");
      if (request.op === "validate") return { ok: true,
        companion: recording.kind === "timeline" ? recording.companion?.status ?? null : null };
      return { ok: true, ...reviewSummary(reviewRecording(recording)) };
    }
    const plan = CapturePlanSchema.parse(request.plan);
    if (request.op === "c-preflight") {
      const checked = await verifyPlan(plan);
      if (!checked.units.c) throw new Error("C semantic preflight requires a C source unit");
      if (await readBoundedFile(request.sourceFile, SOURCE_BYTES) !== checked.units.c) throw new Error("C semantic preflight source changed");
      const bytes = Buffer.from(request.astBase64, "base64");
      if (bytes.length > cSemanticAstBytes || bytes.toString("base64") !== request.astBase64) throw new Error("Invalid C semantic preflight output");
      let ast: string;
      try { ast = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw new Error("Invalid C semantic preflight output"); }
      const { compilerSha256, invocationSha256, dependenciesSha256, baselineSha256, filenameComparison } = request;
      const sourceRange = checked.unitRanges.c;
      if (!sourceRange) throw new Error("C semantic preflight source range is missing");
      return { ok: true, cPreflight: await cSemanticPreflight(checked.units.c, request.sourceFile, ast,
        { compilerSha256, invocationSha256, dependenciesSha256, baselineSha256, ...(filenameComparison ? { filenameComparison } : {}) }, sourceRange) };
    }
    if (request.op === "prepare") {
      const checked = await verifyPlan(plan);
      const prepared = await prepareGeneric(checked, request.mode, request.cPreflight);
      return { ok: true, ...prepared, ...(request.mode === "compiler" && !prepared.probeDiagnostic
        ? { compilerFocus: compilerFocus(prepared.adapted, checked.captureOptions?.focus) } : {}) };
    }
    if (request.op === "compiler-plan") {
      const checked = await verifyPlan(plan);
      const prepared = await prepareGeneric(checked, "compiler", request.cPreflight);
      if (prepared.probeDiagnostic) throw new Error(prepared.probeDiagnostic);
      const inventory: ReturnType<typeof compilerInventory> = { sites: [], skipped: [] };
      const seen = new Set<string>();
      let outputs: { language: "c" | "rust"; text: string }[] = request.outputs;
      if (request.outputs.some(({ identity }) => identity !== undefined)) {
        if (!checked.units.c || !checked.units.rust || !request.buildTools?.rustc ||
            request.outputs.some(({ identity }) => !identity)) throw new Error("Mixed compiler identity is incomplete");
        const identities = request.outputs.map(({ language, text, identity }) => ({ language, text, identity: MixedPeerIdentitySchema.parse(identity) }));
        const [c, rust] = identities;
        if (!c || !rust || c.identity.compilerSha256 !== request.buildTools.clang ||
            rust.identity.compilerSha256 !== request.buildTools.rustc ||
            rust.identity.driverSha256 !== request.buildTools.rustDriver || c.identity.driverSha256 !== undefined) {
          throw new Error("Mixed compiler tools differ from the build receipt");
        }
        const merged = mixedProcessProviders(identities, { c: await sha256(prepared.adapted.source.c),
          rust: await sha256(prepared.adapted.source.rust) });
        outputs = merged.outputs;
        if (merged.evidence) inventory.processProviderEvidence = merged.evidence;
      }
      for (const output of outputs) {
        if (!checked.units[output.language] || seen.has(output.language)) throw new Error("Compiler output does not match source units");
        seen.add(output.language);
        const hasProviderReceipt = output.text.split("\n").some((line) => line.startsWith("WL_PROCESS_PROVIDER_"));
        const parsed = compilerInventory(output.text, output.language,
          hasProviderReceipt && output.language === "c" ? PROCESS_PROVIDER_PROFILE_SHA256 : undefined);
        if (parsed.processProviderEvidence?.count) {
          if (checked.units.rust) throw new Error("Mixed process provider effects are not analyzed");
          const sourceHash = await sha256(prepared.adapted.source.c);
          if (parsed.processProviderEvidence.obligations.some(({ sourceSha256 }) => sourceSha256 !== sourceHash)) {
            throw new Error("Process provider source binding differs");
          }
        }
        appendCompilerInventory(inventory, parsed, !checked.units.rust);
      }
      for (const language of ["c", "rust"] as const) if (checked.units[language] && !seen.has(language)) throw new Error("Compiler output is missing a source unit");
      if (request.runtimeOutputs) {
        // Runtime summaries must name the same helper IR and compiler as the build
        if (!request.buildTools || !request.buildAuxiliaryUnits || request.runtimeOutputs.length !== request.buildAuxiliaryUnits.length) {
          throw new Error("Runtime effect inputs are incomplete");
        }
        const units = request.runtimeOutputs.map(({ role, text }, index) => {
          const identity = request.buildAuxiliaryUnits?.[index];
          const effects = RuntimeIrEffectsSchema.parse(parseUnambiguousJson(text));
          if (!identity || identity.role !== role || identity.irSha256 !== effects.irSha256 ||
              identity.compilerSha256 !== (role === "rust-runtime" ? request.buildTools?.rustc : request.buildTools?.clang)) {
            throw new Error("Runtime effect input identity differs");
          }
          return { role, sourceSha256: identity.sourceSha256, irSha256: effects.irSha256,
            objectSha256: identity.objectSha256, archiveSha256: identity.archiveSha256,
            functions: effects.functions, calls: effects.calls };
        });
        inventory.runtimeEffects = RuntimeEffectsSchema.parse({ version: 1, complete: false, units });
        if (Buffer.byteLength(JSON.stringify(inventory.runtimeEffects)) > 2_097_152) throw new Error("Runtime effect inventory exceeds its limit");
      } else if (request.buildAuxiliaryUnits) throw new Error("Runtime effect outputs are missing");
      CompilerInventorySchema.parse(inventory);
      compilerSites(reconcileAssertions(prepared.adapted, inventory), inventory);
      let buildLinkProof: PeerLinkProof | undefined;
      const provider = inventory.processProviderEvidence;
      const peers = provider && "version" in provider ? provider.peerObligations ?? [] : [];
      if (peers.length && !request.linkerAudit) throw new Error("Mixed peer linker audit is required");
      if (request.linkerAudit) {
        // Check the retained link inputs before making any peer binding claim
        const audit = request.linkerAudit;
        if (audit.output !== join(audit.work, "compiler-target") ||
            request.buildTools?.linker !== audit.linkerSha256 || request.buildTools.linkerWrapper !== audit.wrapperSha256) {
          throw new Error("Mixed peer linker audit does not match the build");
        }
        const receipt = await readLinkerAudit(audit);
        const direct = peers.filter((peer) => peer.kind === "direct");
        if (direct.length) {
          const cPath = join(audit.work, "c.o"), rustPath = join(audit.work, "rust.o");
          const [c, rust, image] = await Promise.all([
            readCaptureBytes(cPath, 512 * 1024 * 1024), readCaptureBytes(rustPath, 512 * 1024 * 1024),
            readCaptureBytes(audit.output, 512 * 1024 * 1024),
          ]);
          buildLinkProof = PeerLinkProofSchema.parse(verifyPeerBindings(receipt,
            { c: { path: cPath, bytes: c }, rust: { path: rustPath, bytes: rust } }, image, direct));
        }
      }
      return { ok: true, compilerInventory: inventory, ...(buildLinkProof ? { buildLinkProof } : {}) };
    }
    const { native, nativeTruncated, ...result } = request.runResult;
    const recording = await normalizeCapture({ ...request, plan, runResult: { ...result,
      ...(native === undefined ? {} : { native }), ...(nativeTruncated === undefined ? {} : { nativeTruncated }) } });
    const validated = await validateNativeTraceValue(recording, "supervised");
    const detector = assessDetector(validated.envelope, validated);
    return { ok: true, recording, detectorStatus: detector.status, detectorObservation: detector.observation,
      processStatus: detector.process.status };
  } catch (error) {
    if (error instanceof z.ZodError) return { ok: false, code: "INVALID_REQUEST", message: "Request does not match the helper protocol" };
    const message = error instanceof Error ? error.message : "Helper operation failed";
    return { ok: false, code: error instanceof SourceError ? error.code : "HELPER_ERROR",
      message: truncateText(message.replace(/[\u0000-\u001f\u007f]/g, " "), 512) };
  }
}
