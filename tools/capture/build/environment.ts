// Canonical compiler environment descriptors and retained build-version validation

import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { normalizeBuildArguments, normalizeBuildPath } from "../../../src/core/recording/build-receipt";

export function validBuildVersion(line: string | null, sha256: string | null, allowAbsent: boolean): boolean {
  if (line === null || sha256 === null) return allowAbsent && line === null && sha256 === null;
  return /^[a-f0-9]{64}$/.test(sha256) && line.length > 0 && Buffer.byteLength(line) <= 512 &&
    line === line.trim() && !/[\/\\\x00-\x1f\x7f]/.test(line) &&
    createHash("sha256").update(line).digest("hex") === sha256;
}

export const buildToolRoles = ["clang", "opt", "rustc", "rustDriver", "linker", "linkerWrapper", "observerCompiler", "llvmConfig"] as const;
type Role = (typeof buildToolRoles)[number];
type Tool = Readonly<{ role: Role; path: string; sha256: string; versionLine: string | null; versionSha256: string | null }>;
type Request = Readonly<{ root: string; sysroot?: string | undefined; profile: "observe" | "observe-tsan"; target: string;
  tools: readonly Tool[]; commands: readonly Readonly<{ argv: readonly string[]; environment: readonly (readonly [string, string])[] }>[] }>;

const digest = /^[a-f0-9]{64}$/;
const roles = new Set<Role>(buildToolRoles);
const pathVariables = new Set(["WL_OBSERVER_SOURCE", "WL_OBSERVER_INVENTORY", "WL_OBSERVER_PEER_IR", "WL_OBSERVER_RUNTIME_IR",
  "WL_PROCESS_SUMMARY", "WL_OBSERVER_NAKED_BASELINE", "WL_OBSERVER_NAKED_RECEIPT", "WL_RUST_MUTEX_SITES", "WL_RUST_INERT_C_IR",
  "WL_RUNTIME_INVENTORY", "WL_LINKER_AUDIT_LINKER", "WL_LINKER_AUDIT_DIR"]);
const scalarVariables = new Set(["WL_OBSERVER_LANGUAGE", "WL_OBSERVER_MODE", "WL_OBSERVER_FOCUS", "WL_PROCESS_SUMMARY_SHA256",
  "WL_OBSERVER_NAKED_BASELINE_SHA256", "WL_OBSERVER_NAKED_RECEIPT_SHA256", "WL_PROCESS_MIXED", "WL_PROCESS_UNIT_IR_SHA256",
  "WL_PROCESS_PEER_IR_SHA256", "WL_OBSERVER_C_THREAD_PROFILE", "WL_OBSERVER_THREAD_HANDOFF_PROFILE", "WL_RUST_PTHREAD_CUSTODY",
  "WL_RUST_MUTEX_UNAVAILABLE", "WL_ASSERT_SITES", "WL_RUNTIME_IR_SHA256", "WL_LINKER_AUDIT_SHA256"]);
const flags = new Set(["-g", "-O0", "-O1", "-O2", "-pthread", "-fno-omit-frame-pointer", "-S", "-emit-llvm", "-c", "-x", "-o",
  "-I", "-L", "-D", "-U", "-C", "-Z", "-E", "-P", "-fPIC", "-shared", "-load-pass-plugin", "-verify-each", "-disable-output",
  "--crate-name", "--crate-type", "--emit", "--extern", "--cfg", "--remap-path-prefix", "--version", "--cxxflags", "--ldflags", "--libs"]);
const prefixes = ["-std=", "-fsanitize=", "-passes=", "--edition=", "--sysroot=", "--target=", "--crate-type=", "--remap-path-scope=",
  "-fdebug-prefix-map=", "-ffile-prefix-map=", "-fmacro-prefix-map=", "-fdebug-compilation-dir=", "-Clinker=", "-Clink-arg=", "-Zpre-link-arg=",
  "-fuse-ld=", "-I", "-L", "-D", "-U"];

function invalid(): never { throw new Error("Invalid build environment descriptor"); }

export function buildEnvironmentDescriptor(request: Request) {
  const { root, tools, commands } = request;
  if (!isAbsolute(root) || root === "/" || resolve(root) !== root || root.includes("=") ||
      request.target !== "x86_64-unknown-linux-gnu" || !["observe", "observe-tsan"].includes(request.profile) ||
      !tools.length || tools.length > roles.size || !commands.length || commands.length > 4096) invalid();
  if (request.sysroot && (!isAbsolute(request.sysroot) || resolve(request.sysroot) !== request.sysroot ||
      request.sysroot === "/" || request.sysroot === root || request.sysroot.startsWith(`${root}/`) || root.startsWith(`${request.sysroot}/`))) invalid();
  const byPath = new Map<string, Tool>();
  const byRole = new Set<Role>();
  for (const tool of tools) {
    if (!roles.has(tool.role) || !isAbsolute(tool.path) || resolve(tool.path) !== tool.path || byRole.has(tool.role) ||
        byPath.has(tool.path) || !digest.test(tool.sha256) ||
        !validBuildVersion(tool.versionLine, tool.versionSha256, tool.role === "linkerWrapper")) invalid();
    byRole.add(tool.role);
    byPath.set(tool.path, tool);
  }
  const path = (value: string): string | null => {
    if (/\$(?:BUILD_ROOT|SYSROOT|TOOL|SYSTEM|TOKEN)/.test(value) || /[\\\x00-\x1f\x7f]/.test(value)) return null;
    const tool = byPath.get(value);
    if (tool) return `$TOOL:${tool.role}`;
    if (value === "/usr/lib") return "$SYSTEM_LIB";
    if (request.sysroot && (value === request.sysroot || value.startsWith(`${request.sysroot}/`))) {
      const suffix = value.slice(request.sysroot.length);
      if (suffix.split("/").some((part) => part === "." || part === "..")) return null;
      return `$SYSROOT${suffix}`;
    }
    if (value === root || value.startsWith(`${root}/`)) return normalizeBuildPath(value, root);
    return value.startsWith("/") || value.includes(root) ? null : value;
  };
  const normalized = commands.map((command) => {
    if (!command.argv.length || command.argv.length > 4096 || !byPath.has(command.argv[0]!) ||
        command.argv.some((value) => /\$(?:BUILD_ROOT|SYSROOT|TOOL|SYSTEM|TOKEN)/.test(value))) invalid();
    const argv = normalizeBuildArguments(command.argv, root, path);
    if (!argv || argv.some((argument) => argument.startsWith("-") && !flags.has(argument) &&
        !prefixes.some((prefix) => argument.startsWith(prefix) && argument.length > prefix.length))) invalid();
    const safe = (value: string) => !/[\\\x00-\x1f\x7f]/.test(value) &&
      !value.replace(/\$(?:BUILD_ROOT|SYSROOT)(?:\/[A-Za-z0-9._+-]+)*/g, "").includes("/");
    if (argv.some((argument) => !safe(argument))) invalid();
    const environment: [string, string][] = [];
    for (const [name, value] of command.environment) {
      if (!name || (environment.length && environment[environment.length - 1]![0] >= name)) invalid();
      let normalized: string | null;
      if (name === "HOME" || name === "TMPDIR") normalized = value === root ? "$BUILD_ROOT" : null;
      else if (name === "LANG") normalized = value === "C" ? value : null;
      else if (name === "PATH") normalized = value === "/usr/bin:/bin" ? "$SYSTEM_PATH" : null;
      else if (name === "LD_LIBRARY_PATH") {
        const entries = value.split(":").map(path);
        normalized = entries.some((entry) => entry === null) ? null : entries.join(":");
      } else if (name === "WL_LINKER_AUDIT_TOKEN") {
        normalized = /^[a-f0-9]{64}$/.test(value) ? `$TOKEN:${createHash("sha256").update(value).digest("hex")}` : null;
      } else if (pathVariables.has(name)) normalized = path(value);
      else if (scalarVariables.has(name)) normalized = /^[A-Za-z0-9_.,:=+-]{1,4096}$/.test(value) ? value : null;
      else normalized = null;
      if (normalized === null || !safe(normalized)) invalid();
      environment.push([name, normalized]);
    }
    if (!["HOME", "LANG", "PATH", "TMPDIR"].every((name) => environment.some(([key]) => key === name))) invalid();
    return { argv, cwd: "$BUILD_ROOT", environment };
  });
  return { version: 1 as const, profile: request.profile, target: request.target,
    tools: tools.map(({ role, sha256, versionLine, versionSha256 }) => ({ role, sha256, versionLine, versionSha256 }))
      .sort((a, b) => a.role < b.role ? -1 : a.role > b.role ? 1 : 0), commands: normalized };
}
