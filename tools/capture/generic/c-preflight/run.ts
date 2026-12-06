// Runs bounded semantic classification against the staged original C source
// Checks the same compiler and header inputs again before compilation

import { dirname, join } from "node:path";
import { realpath, rm, writeFile } from "node:fs/promises";
import { SOURCE_BYTES } from "../../../../src/core/source/input";
import { truncateText } from "../../../../src/core/text";
import { sha256 } from "../../../../src/core/trace";
import { checkInterrupted, timeoutBuild, type BuildContext } from "../../build/command";
import { readBoundedFile } from "../../files";
import { cCompilerInvocation } from "../../llvm-observer/build";
import { publicResult, run } from "../../supervisor";
import { cPreflightInputs } from "./inputs";
import type { CPreflight } from "../../../../src/core/capture/c-preflight";
import { cSemanticAstBytes, cSemanticPreflight } from "./semantic";

function llvmQuotedPath(path: string): string {
  return [...Buffer.from(path)].map((byte) => byte >= 32 && byte <= 126 && byte !== 34 && byte !== 92
    ? String.fromCharCode(byte) : `\\${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
}

function canonicalBaseline(text: string, source: string): string {
  const lines = text.split("\n");
  const matches = lines.flatMap((line, index) => line.startsWith("source_filename = ") ? [index] : []);
  const modules = lines.flatMap((line, index) => line.startsWith("; ModuleID = ") ? [index] : []);
  if (matches.length !== 1 || lines[matches[0]!] !== `source_filename = "${llvmQuotedPath(source)}"`) {
    throw new Error("Invalid C semantic preflight baseline source identity");
  }
  if (modules.length !== 1 || lines[modules[0]!] !== `; ModuleID = '${source}'`) {
    throw new Error("Invalid C semantic preflight baseline module identity");
  }
  lines[matches[0]!] = 'source_filename = "$WORK/source.c"';
  lines[modules[0]!] = "; ModuleID = '$WORK/source.c'";
  return lines.join("\n");
}

export async function runCPreflight(context: BuildContext, compiler: string, profile: "observe" | "observe-tsan", source: string,
  deadline = timeoutBuild, sourceRange = { start: 0, end: source.length }): Promise<{ receipt: CPreflight; verify: (adapted: string) => Promise<void>; optEnv: Record<string, string> }> {
  const file = join(context.scratch, "source.c");
  const original = join(context.scratch, "original-source.c");
  const toolchain = dirname(dirname(await realpath(compiler)));
  if (context.scratch.includes("=") || toolchain.includes("=")) throw new Error("C semantic preflight cannot map a directory containing '='");
  if (await readBoundedFile(file, SOURCE_BYTES) !== source) throw new Error("C semantic preflight source changed");
  const invocation = cCompilerInvocation(compiler, context.scratch, profile);
  const prefix = invocation.slice(0, -1);
  const execute = async (args: string[], stdoutLimit: number) => {
    const result = await run([...prefix, ...args, file], context.scratch, context.env, deadline, 1024 * 1024, context.prefix,
      undefined, context.signal, undefined, undefined, { recorded: false, stdoutLimit, owner: context.owner });
    // Compiler intermediates do not belong in recorded command output
    context.builds.push({ ...publicResult(result), stdout: "" });
    checkInterrupted(context.interrupted);
    if (result.execution.termination !== "exited" || result.execution.code !== "0" || result.stdoutTruncated || result.stderrTruncated || result.rawTruncated) {
      const detail = truncateText(result.stderr.replace(/[\u0000-\u001f\u007f]/g, " ").trim(), 320);
      throw new Error(`C semantic preflight failed or exceeded its output or time limit${detail ? `: ${detail}` : ""}`);
    }
    if (await readBoundedFile(file, SOURCE_BYTES) !== source) throw new Error("C semantic preflight source changed");
    return result;
  };
  const scan = await execute(["-M", "-MT", "wl-dependencies"], 1024 * 1024);
  const identity = await cPreflightInputs(compiler, context.scratch, context.env, invocation, file, scan.stdout);
  const astDepfile = join(context.scratch, "c-preflight-ast.d");
  const baselineDepfile = join(context.scratch, "c-preflight-baseline.d");
  const ast = await execute(["-Xclang", "-ast-dump=json", "-fsyntax-only", "-MD", "-MT", "wl-dependencies", "-MF", astDepfile], cSemanticAstBytes);
  const astDeps = await readBoundedFile(astDepfile, 1024 * 1024);
  await rm(astDepfile, { force: true });
  const afterAst = await cPreflightInputs(compiler, context.scratch, context.env, invocation, file, astDeps);
  if (JSON.stringify(afterAst) !== JSON.stringify(identity)) throw new Error("C semantic preflight inputs changed");
  const baseline = await execute([`-fdebug-prefix-map=${context.scratch}=$WORK`, `-fdebug-prefix-map=${toolchain}=$TOOLCHAIN`,
    "-fdebug-prefix-map=/usr/include=$SYSROOT/include", "-S", "-emit-llvm", "-o", "-", "-MD", "-MT", "wl-dependencies", "-MF", baselineDepfile], cSemanticAstBytes);
  const baselineDeps = await readBoundedFile(baselineDepfile, 1024 * 1024);
  await rm(baselineDepfile, { force: true });
  const afterBaseline = await cPreflightInputs(compiler, context.scratch, context.env, invocation, file, baselineDeps);
  if (JSON.stringify(afterBaseline) !== JSON.stringify(identity)) throw new Error("C semantic preflight inputs changed");
  const baselineText = canonicalBaseline(baseline.stdout, file);
  const baselineSha256 = await sha256(baselineText);
  const receipt = await cSemanticPreflight(source, file, ast.stdout, { ...identity, baselineSha256 }, sourceRange);
  const nakedText = receipt.nakedSymbols.map((name) => `${name}\n`).join("");
  const nakedSha256 = await sha256(nakedText);
  const baselineFile = join(context.scratch, "c-preflight.ll");
  const nakedFile = join(context.scratch, "c-preflight-naked.txt");
  await writeFile(baselineFile, baselineText, { flag: "wx", mode: 0o644 });
  await writeFile(nakedFile, nakedText, { flag: "wx", mode: 0o644 });
  const optEnv = { WL_OBSERVER_NAKED_BASELINE: baselineFile, WL_OBSERVER_NAKED_BASELINE_SHA256: baselineSha256,
    WL_OBSERVER_NAKED_RECEIPT: nakedFile, WL_OBSERVER_NAKED_RECEIPT_SHA256: nakedSha256 };
  return { receipt, verify: async (adapted) => {
    if (await readBoundedFile(original, SOURCE_BYTES) !== source || await readBoundedFile(file, SOURCE_BYTES) !== adapted) {
      throw new Error("C semantic preflight source changed");
    }
    const current = await cPreflightInputs(compiler, context.scratch, context.env, invocation, file, baselineDeps);
    if (JSON.stringify(current) !== JSON.stringify(identity) ||
        await sha256(await readBoundedFile(baselineFile, cSemanticAstBytes)) !== baselineSha256 ||
        await sha256(await readBoundedFile(nakedFile, cSemanticAstBytes)) !== nakedSha256) {
      throw new Error("C semantic preflight inputs changed");
    }
  }, optEnv };
}
