// Builds a path-free description of one inspected linker reproduction
// Retains token order and input identities without claiming link completeness

import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { auxiliaryFiles } from "../../../src/core/capture/runtime-effects";
import { PROCESS_PROVIDER_PROFILE_SHA256 } from "../../../src/core/capture/process-provider-obligation";
import profile from "../llvm-observer/process-provider-effects.json" with { type: "json" };
import type { LinkerArchive } from "../linker/archive";
import { validBuildVersion } from "./environment";

type Role = keyof typeof auxiliaryFiles | "c-object" | "rust-object";
type Input = Readonly<{ path: string; sha256: string }>;
type Request = Readonly<{
  archive: LinkerArchive;
  audit: Readonly<{ archiveSha256: string; inputs: readonly Input[]; linkerSha256: string; wrapperSha256: string; outputSha256: string }>;
  work: string; output: string; image: Uint8Array; linkerVersion: string; linkerVersionSha256: string;
  profile: "observe" | "observe-tsan"; target: string;
  interpreter: Readonly<{ sha256: string; buildId: string; profileSha256: string }>;
  known: readonly Readonly<Input & { role: Role }>[];
}>;

const digest = /^[a-f0-9]{64}$/;
const flags = new Set(["--eh-frame-hdr", "-pie", "--as-needed", "--no-as-needed", "--push-state", "--pop-state",
  "--start-group", "--end-group", "--gc-sections", "--no-gc-sections", "--build-id=sha1"]);
const rolePath = (role: Role) => role === "c-object" ? "c.o" : role === "rust-object" ? "rust.o" : auxiliaryFiles[role][2];

function invalid(): never { throw new Error("Invalid linker build descriptor"); }

// Verify every named object against the retained archive before replacing paths
export function buildLinkDescriptor(request: Request) {
  const { archive, audit, work, output, image, known, interpreter } = request;
  if (!isAbsolute(work) || resolve(work) !== work || output !== join(work, "compiler-target") ||
      request.target !== "x86_64-unknown-linux-gnu" || !["observe", "observe-tsan"].includes(request.profile) ||
      ![audit.archiveSha256, audit.linkerSha256, audit.wrapperSha256, audit.outputSha256, request.linkerVersionSha256]
        .every((value) => digest.test(value)) || archive.sha256 !== audit.archiveSha256 ||
      !validBuildVersion(request.linkerVersion, request.linkerVersionSha256, false) ||
      image.length === 0 || image.length > 512 * 1024 * 1024 ||
      createHash("sha256").update(image).digest("hex") !== audit.outputSha256 ||
      interpreter.sha256 !== profile.interpreter.objectSha256 || interpreter.buildId !== profile.interpreter.buildId ||
      interpreter.profileSha256 !== PROCESS_PROVIDER_PROFILE_SHA256 ||
      !archive.inputs.length || archive.inputs.length > 4096 || archive.unclassified.length || archive.inputs.length !== audit.inputs.length ||
      archive.inputs.some((input, index) => input.path !== audit.inputs[index]?.path || input.sha256 !== audit.inputs[index]?.sha256)) invalid();
  const byPath = new Map<string, Input>();
  const hashes = new Set<string>();
  for (const input of archive.inputs) {
    if (!isAbsolute(input.path) || resolve(input.path) !== input.path || !digest.test(input.sha256) ||
        byPath.has(input.path) || hashes.has(input.sha256)) invalid();
    byPath.set(input.path, input);
    hashes.add(input.sha256);
  }
  const named = new Map<string, Role>();
  const roles = new Set<Role>();
  for (const item of known) {
    if ((item.role !== "c-object" && item.role !== "rust-object" && !Object.hasOwn(auxiliaryFiles, item.role)) ||
        item.path !== join(work, rolePath(item.role)) || roles.has(item.role) ||
        named.has(item.path) || byPath.get(item.path)?.sha256 !== item.sha256) invalid();
    roles.add(item.role);
    named.set(item.path, item.role);
  }
  if (!known.length) invalid();
  const authoredNames = ["c.o", "rust.o", ...Object.values(auxiliaryFiles).map((files) => files[2])];
  if (authoredNames.some((name) => byPath.has(join(work, name)) && !named.has(join(work, name)))) invalid();
  const inputs = archive.inputs.map((item) => ({ role: named.get(item.path) ?? "other", sha256: item.sha256 }))
    .sort((a, b) => a.role < b.role ? -1 : a.role > b.role ? 1 : a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0);
  const scripts = archive.scripts.map(({ path, text }) => {
    const source = byPath.get(path);
    if (!source || createHash("sha256").update(text).digest("hex") !== source.sha256 || text.length > 1024 * 1024) invalid();
    const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, " ");
    const words = cleaned.match(/[A-Za-z0-9_+./:=-]+|[(),]/g) ?? [];
    if (!words.length || cleaned.replace(/[A-Za-z0-9_+./:=-]+|[(),]|\s/g, "")) invalid();
    const groups: ("inputs" | "format")[] = [];
    const dependencies: string[] = [];
    for (let index = 0; index < words.length; index++) {
      const word = words[index]!;
      if (["INPUT", "GROUP", "AS_NEEDED", "OUTPUT_FORMAT", "OUTPUT_ARCH"].includes(word)) {
        if (words[++index] !== "(") invalid();
        groups.push(word === "OUTPUT_FORMAT" || word === "OUTPUT_ARCH" ? "format" : "inputs");
      } else if (word === ")") {
        if (!groups.pop()) invalid();
      } else if (word === "," && groups.at(-1) === "format") continue;
      else if (groups.at(-1) === "format" && /^[A-Za-z0-9_+-]+$/.test(word)) continue;
      else {
        if (groups.at(-1) !== "inputs") invalid();
        const candidates = word.startsWith("-l")
          ? archive.inputs.filter((input) => basename(input.path) === `lib${word.slice(2)}.so` || basename(input.path) === `lib${word.slice(2)}.a`)
          : word.startsWith("/") ? archive.inputs.filter((input) => input.path === word)
          : word.includes("/") ? [] : archive.inputs.filter((input) => basename(input.path) === word);
        if (candidates.length !== 1) invalid();
        dependencies.push(candidates[0]!.sha256);
      }
    }
    if (groups.length) invalid();
    return { sha256: source.sha256, dependencies };
  }).sort((a, b) => a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0);
  const scriptMap = new Map(scripts.map((script) => [script.sha256, script.dependencies]));
  const visited = new Set<string>(), active = new Set<string>();
  for (const script of scripts) {
    const pending: [string, boolean][] = [[script.sha256, false]];
    while (pending.length) {
      const [current, exit] = pending.pop()!;
      if (exit) { active.delete(current); visited.add(current); continue; }
      if (visited.has(current)) continue;
      if (active.has(current)) invalid();
      active.add(current);
      pending.push([current, true]);
      for (const dependency of scriptMap.get(current) ?? []) if (scriptMap.has(dependency)) pending.push([dependency, false]);
    }
  }

  // A deliberately narrow grammar rejects response quoting and unknown switches
  if (!archive.response || archive.response.length > 4 * 1024 * 1024 || /[^\x20-\x7e\n]/.test(archive.response)) invalid();
  const raw = archive.response.trim().split(/\s+/);
  if (raw.length > 4096 || raw.some((item) => !/^[A-Za-z0-9_+./,:=@-]+$/.test(item))) invalid();
  const tokens: string[] = [];
  const directories = new Map<string, string>();
  const seen = new Set<string>();
  const states: ("group" | "state")[] = [];
  const next = (index: number) => raw[index + 1] ?? invalid();
  for (let index = 0; index < raw.length; index++) {
    const token = raw[index]!;
    if (token === "--chroot" || token === "-o" || token === "-dynamic-linker" || token === "-m" || token === "--hash-style" || token === "--Map") {
      if (seen.has(token)) invalid();
      seen.add(token);
      const value = next(index++);
      if (token === "--chroot" && value === ".") tokens.push(token, "$ROOT");
      else if (token === "-o" && value === basename(output)) tokens.push(token, "$OUTPUT");
      else if (token === "-dynamic-linker" && value === profile.interpreter.path) tokens.push(token, "$INTERPRETER");
      else if (token === "-m" && value === "elf_x86_64") tokens.push(token, value);
      else if (token === "--hash-style" && ["gnu", "sysv", "both"].includes(value)) tokens.push(token, value);
      else if (token === "--Map" && value === "link.map") tokens.push(token, "$AUDIT_MAP");
      else invalid();
    } else if (token === "--cref") {
      if (seen.has(token)) invalid();
      seen.add(token);
      tokens.push(token);
    } else if (token === "-L") {
      const value = next(index++);
      if (value.startsWith("/") || !value || value.split("/").some((part) => !part || part === "." || part === "..")) invalid();
      let ref = directories.get(value);
      if (!ref) { ref = `$SEARCH:${directories.size}`; directories.set(value, ref); }
      tokens.push(token, ref);
    } else if (token === "-l") {
      const value = next(index++);
      if (!/^[A-Za-z0-9_+.-]{1,128}$/.test(value) || !archive.inputs.some(({ path }) =>
        basename(path) === `lib${value}.so` || basename(path) === `lib${value}.a`)) invalid();
      tokens.push(token, value);
    } else if (flags.has(token)) {
      if (token === "--start-group") states.push("group");
      if (token === "--push-state") states.push("state");
      if (token === "--end-group" && states.pop() !== "group") invalid();
      if (token === "--pop-state" && states.pop() !== "state") invalid();
      tokens.push(token);
    }
    else {
      if (token.startsWith("-") || token.startsWith("/") || token.split("/").some((part) => !part || part === "." || part === "..")) invalid();
      const input = byPath.get(`/${token}`);
      if (!input) invalid();
      tokens.push(`$INPUT:${input.sha256}`);
    }
  }
  if (states.length || !["--chroot", "-o", "-dynamic-linker", "-m", "--hash-style"].every((item) => seen.has(item)) ||
      seen.has("--Map") !== seen.has("--cref")) invalid();
  // Search labels expose only which retained files were in each captured directory
  const search = [...directories].map(([directory, ref]) => ({ ref, inputs: archive.inputs
    .filter((item) => dirname(item.path) === `/${directory}`).map((item) => item.sha256).sort() }));
  return { version: 1 as const, profile: request.profile, target: request.target,
    linker: { sha256: audit.linkerSha256, wrapperSha256: audit.wrapperSha256, versionLine: request.linkerVersion,
      versionSha256: request.linkerVersionSha256 },
    executableSha256: audit.outputSha256, interpreter, archiveSha256: archive.sha256, tokens, inputs, scripts, search };
}
