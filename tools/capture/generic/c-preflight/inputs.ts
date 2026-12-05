// Binds compiler preflight to the selected binary, flags and included headers
// Rejects ambiguous dependency rules and bounds file hashing work

import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { sha256 } from "../../../../src/core/trace";
import { normalizeBuildArguments, normalizeBuildPath } from "../../../../src/core/recording/build-receipt";
import { digestCaptureFile, digestResolvedCaptureFile } from "../../files";

const dependencyBytes = 1024 * 1024;
const headerBytes = 32 * 1024 * 1024;
const totalHeaderBytes = 128 * 1024 * 1024;
const compilerBytes = 512 * 1024 * 1024;
const maxDependencies = 2048;

function compareBytes(a: string, b: string): number { return Buffer.compare(Buffer.from(a), Buffer.from(b)); }

function relativeTo(root: string, path: string): string | null {
  const result = relative(root, path);
  return result === "" || (!isAbsolute(result) && result !== ".." && !result.startsWith("../")) ? result : null;
}

function workPath(path: string, work: string): string {
  const normalized = normalizeBuildPath(path, work);
  if (normalized === null) throw new Error("Invalid C semantic preflight path");
  return normalized.replaceAll("$BUILD_ROOT", "$WORK");
}

export function parseCDependencies(text: string, cwd: string): string[] {
  if (Buffer.byteLength(text) > dependencyBytes || !isAbsolute(cwd) || !text.startsWith("wl-dependencies:")) {
    throw new Error("Invalid C semantic preflight dependencies");
  }
  const dependencies: string[] = [];
  let word = "";
  let ended = false;
  const finish = () => {
    if (!word) return;
    // Remove only inert components so the filesystem resolves parents after symlinks
    const path = isAbsolute(word) ? word : `${cwd}/${word}`;
    dependencies.push(`/${path.split("/").filter((part) => part !== "" && part !== ".").join("/")}`);
    if (dependencies.length > maxDependencies) throw new Error("Too many C semantic preflight dependencies");
    word = "";
  };
  for (let i = "wl-dependencies:".length; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\") {
      const next = text[++i];
      if (next === "\n") continue;
      if (next !== " " && next !== "#" && next !== "\\" && next !== ":") {
        throw new Error("Invalid C semantic preflight dependencies");
      }
      word += next;
    } else if (char === "$") {
      if (text[++i] !== "$") throw new Error("Invalid C semantic preflight dependencies");
      word += "$";
    } else if (char === "\n") {
      finish();
      if (!/^[ \t\n]*$/.test(text.slice(i + 1))) throw new Error("Invalid C semantic preflight dependencies");
      ended = true;
      break;
    } else if (char === " " || char === "\t") finish();
    else if (char === "#" || char === ":" || char === "\0" || char === "\r") {
      throw new Error("Invalid C semantic preflight dependencies");
    } else word += char;
  }
  finish();
  dependencies.sort(compareBytes);
  if (!ended || !dependencies.length || dependencies.some((path, index) => index > 0 && path === dependencies[index - 1])) {
    throw new Error("Invalid C semantic preflight dependencies");
  }
  return dependencies;
}

export async function cPreflightInputs(compiler: string, cwd: string, env: NodeJS.ProcessEnv, argv: readonly string[],
  source: string, depfile: string): Promise<{ compilerSha256: string; invocationSha256: string; dependenciesSha256: string }> {
  const paths = parseCDependencies(depfile, cwd);
  const sourcePath = resolve(cwd, source);
  const work = dirname(sourcePath);
  if (resolve(cwd) !== work || argv[0] !== compiler || argv.at(-1) !== source) throw new Error("Invalid C semantic preflight invocation");
  if (!paths.includes(sourcePath)) throw new Error("C semantic preflight dependencies omit the source");
  const toolchain = dirname(dirname(await realpath(compiler)));
  const resolvedWork = await realpath(work);
  const dependencies: Array<{ class: string; logicalPath: string; contentSha256: string }> = [];
  let total = 0;
  for (const path of paths) {
    if (path === sourcePath) continue;
    const file = await digestResolvedCaptureFile(path, headerBytes);
    total += file.size;
    if (total > totalHeaderBytes) throw new Error("C semantic preflight headers exceed their limit");
    const fromWork = relativeTo(resolvedWork, file.resolved);
    const fromSystem = relativeTo("/usr/include", file.resolved);
    const fromToolchain = relativeTo(toolchain, file.resolved);
    const classification = fromWork !== null ? { class: "work", logicalPath: fromWork }
      : fromSystem !== null ? { class: "sysroot", logicalPath: fromSystem }
      : fromToolchain !== null ? { class: "toolchain", logicalPath: fromToolchain }
      : { class: "external", logicalPath: file.resolved };
    dependencies.push({ ...classification, contentSha256: file.hash });
  }
  dependencies.sort((a, b) => compareBytes(a.class, b.class) || compareBytes(a.logicalPath, b.logicalPath));
  if (dependencies.some((item, index) => index > 0 && item.class === dependencies[index - 1]!.class &&
      item.logicalPath === dependencies[index - 1]!.logicalPath)) throw new Error("Ambiguous C semantic preflight dependencies");
  const entries = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([left], [right]) => compareBytes(left, right)).map(([name, value]) =>
      [name, name === "HOME" || name === "TMPDIR" ? workPath(value, work) : value]);
  const command = normalizeBuildArguments(argv, work);
  if (!command) throw new Error("Invalid C semantic preflight invocation");
  command[0] = "$COMPILER/clang";
  for (let index = 1; index < command.length; index++) command[index] = command[index]!.replaceAll("$BUILD_ROOT", "$WORK");
  return { compilerSha256: (await digestCaptureFile(compiler, compilerBytes)).hash,
    invocationSha256: await sha256(JSON.stringify(["$WORK", entries, command])), dependenciesSha256: await sha256(JSON.stringify(dependencies)) };
}
