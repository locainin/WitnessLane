// Builds generic C and Rust capture inputs inside the worker
// Selects compiler observation or the supported fallback path
// Keeps build failures distinct from unavailable source probes

import { join } from "node:path";
import { BuildFailure, buildCommand, checkInterrupted, type BuildContext } from "../build/command";
import type { CompilerInventory } from "../../../src/core/capture/compiler-inventory";
import type { RecordedBuildUnitInput, RecordedBuildAuxiliaryUnitInput } from "../../../src/core/recording/build-receipt";
import type { PeerLinkProof } from "../../../src/core/recording/peer-link-proof";

const clang = "/usr/bin/clang";
const recorderHelpers = [["witness.c", "recorder.o"], ["witness-events.c", "witness-events.o"],
  ["transport.c", "transport.o"], ["locks.c", "locks.o"], ["lock-threads.c", "lock-threads.o"],
  ["lock-barriers.c", "lock-barriers.o"]] as const;
type Profile = "observe" | "observe-tsan";
function compilerSettings(profile: Profile) {
  const tsan = profile === "observe-tsan";
  const sysroot = tsan ? "/opt/rust-tsan" : "/opt/rust-observe";
  return { rustc: `${sysroot}/bin/rustc`,
    cFlags: ["-std=c11", "-g", "-O1", "-pthread", "-fno-omit-frame-pointer", ...(tsan ? ["-fsanitize=thread"] : [])],
    rustFlags: ["--edition=2024", `--sysroot=${sysroot}`, "--target=x86_64-unknown-linux-gnu",
      ...(tsan ? ["-Zsanitizer=thread", "-Zexternal-clangrt"] : []), "-g", "-C", "opt-level=1", "-C",
      "force-frame-pointers=yes", "-Clinker=/usr/bin/clang"],
    linkFlags: tsan ? ["-Clink-arg=-fsanitize=thread"] : [] };
}
type CompilerSettings = ReturnType<typeof compilerSettings>;
const systemLibraries = ["-lgcc_s", "-lutil", "-lrt", "-lm", "-ldl"];
const infrastructureErrors = [
  /(?:^|\n)(?:setpriv|prlimit):/i,
  /fatal error|internal compiler error|unexpectedly panicked|segmentation fault/i,
  /no such file or directory|file not found|not a directory|read-only file system|permission denied|operation not permitted/i,
  /no space left|file too large|disk quota|out of memory|cannot allocate memory|resource temporarily unavailable|input\/output error/i,
  /(?:failed|unable|could not|couldn't|cannot)\s+(?:to\s+)?(?:write|execute|open|create|load|spawn|read)/i,
  /unknown (?:argument|option)|unrecognized (?:argument|option)/i,
];

type Units = Readonly<{ c: boolean; rust: boolean }>;
type Variant = "original" | "instrumented";
type Toolchains = { cc: string; rustc: string | null; platform: string };

function source(context: BuildContext, variant: Variant, language: "c" | "rust"): string {
  const extension = language === "c" ? "c" : "rs";
  return join(context.scratch, `${variant === "original" ? "original-source" : "source"}.${extension}`);
}

function target(context: BuildContext, variant: Variant): string {
  return join(context.scratch, variant === "original" ? "original-target" : "instrumented");
}

function foreign(context: BuildContext, variant: Variant, extension: "a" | "o"): string {
  return join(context.scratch, `${variant === "original" ? "original-foreign" : "foreign"}.${extension}`);
}

async function version(context: BuildContext, executable: string): Promise<string> {
  const result = await buildCommand(context, [executable, "--version"]);
  const first = result.stdout.split("\n")[0]?.trim();
  if (!first) throw new BuildFailure("Compiler version unavailable", "Compiler returned no version");
  return first;
}

async function toolchains(context: BuildContext, units: Units, tools: CompilerSettings): Promise<Toolchains> {
  const cc = await version(context, clang);
  const rust = units.rust ? await version(context, tools.rustc) : null;
  return { cc, rustc: rust, platform: `${process.platform} ${process.arch}` };
}

async function helpers(context: BuildContext, units: Units, tools: CompilerSettings): Promise<void> {
  const scratch = context.scratch;
  for (const [input, output] of recorderHelpers) {
    await buildCommand(context, [clang, ...tools.cFlags, "-I", scratch, "-c", join(scratch, input), "-o", join(scratch, output)]);
  }
  if (units.rust) {
    await buildCommand(context, [tools.rustc, ...tools.rustFlags, "--crate-name", "witness_runtime", "--crate-type=rlib",
      join(scratch, "witness.rs"), "-o", join(scratch, "libwitness_runtime.rlib")]);
  }
}

function rustInputs(context: BuildContext, variant: Variant): string[] {
  return variant === "instrumented" ? ["--extern", `witness_runtime=${join(context.scratch, "libwitness_runtime.rlib")}`] : [];
}

async function buildCHost(context: BuildContext, units: Units, variant: Variant, tools: CompilerSettings): Promise<void> {
  const archive = foreign(context, variant, "a");
  if (units.rust) {
    await buildCommand(context, [tools.rustc, ...tools.rustFlags, "--crate-name", `witness_${variant}`, "--crate-type=staticlib",
      ...rustInputs(context, variant), source(context, variant, "rust"), "-o", archive]);
  }
  const observers = variant === "instrumented" ? recorderHelpers.map(([, name]) => join(context.scratch, name)) : [];
  await buildCommand(context, [clang, ...tools.cFlags, "-I", context.scratch, ...observers, source(context, variant, "c"),
    ...(units.rust ? [archive] : []), ...systemLibraries, "-o", target(context, variant)]);
}

async function buildRustHost(context: BuildContext, units: Units, variant: Variant, tools: CompilerSettings): Promise<void> {
  const object = foreign(context, variant, "o");
  if (units.c) {
    await buildCommand(context, [clang, ...tools.cFlags, "-I", context.scratch, "-c", source(context, variant, "c"), "-o", object]);
  }
  const observers = variant === "instrumented" ? recorderHelpers.filter(([, name]) => name !== "transport.o")
    .map(([, name]) => join(context.scratch, name)) : [];
  const objects = [...(units.c ? [object] : []), ...observers].map((path) => `-Clink-arg=${path}`);
  // Rustc normally puts appended link arguments after the authored Rust object
  await buildCommand(context, [tools.rustc, ...tools.rustFlags, "--crate-name", `witness_${variant}`, ...rustInputs(context, variant),
    source(context, variant, "rust"), ...(variant === "instrumented" ? [`-Zpre-link-arg=${join(context.scratch, "transport.o")}`] : []),
    ...objects, "-Clink-arg=-pthread", ...tools.linkFlags, "-o", target(context, variant)]);
}

async function buildTarget(context: BuildContext, units: Units, variant: Variant, tools: CompilerSettings): Promise<void> {
  if (context.host === "c") await buildCHost(context, units, variant, tools);
  else await buildRustHost(context, units, variant, tools);
}

function completedCompilerFailure(result: BuildContext["builds"][number]): boolean {
  return result.execution.termination === "exited" && result.execution.code !== null && result.execution.code !== "0" &&
    !result.stdoutTruncated && !result.stderrTruncated;
}

function probeFailure(context: BuildContext, error: unknown): string | null {
  if (!(error instanceof BuildFailure)) return null;
  const result = context.builds.at(-1);
  if (!result || !completedCompilerFailure(result)) return null;
  const output = `${result.stdout}\n${result.stderr}`;
  // Fail closed when the compiler reports a tool or guest resource failure
  if (!/\berror(?:\[[a-z0-9_-]+\])?:/i.test(output) || infrastructureErrors.some((pattern) => pattern.test(output))) return null;
  return `Probes unavailable: ${error.diagnostics || `compiler exited with status ${result.execution.code}`}`;
}

type BuiltTarget = { executable: string; originalBinary: string; toolchains: Toolchains; buildUnits?: RecordedBuildUnitInput[];
  buildAuxiliaryUnits?: RecordedBuildAuxiliaryUnitInput[]; buildLinkProof?: PeerLinkProof } &
  ({ instrumented: true; probeDiagnostic: null; compilerInventory: CompilerInventory | null } |
   { instrumented: false; probeDiagnostic: string; compilerInventory: null });

interface CompilerAdapter {
  build(): Promise<{ executable: string; inventory: CompilerInventory; buildUnits?: RecordedBuildUnitInput[];
    buildAuxiliaryUnits?: RecordedBuildAuxiliaryUnitInput[]; buildLinkProof?: PeerLinkProof }>;
  fallback(diagnostic: string): Promise<string | null>;
}

export async function buildGeneric(context: BuildContext, units: Units, probeDiagnostic?: string,
  compiler?: CompilerAdapter, profile: Profile = "observe"): Promise<BuiltTarget> {
  if (!context.guest) throw new Error("Generic source builds require the isolated guest");
  if (!units[context.host]) throw new Error("The host source unit is missing");
  checkInterrupted(context.interrupted);
  const tools = compilerSettings(profile);
  const installed = await toolchains(context, units, tools);
  // Build the original units for diagnostics without running their binary
  await buildTarget(context, units, "original", tools);
  const originalBinary = target(context, "original");
  if (probeDiagnostic !== undefined) {
    return { executable: originalBinary, originalBinary, toolchains: installed, instrumented: false, probeDiagnostic, compilerInventory: null };
  }
  if (compiler) {
    try {
      const result = await compiler.build();
      return { executable: result.executable, originalBinary, toolchains: installed, instrumented: true,
        probeDiagnostic: null, compilerInventory: result.inventory, ...(result.buildUnits ? { buildUnits: result.buildUnits } : {}),
        ...(result.buildAuxiliaryUnits ? { buildAuxiliaryUnits: result.buildAuxiliaryUnits } : {}),
        ...(result.buildLinkProof ? { buildLinkProof: result.buildLinkProof } : {}) };
    } catch (error) {
      const diagnostic = probeFailure(context, error);
      if (diagnostic === null) throw error;
      const fallbackDiagnostic = await compiler.fallback(diagnostic);
      if (fallbackDiagnostic !== null) return { executable: originalBinary, originalBinary, toolchains: installed,
        instrumented: false, probeDiagnostic: fallbackDiagnostic, compilerInventory: null };
    }
  }
  await helpers(context, units, tools);
  try {
    await buildTarget(context, units, "instrumented", tools);
  } catch (error) {
    const diagnostic = probeFailure(context, error);
    if (diagnostic === null) throw error;
    return { executable: originalBinary, originalBinary, toolchains: installed, instrumented: false, probeDiagnostic: diagnostic, compilerInventory: null };
  }
  return { executable: target(context, "instrumented"), originalBinary, toolchains: installed, instrumented: true, probeDiagnostic: null, compilerInventory: null };
}
