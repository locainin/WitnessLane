// Binds target build commands while keeping the temporary directory private

import { z } from "zod";
import type { CommandAudit } from "../capture/command-audit";
import { guestPrefix } from "../capture/guest-policy";
import { auxiliaryFiles, AuxiliaryRoleSchema } from "../capture/runtime-effects";
import { canonicalJson, sha256 } from "../trace";
import { utf8ByteLength } from "../trace/primitives";
import { PeerLinkProofSchema, type PeerLinkProof } from "./peer-link-proof";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const RecordedBuildToolsSchema = z.strictObject({ clang: digest, rustc: digest.optional(), rustDriver: digest.optional(),
  opt: digest.optional(), observerPlugin: digest.optional(), bridgeObject: digest.optional(), linker: digest.optional(), linkerWrapper: digest.optional() });
export type RecordedBuildTools = z.infer<typeof RecordedBuildToolsSchema>;
export const RecordedBuildToolVersionsSchema = z.strictObject({ clang: digest.optional(), opt: digest.optional(),
  rustc: digest.optional(), rustDriver: digest.optional(), linker: digest.optional() });
export type RecordedBuildToolVersions = z.infer<typeof RecordedBuildToolVersionsSchema>;
const safeDependencyKey = z.string().min(1).max(128)
  .refine((key) => key !== "__proto__" && key !== "constructor" && key !== "prototype");
const RecordedBuildReceiptV1Schema = z.strictObject({ version: z.literal(1),
  commands: z.array(z.array(z.string().min(1).max(2048)).min(1)).min(1),
  dependencies: z.record(safeDependencyKey, digest), tools: RecordedBuildToolsSchema, sha256: digest })
  .refine((receipt) => utf8ByteLength(JSON.stringify(receipt)) <= 65_536);
export const RecordedBuildUnitInputSchema = z.strictObject({ language: z.enum(["c", "rust"]),
  sourceSha256: digest, irSha256: digest, compilerSha256: digest, driverSha256: digest.optional() });
export type RecordedBuildUnitInput = z.infer<typeof RecordedBuildUnitInputSchema>;
const unit = RecordedBuildUnitInputSchema.extend({ invocationSha256: digest });
const role = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._+-]*)*$/);
const auxiliary = z.strictObject({ role: AuxiliaryRoleSchema, sourceSha256: digest, irSha256: digest.nullable(),
  objectSha256: digest.nullable(), archiveSha256: digest.nullable(), compilerSha256: digest, invocationSha256: digest });
const linkInput = z.strictObject({ role: z.union([AuxiliaryRoleSchema, z.enum(["c-object", "rust-object", "other"])]), sha256: digest });
export const RecordedBuildAuxiliaryUnitInputSchema = auxiliary.omit({ invocationSha256: true })
  .extend({ commandIndexes: z.array(z.number().int().min(0).max(65535)).min(1).max(2) });
export type RecordedBuildAuxiliaryUnitInput = z.infer<typeof RecordedBuildAuxiliaryUnitInputSchema>;
const RecordedBuildReceiptV2Schema = z.strictObject({ version: z.literal(2),
  dependencies: z.record(role, digest), tools: RecordedBuildToolsSchema, toolVersions: RecordedBuildToolVersionsSchema, units: z.array(unit).max(2),
  auxiliaryUnits: z.array(auxiliary).max(8),
  linkProof: PeerLinkProofSchema.nullable(),
  invocationSha256: digest, environmentSha256: digest.nullable(), linkInputsSha256: digest.nullable(),
  executableSha256: digest.nullable(), completeness: z.strictObject({ units: z.boolean(), auxiliaryUnits: z.boolean(), environment: z.boolean(), linkInputs: z.boolean() }),
  sha256: digest }).superRefine((receipt, context) => {
  const invalidUnit = receipt.units.some((item, index) => (index > 0 && receipt.units[index - 1]!.language >= item.language) ||
    (item.language === "c" ? item.compilerSha256 !== receipt.tools.clang || item.driverSha256 !== undefined
      : item.compilerSha256 !== receipt.tools.rustc || item.driverSha256 !== receipt.tools.rustDriver));
  const invalidAuxiliary = receipt.auxiliaryUnits.some((item, index) => (index > 0 && receipt.auxiliaryUnits[index - 1]!.role >= item.role) ||
    item.compilerSha256 !== (item.role === "rust-runtime" ? receipt.tools.rustc : receipt.tools.clang));
  const bridge = receipt.auxiliaryUnits.find((item) => item.role === "observer-bridge");
  const required = Object.keys(auxiliaryFiles).filter((name) => name !== "rust-runtime" || receipt.units.some(({ language }) => language === "rust"));
  const completeAuxiliary = receipt.linkInputsSha256 !== null && required.every((name) => receipt.auxiliaryUnits.some((item) => item.role === name &&
    item.irSha256 !== null && (name === "rust-runtime" ? item.archiveSha256 !== null : item.objectSha256 !== null) &&
    receipt.dependencies[auxiliaryFiles[item.role][0]] === item.sourceSha256));
  if (utf8ByteLength(canonicalJson(receipt)) > 65_536 ||
      !Object.keys(receipt.dependencies).length || invalidUnit || invalidAuxiliary ||
      (!!bridge && receipt.tools.bridgeObject !== undefined && bridge.objectSha256 !== receipt.tools.bridgeObject) ||
      Object.keys(receipt.toolVersions).some((name) => !(name in receipt.tools)) ||
      (receipt.completeness.auxiliaryUnits && (!completeAuxiliary || !receipt.completeness.linkInputs)) ||
      (receipt.linkProof !== null && (!receipt.completeness.units || receipt.units.length !== 2 ||
        receipt.linkProof.linkerSha256 !== receipt.tools.linker ||
        receipt.linkProof.wrapperSha256 !== receipt.tools.linkerWrapper || receipt.linkProof.outputSha256 !== receipt.executableSha256 ||
        receipt.linkProof.linkerVersionSha256 !== (receipt.toolVersions.linker ?? null))) ||
      (receipt.completeness.units && !receipt.units.length) ||
      (receipt.completeness.environment && receipt.environmentSha256 === null) ||
      (receipt.completeness.linkInputs && receipt.linkInputsSha256 === null)) {
    context.addIssue({ code: "custom", message: "Invalid build receipt completeness or identities" });
  }
});
export const RecordedBuildReceiptSchema = z.discriminatedUnion("version", [RecordedBuildReceiptV1Schema, RecordedBuildReceiptV2Schema]);
export type RecordedBuildReceipt = z.infer<typeof RecordedBuildReceiptSchema>;

function validRoot(root: string): boolean {
  return root.startsWith("/") && root.length > 1 && !root.endsWith("/") &&
    root.split("/").slice(1).every((part) => part !== "" && part !== "." && part !== "..");
}

// Observer and driver cache builds do not compile the recorded target
function isBuildCachePreparation(argv: readonly string[], root: string): boolean {
  const targetInputs = ["source.c", "source.rs", "c.ll", "rust.ll", "c.o", "rust.o", "compiler-target"];
  const compilesTarget = argv.some((argument) => targetInputs.some((name) => argument === name || argument.includes(`${root}/${name}`)));
  return (!compilesTarget && (argv.includes(`${root}/observer-pass.cpp`) || argv.includes(`${root}/rust-mutex-sites.rs`))) ||
    (!compilesTarget && argv.includes("--print=crate-name")) ||
    (argv[0]?.endsWith("/llvm-config") === true &&
      (JSON.stringify(argv.slice(1)) === JSON.stringify(["--version", "--cxxflags"]) ||
        JSON.stringify(argv.slice(1)) === JSON.stringify(["--version", "--cxxflags", "--ldflags", "--libs", "core", "passes"])));
}

export function normalizeBuildPath(path: string, root: string): string | null {
  if (path.includes("$BUILD_ROOT")) return null;
  if (path === root || path === `${root}/`) return "$BUILD_ROOT";
  if (path.startsWith(`${root}/`)) {
    const suffix = path.slice(root.length);
    if (suffix.split("/").some((part) => part === "." || part === "..")) return null;
    return `$BUILD_ROOT${suffix}`;
  }
  return path.includes(root) ? null : path;
}

function normalizedMapping(value: string, root: string, path: (value: string) => string | null): string | null {
  if (value === root) return path(value);
  if (value.startsWith(`${root}=`)) {
    const to = path(value.slice(root.length + 1));
    return to === null ? null : `$BUILD_ROOT=${to}`;
  }
  if (value.startsWith(`${root}/`)) {
    const rest = value.slice(root.length);
    const separator = rest.indexOf("=");
    if (separator >= 0) {
      const from = path(value.slice(0, root.length + separator));
      const to = path(value.slice(root.length + separator + 1));
      return from === null || to === null ? null : `${from}=${to}`;
    }
    return path(value);
  }
  const separator = value.indexOf("=");
  if (separator < 0) return value.includes(root) ? null : value;
  const from = path(value.slice(0, separator));
  const to = path(value.slice(separator + 1));
  if (from === null || to === null) return null;
  const joined = `${from}=${to}`;
  return joined.includes(root) ? null : joined;
}

export function normalizeBuildArguments(argv: readonly string[], root: string,
  path: (value: string) => string | null = (value) => normalizeBuildPath(value, root)): string[] | null {
  const result: string[] = [];
  let operand: "mapping" | "codegen" | "literal" | null = null;
  const literalOptions = new Set(["-D", "-U", "--cfg", "-MT", "-x", "--crate-name", "--crate-type", "--emit", "-Xclang"]);
  const joinedPaths = ["-fmacro-prefix-map=", "-ffile-prefix-map=", "-fdebug-prefix-map=", "--remap-path-prefix=", "--sysroot=", "-Lnative=",
    "-Clink-arg=-Wl,-audit,", "-Clink-arg=-fuse-ld=", "-Clink-arg=", "-Wl,-audit,", "-Zpre-link-arg=", "-Clinker=", "-fuse-ld=", "-I", "-L", "-o"];
  for (const argument of argv) {
    const consumed: boolean = operand !== null;
    if (argument.includes("$BUILD_ROOT")) return null;
    let normalized: string | null = argument;
    if (operand === "mapping") normalized = normalizedMapping(argument, root, path);
    else if (operand === "codegen") {
      const prefix = ["linker=", "link-arg=-Wl,-audit,", "link-arg=-fuse-ld=", "link-arg="].find((value) => argument.startsWith(value));
      const value = prefix ? path(argument.slice(prefix.length)) : null;
      normalized = prefix ? value === null ? null : prefix + value : argument.includes(root) ? null : argument;
    }
    else if (operand === "literal") normalized = argument.includes(root) ? null : argument;
    else {
      const prefix = joinedPaths.find((option) => argument.startsWith(option) && argument.length > option.length);
      if (prefix) {
        const value = argument.slice(prefix.length);
        const mapped = ["-fmacro-prefix-map=", "-ffile-prefix-map=", "-fdebug-prefix-map=", "--remap-path-prefix="].includes(prefix)
          ? normalizedMapping(value, root, path) : path(value);
        normalized = mapped === null ? null : prefix + mapped;
      } else if (argument.startsWith("/")) normalized = path(argument);
      else if (argument.includes(root)) normalized = null;
    }
    if (normalized === null) return null;
    result.push(normalized);
    operand = consumed ? null : argument === "--remap-path-prefix" || argument === "--extern" ? "mapping" : argument === "-C" ? "codegen" :
      literalOptions.has(argument) ? "literal" : null;
  }
  return operand ? null : result;
}

function unwrapBuildCommand(argv: readonly string[]): readonly string[] | null {
  if (argv[0] !== guestPrefix[0] && argv[0] !== "/usr/bin/setpriv") return argv;
  return guestPrefix.every((part, index) => argv[index] === part) ? argv.slice(guestPrefix.length) : null;
}

// Read the options the producer uses without treating their operands as flags or sources
function producesUnit(recorded: readonly string[], language: "c" | "rust"): boolean {
  const argv = unwrapBuildCommand(recorded);
  if (!argv?.length) return false;
  const executable = argv[0]!.split("/").at(-1)!;
  if (language === "c" ? !/^clang(?:-[0-9]+)?$/.test(executable) : !["rustc", "rust-mutex-sites"].includes(executable)) return false;
  const relativeInput = `source.${language === "c" ? "c" : "rs"}`;
  const input = `$BUILD_ROOT/${relativeInput}`;
  const output = `$BUILD_ROOT/${language}.ll`;
  const valueOptions = new Set(language === "c"
    ? ["-I", "-D", "-U", "-x", "-Xclang", "-include", "-isystem", "-isysroot", "-target", "-L"]
    : ["-C", "-L", "-Z", "-D", "--cfg", "--extern", "--crate-name", "--crate-type", "--edition", "--target", "--sysroot", "--remap-path-prefix"]);
  const flags = language === "c" ? ["-g", "-pthread", "-fno-omit-frame-pointer"] : ["-g"];
  const prefixes = language === "c" ? ["-std=", "-O", "-fsanitize=", "-fmacro-prefix-map=", "-fdebug-prefix-map=", "-fdebug-compilation-dir=", "-ffile-prefix-map=", "-I", "-D", "-U", "-L"]
    : ["--edition=", "--sysroot=", "--target=", "--crate-type=", "--cfg=", "--extern=", "--remap-path-prefix=", "--remap-path-scope=", "-C", "-L", "-Z", "-D"];
  let options = true;
  let inputs = 0;
  let outputs = 0;
  let assembly = false;
  let emission = false;
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index]!;
    if (options && argument === "--") { options = false; continue; }
    if (options && argument === "-o") {
      if (++outputs !== 1 || argv[++index] !== output) return false;
    } else if (options && argument.startsWith("-o")) {
      if (++outputs !== 1 || argument.slice(2) !== output) return false;
    } else if (options && language === "c" && argument === "-S") assembly = true;
    else if (options && language === "c" && argument === "-emit-llvm") emission = true;
    else if (options && language === "rust" && (argument === "--emit" || argument.startsWith("--emit="))) {
      const value = argument === "--emit" ? argv[++index] : argument.slice("--emit=".length);
      if (emission || value !== "llvm-ir") return false;
      emission = true;
    } else if (options && valueOptions.has(argument)) {
      if (++index >= argv.length) return false;
    } else if (options && (flags.includes(argument) || prefixes.some((prefix) => argument.startsWith(prefix) && argument.length > prefix.length))) {
      continue;
    } else if (argument === input || argument === relativeInput) inputs++;
    else return false;
  }
  return inputs === 1 && outputs === 1 && emission && (language === "rust" || assembly);
}

// Each supplied unit must have an audited command with the producer's compiler shape
export function recordedBuildCoversUnits(receipt: RecordedBuildReceipt, languages: readonly ("c" | "rust")[]): boolean {
  return receipt.version === 2 && receipt.completeness.units &&
    languages.every((language) => receipt.units.some((item) => item.language === language));
}

export function recordedBuildRoot(audit: CommandAudit): string | null {
  const records = audit.commands.filter(({ phase }) => phase === "record");
  if (records.length !== 1) return null;
  const executable = unwrapBuildCommand(records[0]!.argv)?.[0];
  if (!executable) return null;
  const slash = executable.lastIndexOf("/");
  const root = executable.slice(0, slash);
  return validRoot(root) && slash > 0 && executable.slice(slash + 1).length > 0 ? root : null;
}

function receiptCommands(audit: CommandAudit, root: string): { index: number; argv: string[] }[] | null {
  if (!validRoot(root) || recordedBuildRoot(audit) !== root) return null;
  const commands: { index: number; argv: string[] }[] = [];
  for (const [index, command] of audit.commands.entries()) {
    if (command.phase !== "build") continue;
    const actual = unwrapBuildCommand(command.argv);
    if (!actual?.length) return null;
    if (isBuildCachePreparation(actual, root)) continue;
    const normalized = normalizeBuildArguments(actual, root);
    if (!normalized) return null;
    const executable = normalized[0]!.split("/").at(-1)!;
    normalized[0] = `$TOOL/${/^clang(?:-[0-9]+)?$/.test(executable) ? "clang" : executable}`;
    commands.push({ index, argv: normalized });
  }
  return commands.length ? commands : null;
}

function auxiliaryCommandsMatch(identity: Pick<z.infer<typeof auxiliary>, "role" | "compilerSha256">,
  selected: readonly (readonly string[])[], tools: RecordedBuildTools): boolean {
  const [source, ir, output] = auxiliaryFiles[identity.role].map((name) => `$BUILD_ROOT/${name}`);
  const first = selected[0];
  if (!first?.length) return false;
  const compiler = first[0]!.split("/").at(-1)!;
  const value = (command: readonly string[], option: string) => {
    const index = command.indexOf(option);
    return index > 0 && index === command.lastIndexOf(option) && !command.includes("--") ? command[index + 1] : undefined;
  };
  if (identity.role === "rust-runtime") {
    return selected.length === 1 && compiler === "rustc" && identity.compilerSha256 === tools.rustc &&
      first.includes(source!) && first.includes("--crate-type=rlib") && value(first, "--crate-name") === "witness_runtime" &&
      value(first, "--emit") === "link,llvm-ir" && value(first, "--out-dir") === "$BUILD_ROOT";
  }
  const second = selected[1];
  return selected.length === 2 && /^clang(?:-[0-9]+)?$/.test(compiler) && identity.compilerSha256 === tools.clang &&
    first.includes("-S") && first.includes("-emit-llvm") && first.includes(source!) && value(first, "-o") === ir &&
    !!second && second[0] === first[0] && second.includes("-c") && value(second, "-x") === "ir" &&
    second.includes(ir!) && value(second, "-o") === output;
}

// A retained legacy audit can independently contradict a claimed helper invocation
export async function recordedBuildAuditAuxiliariesMatch(audit: CommandAudit, root: string,
  receipt: Extract<RecordedBuildReceipt, { version: 2 }>): Promise<boolean> {
  const entries = receiptCommands(audit, root);
  if (!entries) return false;
  for (const unit of receipt.auxiliaryUnits) {
    const [source, ir] = auxiliaryFiles[unit.role].map((name) => `$BUILD_ROOT/${name}`);
    const first = entries.filter(({ argv }) => argv.includes(source!) &&
      (unit.role === "rust-runtime" ? argv.includes("--emit") : argv.includes("-S") && argv.includes("-emit-llvm")));
    const second = unit.role === "rust-runtime" ? [] : entries.filter(({ argv }) => argv.includes(ir!) && argv.includes("-c"));
    if (first.length !== 1 || (unit.role !== "rust-runtime" && (second.length !== 1 || first[0]!.index >= second[0]!.index))) return false;
    const selected = [first[0]!.argv, ...second.map(({ argv }) => argv)];
    if (!auxiliaryCommandsMatch(unit, selected, receipt.tools) || await sha256(canonicalJson(selected)) !== unit.invocationSha256) return false;
  }
  return true;
}

// Old recordings still validate with their original path-bearing format
export async function recordedBuildReceiptV1(audit: CommandAudit, root: string,
  dependencies: Readonly<Record<string, string>>, tools: RecordedBuildTools): Promise<z.infer<typeof RecordedBuildReceiptV1Schema> | null> {
  if (!validRoot(root) || recordedBuildRoot(audit) !== root || !Object.keys(dependencies).length) return null;
  const parsedTools = RecordedBuildToolsSchema.safeParse(tools);
  if (!parsedTools.success) return null;
  const commands: string[][] = [];
  for (const command of audit.commands) {
    if (command.phase !== "build") continue;
    const actual = unwrapBuildCommand(command.argv);
    if (!actual?.length) return null;
    if (isBuildCachePreparation(actual, root)) continue;
    // Earlier receipts preserved the trailing slash on the root itself
    const normalized = normalizeBuildArguments(command.argv, root, (value) => value === `${root}/`
      ? "$BUILD_ROOT/" : normalizeBuildPath(value, root));
    if (!normalized) return null;
    commands.push(normalized);
  }
  const stableDependencies = Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const value = { version: 1 as const, commands, dependencies: stableDependencies, tools: parsedTools.data };
  const parsed = RecordedBuildReceiptV1Schema.safeParse({ ...value, sha256: await sha256(JSON.stringify(value)) });
  return parsed.success ? parsed.data : null;
}

export async function recordedBuildReceipt(audit: CommandAudit, root: string,
  dependencies: Readonly<Record<string, string>>, tools: RecordedBuildTools,
  inputs: { units?: readonly RecordedBuildUnitInput[]; auxiliaryUnits?: readonly RecordedBuildAuxiliaryUnitInput[];
    toolVersions?: RecordedBuildToolVersions; linkProof?: PeerLinkProof; executableSha256?: string;
    environmentSha256?: string; linkInputs?: readonly z.infer<typeof linkInput>[] } = {}): Promise<z.infer<typeof RecordedBuildReceiptV2Schema> | null> {
  const entries = receiptCommands(audit, root);
  const parsedTools = RecordedBuildToolsSchema.safeParse(tools);
  const parsedUnits = z.array(RecordedBuildUnitInputSchema).max(2).safeParse(inputs.units ?? []);
  const parsedAuxiliary = z.array(RecordedBuildAuxiliaryUnitInputSchema).max(8).safeParse(inputs.auxiliaryUnits ?? []);
  const parsedLinkInputs = z.array(linkInput).min(1).max(4096).safeParse(inputs.linkInputs);
  if (!entries || !parsedTools.success || !parsedUnits.success || !parsedAuxiliary.success ||
      (inputs.linkInputs !== undefined && !parsedLinkInputs.success) ||
      !Object.keys(dependencies).length || Object.keys(dependencies).some((name) => !role.safeParse(name).success)) return null;
  const linkInputs = parsedLinkInputs.success ? parsedLinkInputs.data : undefined;
  const namedInputs = linkInputs?.filter(({ role: name }) => name !== "other").map(({ role: name }) => name) ?? [];
  if (new Set(namedInputs).size !== namedInputs.length ||
      (linkInputs && parsedUnits.data.some(({ language }) => !namedInputs.includes(`${language}-object`)))) return null;
  if (linkInputs && inputs.linkProof && (linkInputs.length !== inputs.linkProof.inputs.length ||
      linkInputs.some((entry, index) => entry.sha256 !== inputs.linkProof!.inputs[index]!.sha256 ||
        ((entry.role === "c-object" || entry.role === "rust-object") && entry.role !== inputs.linkProof!.inputs[index]!.role)))) return null;
  const commands = entries.map(({ argv }) => argv);
  const units: z.infer<typeof unit>[] = [];
  for (const identity of parsedUnits.data) {
    if (units.some(({ language }) => language >= identity.language)) return null;
    const matching = commands.filter((command) => producesUnit(command, identity.language));
    if (matching.length !== 1) return null;
    const driver = matching[0]![0]!.split("/").at(-1) === "rust-mutex-sites";
    if ((identity.language === "c" && (identity.compilerSha256 !== parsedTools.data.clang || identity.driverSha256 !== undefined)) ||
        (identity.language === "rust" && (identity.compilerSha256 !== parsedTools.data.rustc ||
          identity.driverSha256 !== (driver ? parsedTools.data.rustDriver : undefined) || (driver && !identity.driverSha256)))) return null;
    units.push({ ...identity, invocationSha256: await sha256(canonicalJson(matching[0])) });
  }
  const auxiliaryUnits: z.infer<typeof auxiliary>[] = [];
  const entriesByIndex = new Map(entries.map((entry) => [entry.index, entry.argv]));
  const usedCommands = new Set<number>();
  for (const input of parsedAuxiliary.data) {
    if (auxiliaryUnits.some(({ role: name }) => name >= input.role) || input.commandIndexes.some((index, position) =>
      usedCommands.has(index) || (position > 0 && input.commandIndexes[position - 1]! >= index))) return null;
    const selected = input.commandIndexes.map((index) => entriesByIndex.get(index));
    if (selected.some((command) => !command)) return null;
    const selectedCommands = selected.filter((command): command is string[] => command !== undefined);
    if (!auxiliaryCommandsMatch(input, selectedCommands, parsedTools.data)) return null;
    input.commandIndexes.forEach((index) => usedCommands.add(index));
    const { commandIndexes: _indexes, ...identity } = input;
    auxiliaryUnits.push({ ...identity, invocationSha256: await sha256(canonicalJson(selectedCommands)) });
  }
  const compiled = (["c", "rust"] as const).filter((language) => commands.some((command) => producesUnit(command, language)));
  const value = { version: 2 as const, dependencies: Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    tools: parsedTools.data, toolVersions: inputs.toolVersions ?? {}, units, auxiliaryUnits, linkProof: inputs.linkProof ?? null,
    invocationSha256: await sha256(canonicalJson(commands)),
    environmentSha256: inputs.environmentSha256 ?? null, linkInputsSha256: linkInputs ? await sha256(canonicalJson(linkInputs)) : null,
    executableSha256: inputs.executableSha256 ?? null,
    completeness: { units: units.length > 0 && units.length === compiled.length, auxiliaryUnits: false,
      environment: false, linkInputs: false } };
  const parsed = RecordedBuildReceiptV2Schema.safeParse({ ...value, sha256: await sha256(canonicalJson(value)) });
  return parsed.success ? parsed.data : null;
}
