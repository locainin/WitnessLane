// Runs a generic capture inside the isolated worker
// Stages source, builds the target and collects native evidence
// Validates the recording before publishing the worker result

import { constants } from "node:fs";
import { access, chown, lstat, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SourceCapturePlan, CaptureWorkerResult } from "../../../src/core/capture";
import { lockRecorderFailureReason } from "../records";
import { compilerSiteId } from "../../../src/core/capture/compiler-inventory";
import { sha256 } from "../../../src/core/trace";
import { nativeRecordingSchemaVersion, type NativeRecordingBundle, type RawCaptureChannels } from "../../../src/core/recording/native";
import { COMPILER_PASS_BYTES, COMPILER_SOURCE_BYTES, SOURCE_BYTES } from "../../../src/core/source/input";
import { recordingOutcome } from "../../../src/server/capture-outcome";
import { buildCommand, type BuildContext } from "../build/command";
import { commandAudit } from "../bundle";
import { recordedBuildReceipt, type RecordedBuildTools, type RecordedBuildToolVersions } from "../../../src/core/recording/build-receipt";
import { digestCaptureFile } from "../files";
import { pinDirectory, readBoundedFile, replaceCaptureFile } from "../files";
import type { RunContext } from "../run-plan";
import { run, type RunResult } from "../supervisor";
import { prepareCapturedRecording } from "../bundle";
import { buildCompilerObserver } from "../llvm-observer/build";
import { compilerBridgeSource, compilerPassSource } from "../llvm-observer/source";
import { compilerSites, reconcileAssertions } from "../llvm-observer/inventory";
import { compilerFocus } from "../llvm-observer/focus";
import { UnsupportedCapture } from "../source-edits";
import { buildGeneric } from "./build";
import { genericBundle, type RecordedSource } from "./bundle";
import type { GenericResult } from "./model";
import { prepareGeneric } from "./prepare";
import { runCPreflight } from "./c-preflight/run";
import type { CPreflight } from "../../../src/core/capture/c-preflight";
import { tsanReports } from "./tsan";
import { collectTsanOutput } from "./tsan";
import { tsanHaltOnError } from "../guest-support";
import { waitMonitor } from "./wait/monitor";

const replayPreviewBytes = 512 * 1024;

// These trusted helpers are recorded with the same hashes as the compiled text
const assets = [
  ["native/recorder/witness.c", "witness.c", "recorder-c"],
  ["native/recorder/witness-events.c", "witness-events.c", "recorder-events-c"],
  ["native/recorder/witness-events-internal.h", "witness-events-internal.h", "recorder-events-header"],
  ["native/recorder/witness.h", "witness.h", "recorder-header"],
  ["native/recorder/libc-build-id.h", "libc-build-id.h", "recorder-libc-build-id-header"],
  ["native/recorder/transport.c", "transport.c", "recorder-transport-c"],
  ["native/recorder/transport.h", "transport.h", "recorder-transport-header"],
  ["native/rust-runtime/witness.rs", "witness.rs", "recorder-rust"],
  ["native/generic/witness-generic.h", "witness-generic.h", "probe-header"],
  ["native/generic/locks.c", "locks.c", "lock-probes-c"],
  ["native/generic/lock-threads.c", "lock-threads.c", "lock-threads-c"],
  ["native/generic/lock-barriers.c", "lock-barriers.c", "lock-barriers-c"],
  ["native/generic/locks-internal.h", "locks-internal.h", "lock-internal-header"],
  ["native/generic/locks.h", "locks.h", "lock-probe-header"],
  ["native/generic/locks.rs", "locks.rs", "lock-probes-rust"],
  ["native/generic/check.rs", "check.rs", "check-probes-rust"],
  ["tools/capture/llvm-observer/native-bridge.c", "observer-bridge.c", "compiler-probe-c"],
  ["tools/capture/llvm-observer/pass.cpp", "observer-pass.cpp", "compiler-pass-cpp"],
  ["tools/capture/llvm-observer/process-provider-effects.json", "process-provider-effects.json", "compiler-provider-profile"],
] as const;

async function stageInputs(plan: SourceCapturePlan, context: RunContext): Promise<RecordedSource[]> {
  await mkdir(context.output, { mode: 0o700 });
  const snapshots: RecordedSource[] = [];
  const stageHeader = async (name: string) => {
    const header = await readBoundedFile(join(context.root, "tools/capture/llvm-observer", name), COMPILER_SOURCE_BYTES);
    const dest = join(context.scratch, name);
    await mkdir(dirname(dest), { recursive: true, mode: 0o755 });
    await writeFile(dest, header, { flag: "wx", mode: 0o644 });
    return header;
  };
  for (const [path, name, id] of assets) {
    const limit = id === "compiler-pass-cpp" ? COMPILER_PASS_BYTES : id === "compiler-probe-c" ? COMPILER_SOURCE_BYTES : SOURCE_BYTES;
    const text = await readBoundedFile(join(context.root, path), limit);
    const file = join(context.scratch, name);
    await writeFile(file, text, { flag: "wx", mode: 0o644 });
    const snapshotText = id === "compiler-pass-cpp"
      ? await compilerPassSource(text, stageHeader)
      : id === "compiler-probe-c"
        ? await compilerBridgeSource(text, stageHeader)
        : text;
    snapshots.push({ id, text: snapshotText, file });
  }
  for (const language of ["c", "rust"] as const) {
    if (!plan.units[language]) continue;
    const extension = language === "c" ? "c" : "rs";
    const file = join(context.scratch, `source.${extension}`);
    await writeFile(file, plan.units[language], { flag: "wx", mode: 0o644 });
    await writeFile(join(context.scratch, `original-source.${extension}`), plan.units[language], { flag: "wx", mode: 0o644 });
    snapshots.push({ id: language, text: plan.units[language], file });
  }
  return snapshots;
}

function buildContext(plan: SourceCapturePlan, context: RunContext): BuildContext {
  return { root: context.root, scratch: context.scratch, env: context.env, host: plan.host,
    builds: [], interrupted: () => context.signal.aborted ? "SIGTERM" : null, prefix: context.prefix, guest: true,
    owner: context.owner, signal: context.signal };
}

async function guestMutexDriver(): Promise<string | undefined> {
  const path = "/app/rust-mutex-sites";
  try {
    if (!(await lstat(path)).isFile()) throw new Error("Rust mutex resolver is not a regular file");
    await access(path, constants.X_OK);
    return path;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function supervisedOutcome(observed: RunResult, context: RunContext): CaptureWorkerResult["outcome"] {
  if (context.signal.aborted) return { kind: "canceled" };
  if (observed.execution.termination === "timeout") return { kind: "deadline" };
  if (observed.execution.termination === "signaled" && !observed.controlledStop) return { kind: "signaled" };
  return { kind: "incomplete" };
}

async function capturedEnvelope(plan: SourceCapturePlan, adapted: GenericResult, sources: RecordedSource[],
  built: Awaited<ReturnType<typeof buildGeneric>>, base: BuildContext, observed: RunResult,
  monitor: ReturnType<typeof waitMonitor>, build: { dependencies: Record<string, string>; tools: RecordedBuildTools;
    toolVersions: RecordedBuildToolVersions; executableSha256: string }, cPreflight?: CPreflight,
  tsan?: RawCaptureChannels["tsan"]): Promise<NativeRecordingBundle> {
  const toolchain = [built.toolchains.cc, built.toolchains.rustc, built.toolchains.platform,
    built.compilerInventory ? "LLVM observer 23.1.5" : null].filter((item) => item !== null).join("; ");
  const snapshots = cPreflight ? [...sources, { id: "c-original", text: plan.units.c, file: null }] : sources;
  const bundle = await genericBundle(adapted, plan.runId, plan.submittedText, toolchain, observed, snapshots, built.compilerInventory ?? undefined);
  const { timeline, sourceFiles } = bundle;
  const pass = timeline.sources.find((source) => source.id === "compiler-pass-cpp");
  const bridge = timeline.sources.find((source) => source.id === "compiler-probe-c");
  if (built.compilerInventory && (!pass || !bridge)) throw new Error("Compiler observer sources are missing from the recording");
  const compilerObserver = built.compilerInventory && pass && bridge
    ? { llvm: "23.1.5" as const, passSha256: pass.sha256, bridgeSha256: bridge.sha256 } : undefined;
  const audit = commandAudit(plan.runId, base.builds, observed);
  const buildReceipt = await recordedBuildReceipt(audit, base.scratch, build.dependencies, build.tools,
    { ...(built.buildUnits ? { units: built.buildUnits } : {}),
      ...(built.buildAuxiliaryUnits ? { auxiliaryUnits: built.buildAuxiliaryUnits } : {}),
      ...(built.buildLinkProof ? { linkProof: built.buildLinkProof } : {}),
      toolVersions: build.toolVersions, executableSha256: build.executableSha256 });
  if (!buildReceipt) throw new Error("Invalid build receipt");
  const reports: NativeRecordingBundle["reports"] = tsan
    ? await tsanReports(tsan.text, plan.runId, built.toolchains.cc, timeline.sources, sourceFiles) : [];
  const retainedSnapshot = monitor.snapshot && !observed.processBoundaryMarker?.observed && !observed.nativeTruncated &&
    (observed.controlledStop || observed.execution.termination === "timeout") ? monitor.snapshot : null;
  const waitSamplingFailure = retainedSnapshot ? null : observed.nativeTruncated ? "journal-limit" : monitor.failure;
  if (retainedSnapshot && observed.controlledStop) {
    timeline.supervisor.reason = "Supervisor stopped the native target after retaining a frozen observed wait cycle; the program did not finish";
  }
  // Detector loss stays in its channel rather than changing native completeness
  return { schemaVersion: nativeRecordingSchemaVersion(timeline, observed.raw, tsan), ...bundle, observationProfile: plan.captureOptions?.profile ?? "observe",
    ...(observed.processBoundaryMarker ? { processBoundaryMarker: observed.processBoundaryMarker } : {}),
    ...(waitSamplingFailure ? { waitSamplingFailure } : {}),
    ...(retainedSnapshot ? { waitSnapshot: retainedSnapshot } : {}),
    ...((waitSamplingFailure === "candidate-custody-unqualified" || waitSamplingFailure === "snapshot-custody-unqualified") &&
      monitor.custodyRejection ? { waitCustodyRejection: monitor.custodyRejection } : {}),
    ...(compilerObserver ? { compilerObserver } : {}), ...(cPreflight ? { cPreflight } : {}), buildReceipt,
    binarySha256: build.executableSha256, reports, targetEnv: plan.targetEnv ?? [],
    ...(plan.captureOptions ? { captureOptions: plan.captureOptions } : {}),
    output: { stdout: observed.stdout, stderr: observed.stderr, truncated: { stdout: observed.stdoutTruncated, stderr: observed.stderrTruncated } },
    rawChannels: { events: { text: observed.raw, truncated: observed.rawTruncated },
      native: { text: observed.native ?? "", truncated: observed.nativeTruncated ?? false }, failedChecks: observed.failedChecks,
      ...(tsan ? { tsan } : {}) },
  };
}

export async function runGenericPlan(plan: SourceCapturePlan, context: RunContext): Promise<CaptureWorkerResult> {
  if (!context.guest) throw new Error("Generic source recording requires the isolated guest");
  context.onPhase("compiling");
  const sources = await stageInputs(plan, context);
  const base = buildContext(plan, context);
  const units = { c: plan.units.c !== "", rust: plan.units.rust !== "" };
  const profile = plan.captureOptions?.profile ?? "observe";
  const sourceRange = plan.unitRanges?.c;
  if (units.c && !sourceRange) throw new Error("C semantic preflight source range is missing");
  const preflight = units.c && sourceRange ? await runCPreflight(base, "/usr/bin/clang", profile, plan.units.c, undefined, sourceRange) : undefined;
  const prepared = await prepareGeneric(plan, "compiler", preflight?.receipt);
  if (plan.captureOptions?.focus && prepared.probeDiagnostic) throw new UnsupportedCapture("Focused capture requires the compiler observer");
  if (prepared.probeDiagnostic) throw new UnsupportedCapture(prepared.probeDiagnostic);
  let focus: ReturnType<typeof compilerFocus>;
  try { focus = compilerFocus(prepared.adapted, plan.captureOptions?.focus); }
  catch (error) {
    throw new UnsupportedCapture(error instanceof Error ? error.message : "Source focus could not be mapped");
  }
  for (const source of sources) {
    if ((source.id !== "c" && source.id !== "rust") || !source.file) continue;
    const adapted = prepared.adapted.source[source.id];
    await replaceCaptureFile(source.file, adapted);
    source.text = adapted;
  }
  const sysroot = profile === "observe-tsan" ? "/opt/rust-tsan" : "/opt/rust-observe";
  const rustMutexDriver = units.rust ? await guestMutexDriver() : undefined;
  const hashFile = async (path: string) => (await digestCaptureFile(path, 512 * 1024 * 1024)).hash;
  const snapshotTools = async (): Promise<RecordedBuildTools> => ({ clang: await hashFile("/usr/bin/clang"), opt: await hashFile("/usr/bin/opt"),
    observerPlugin: await hashFile("/app/observer.so"),
    ...(units.rust ? { rustc: await hashFile(`${sysroot}/bin/rustc`) } : {}),
    ...(rustMutexDriver ? { rustDriver: await hashFile(rustMutexDriver) } : {}) });
  const initialTools = await snapshotTools();
  const optOutput = await buildCommand(base, ["/usr/bin/opt", "--version"]);
  const optVersion = optOutput.stdout.split("\n").map((line) => line.trim()).find((line) => line.startsWith("LLVM version "));
  if (!optVersion) throw new Error("LLVM optimizer version is unavailable");
  const snapshotDependencies = async () => Object.fromEntries(await Promise.all(assets.map(async ([, name]) =>
    [name, await hashFile(join(context.scratch, name))] as const)));
  const buildDependencies = await snapshotDependencies();
  const provider = sources.find(({ id }) => id === "compiler-provider-profile");
  if (!provider?.file) throw new Error("Compiler provider profile is missing");
  const processSummary = { path: provider.file, sha256: await sha256(provider.text) };
  const built = await buildGeneric(base, units, undefined, {
    async build() {
      const result = await buildCompilerObserver(base, units, { clang: "/usr/bin/clang", rustc: `${sysroot}/bin/rustc`,
        sysroot, opt: "/usr/bin/opt", plugin: "/app/observer.so", profile,
        processSummary, linkerAudit: { wrapper: "/app/wl-linker-audit", linker: "/usr/bin/ld.lld" },
        ...(preflight ? { beforeCCompile: () => preflight.verify(prepared.adapted.source.c), cPreflightEnv: preflight.optEnv } : {}),
        compilerSysroot: "/opt/rust-observe", ...(rustMutexDriver ? { rustMutexDriver } : {}) }, focus,
      prepared.adapted.assertions);
      // The target runs only after every emitted site can map into its source snapshot
      prepared.adapted = reconcileAssertions(prepared.adapted, result.inventory);
      compilerSites(prepared.adapted, result.inventory);
      return result;
    },
    async fallback(diagnostic) {
      throw new UnsupportedCapture(`Capture needs a working compiler observer: ${diagnostic}`);
    },
  }, profile);
  if (JSON.stringify(await snapshotTools()) !== JSON.stringify(initialTools) ||
      JSON.stringify(await snapshotDependencies()) !== JSON.stringify(buildDependencies)) throw new Error("Build inputs changed during compilation");
  const buildTools = { ...initialTools, bridgeObject: await hashFile(join(context.scratch, "observer-bridge.o")),
    ...(built.buildLinkProof ? { linker: built.buildLinkProof.linkerSha256, linkerWrapper: built.buildLinkProof.wrapperSha256 } : {}) };
  const buildToolVersions = { clang: await sha256(built.toolchains.cc), opt: await sha256(optVersion),
    ...(built.toolchains.rustc ? { rustc: await sha256(built.toolchains.rustc) } : {}),
    ...(built.buildLinkProof?.linkerVersionSha256 ? { linker: built.buildLinkProof.linkerVersionSha256 } : {}) };
  if (context.signal.aborted) return { recording: null, outcome: { kind: "canceled" }, error: null };
  if (!built.instrumented) throw new UnsupportedCapture("The compiler observer did not produce an instrumented target");
  // Until an independently verifiable bundle is available, report explicit loss
  if (context.buildEvidence) {
    context.buildEvidence.markIncomplete();
    await context.buildEvidence.finish(null);
  }
  const adapted = prepared.adapted;
  // Hash the selected executable before the target can run
  const binarySha256 = (await digestCaptureFile(built.executable, 512 * 1024 * 1024, true)).hash;
  context.onPhase("recording");
  const compiledMutexSites = built.compilerInventory?.sites.filter((site) => site.kind === "pthread" || site.kind === "rust-mutex") ?? [];
  const waitSites = new Set([...adapted.metadata.siteMap.map((site) => site.id), ...compiledMutexSites.map(compilerSiteId)]);
  const passSource = sources.find((source) => source.id === "compiler-pass-cpp");
  const bridgeSource = sources.find((source) => source.id === "compiler-probe-c");
  if (built.compilerInventory && (!passSource || !bridgeSource)) throw new Error("Compiler observer sources are missing from the recording");
  const custody = built.compilerInventory && passSource && bridgeSource ? {
    compilerInventory: built.compilerInventory,
    compilerObserver: { llvm: "23.1.5" as const, passSha256: await sha256(passSource.text), bridgeSha256: await sha256(bridgeSource.text) },
  } : undefined;
  const monitor = waitMonitor(plan.runId, waitSites, custody);
  const execute = async (env: NodeJS.ProcessEnv, reportDirectory?: string): Promise<CaptureWorkerResult> => {
    const hasMutexSites = !!(adapted.locks.sites.length || compiledMutexSites.length);
    const observed = await run([built.executable], context.root, env, plan.captureOptions?.deadlineMs ?? 10_000,
      replayPreviewBytes, context.prefix, hasMutexSites ? monitor.stopWhen : undefined, context.signal, context.rawStream,
      hasMutexSites ? monitor.atDeadline : undefined, { recorded: true, owner: context.owner });
    const detectorOutput = reportDirectory ? await collectTsanOutput(reportDirectory, observed.execution.pid) : undefined;
    const haltOnError = tsanHaltOnError(env["TSAN_OPTIONS"]);
    const tsan = detectorOutput ? { ...detectorOutput, ...(haltOnError === undefined ? {} : { haltOnError }) } : undefined;
    context.onPhase("validating");
    const envelope = await capturedEnvelope(plan, adapted, sources, built, base, observed, monitor,
      { dependencies: buildDependencies, tools: buildTools, toolVersions: buildToolVersions, executableSha256: binarySha256 }, preflight?.receipt, tsan);
    const { serialized, validated } = await prepareCapturedRecording(envelope);
    await writeFile(join(context.output, "trace.json"), serialized, { flag: "wx", mode: 0o600 });
    if (envelope.timeline.supervisor.reason?.includes(lockRecorderFailureReason)) {
      return { recording: serialized, outcome: { kind: "incomplete" },
        error: { code: "CAPTURE_FAILED", message: "The lock recorder failed and stopped the capture." } };
    }
    return { recording: serialized, outcome: recordingOutcome(validated, supervisedOutcome(observed, context)), error: null };
  };
  const env = { ...context.env, ...Object.fromEntries(plan.targetEnv ?? []) };
  if (profile === "observe") return execute(env);
  // Pin the directory before the unprivileged target can change its name
  const directory = await mkdtemp(join(context.scratch, "tsan-"));
  const pinned = await pinDirectory(directory);
  try {
    await chown(pinned.path, 1000, 1000);
    return await execute({ ...env,
      TSAN_OPTIONS: `${context.env["TSAN_OPTIONS"] ?? ""}:log_exe_name=0:log_suffix=:log_path=${join(directory, "report")}` }, pinned.path);
  } finally { await pinned.close(); }
}
