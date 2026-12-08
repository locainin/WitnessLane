// Builds and inspects staged native and Rust runtime helpers for the LLVM observer

import { join, resolve } from "node:path";
import { auxiliaryFiles, RuntimeEffectsSchema, RuntimeIrEffectsSchema, type RuntimeEffects } from "../../../src/core/capture/runtime-effects";
import type { RecordedBuildAuxiliaryUnitInput } from "../../../src/core/recording/build-receipt";
import { parseUnambiguousJson } from "../../../src/core/recording/input";
import { buildCommand, type BuildContext } from "../build/command";
import { digestCaptureFile, readCaptureBytes } from "../files";

const nativeUnits = [
  "recorder", "recorder-events", "transport", "lock-probes", "thread-probes", "barrier-probes", "observer-bridge",
] as const;

export type BuildAuxiliaryUnit = RecordedBuildAuxiliaryUnitInput;

interface RuntimeTools {
  clang: string;
  rustc: string;
  rustFlags: string[];
  profile: "observe" | "observe-tsan";
}

const sourceLimit = 2 * 1024 * 1024;
const outputLimit = 32 * 1024 * 1024;
const compilerLimit = 512 * 1024 * 1024;
const digest = async (path: string, limit: number, noFollow = true) => (await digestCaptureFile(path, limit, noFollow)).hash;

async function verifyRuntimeHelpers(context: BuildContext, tools: RuntimeTools, units: readonly BuildAuxiliaryUnit[]): Promise<void> {
  const file = (name: string) => join(context.scratch, name);
  const unchanged = await Promise.all(units.map(async (unit) => {
    const [source, ir, output] = auxiliaryFiles[unit.role];
    const expectedOutput = unit.role === "rust-runtime" ? unit.archiveSha256 : unit.objectSha256;
    return await digest(file(source), sourceLimit) === unit.sourceSha256 &&
      await digest(file(ir), outputLimit) === unit.irSha256 && await digest(file(output), outputLimit) === expectedOutput;
  }));
  const rust = units.find((unit) => unit.role === "rust-runtime");
  const clangSha256 = await digest(tools.clang, compilerLimit, false);
  const rustSha256 = rust ? await digest(tools.rustc, compilerLimit, false) : null;
  if (unchanged.includes(false) || units.some((unit) => unit.compilerSha256 !==
      (unit.role === "rust-runtime" ? rustSha256 : clangSha256))) {
    throw new Error("Runtime build inputs changed during observation");
  }
}

// These are producer measurements; final-link and loaded-provider binding are separate
export async function buildRuntimeHelpers(context: BuildContext, tools: RuntimeTools, rust: boolean): Promise<{
  units: BuildAuxiliaryUnit[];
  irPaths: Map<BuildAuxiliaryUnit["role"], string>;
  verify: () => Promise<void>;
}> {
  const file = (name: string) => join(context.scratch, name);
  const compilerSha256 = await digest(tools.clang, compilerLimit, false);
  const rustCompilerSha256 = rust ? await digest(tools.rustc, compilerLimit, false) : null;
  const initialSources = await Promise.all(nativeUnits.map((role) => digest(file(auxiliaryFiles[role][0]), sourceLimit)));
  const [rustSourceName, rustIrName, rustArchiveName] = auxiliaryFiles["rust-runtime"];
  const rustSource = rust ? await digest(file(rustSourceName), sourceLimit) : null;
  const flags = ["-std=c11", "-g", "-O1", "-pthread", "-fno-omit-frame-pointer",
    ...(tools.profile === "observe-tsan" ? ["-fsanitize=thread"] : ["-DWL_LINK_WRAP_PTHREAD", "-DWL_LINK_WRAP_MALLOC"]), "-I", context.scratch];
  const units: BuildAuxiliaryUnit[] = [];
  const irPaths = new Map<BuildAuxiliaryUnit["role"], string>();
  for (const [index, role] of nativeUnits.entries()) {
    const [source, irName, objectName] = auxiliaryFiles[role];
    const ir = file(irName), object = file(objectName);
    irPaths.set(role, ir);
    const irCommand = context.builds.length;
    await buildCommand(context, [tools.clang, ...flags, "-S", "-emit-llvm", file(source), "-o", ir]);
    const irSha256 = await digest(ir, outputLimit);
    const objectCommand = context.builds.length;
    // No further optimization pass may change the IR after it is measured
    await buildCommand(context, [tools.clang, "-c", "-x", "ir", ir, "-o", object]);
    units.push({ role, sourceSha256: initialSources[index]!, irSha256,
      objectSha256: await digest(object, outputLimit), archiveSha256: null, compilerSha256,
      commandIndexes: [irCommand, objectCommand] });
  }
  if (rust) {
    irPaths.set("rust-runtime", file(rustIrName));
    const command = context.builds.length;
    await buildCommand(context, [tools.rustc, ...tools.rustFlags, "--crate-name", "witness_runtime", "--crate-type=rlib",
      file(rustSourceName), "--emit", "link,llvm-ir", "--out-dir", context.scratch]);
    units.push({ role: "rust-runtime", sourceSha256: rustSource!,
      irSha256: await digest(file(rustIrName), outputLimit), objectSha256: null,
      archiveSha256: await digest(file(rustArchiveName), outputLimit), compilerSha256: rustCompilerSha256!,
      commandIndexes: [command] });
  }
  units.sort((left, right) => left.role < right.role ? -1 : left.role > right.role ? 1 : 0);
  return { units, irPaths, verify: () => verifyRuntimeHelpers(context, tools, units) };
}

// Collects a diagnostic call inventory from each retained runtime IR file
export async function runtimeEffects(context: BuildContext, opt: string, plugin: string,
  units: readonly BuildAuxiliaryUnit[], paths: ReadonlyMap<BuildAuxiliaryUnit["role"], string>): Promise<RuntimeEffects> {
  const inventories: RuntimeEffects["units"] = [];
  for (const unit of units) {
    const path = paths.get(unit.role);
    if (!path || !unit.irSha256) throw new Error("Runtime IR identity is missing");
    const input = resolve(context.root, path);
    const output = `${input}.effects`;
    const analysis = { ...context, env: { ...context.env, WL_RUNTIME_IR_SHA256: unit.irSha256, WL_RUNTIME_INVENTORY: output } };
    await buildCommand(analysis, [opt, "-load-pass-plugin", plugin, "-passes=wl-runtime-effects", "-verify-each", "-disable-output", input]);
    const inventory = RuntimeIrEffectsSchema.parse(parseUnambiguousJson((await readCaptureBytes(output, 16 * 1024 * 1024)).toString("utf8")));
    if (inventory.irSha256 !== unit.irSha256) throw new Error("Runtime IR inventory identity differs");
    inventories.push({ role: unit.role, sourceSha256: unit.sourceSha256, irSha256: inventory.irSha256,
      objectSha256: unit.objectSha256, archiveSha256: unit.archiveSha256, functions: inventory.functions, calls: inventory.calls });
  }
  const summary = RuntimeEffectsSchema.parse({ version: 1, complete: false, units: inventories });
  if (Buffer.byteLength(JSON.stringify(summary)) > 2_097_152) throw new Error("Runtime effect inventory exceeds its limit");
  return summary;
}
