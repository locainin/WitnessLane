// Reads the staged compiler's classification of C function bodies
// Binds the protected ranges to the source and selected build inputs

import { basename, isAbsolute, resolve } from "node:path";
import { Parser } from "web-tree-sitter";
import { z } from "zod";
import { sha256 } from "../../../../src/core/trace";
import { parseUnambiguousJson } from "../../../../src/core/recording/input";
import { CPreflightSchema, type CPreflight } from "../../../../src/core/capture/c-preflight";
import { walk } from "../../../../src/server/parsers/common";
import { loadLanguages, parseWithDeadline } from "../../../../src/server/parsers/loader";

export const cSemanticAstBytes = 8 * 1024 * 1024;
const symbol = z.string().max(512).regex(/^[A-Za-z_.$][A-Za-z0-9_.$]*$/);
type BuildIdentity = Pick<CPreflight, "compilerSha256" | "invocationSha256" | "dependenciesSha256" | "baselineSha256" | "filenameComparison">;
type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonObject : null;
}

function expandedLocation(value: unknown): JsonObject | null {
  const location = object(value);
  return object(location?.["expansionLoc"]) ?? location;
}

function isSourceLocation(location: JsonObject | null, sourceFile: string): boolean {
  if (!location || location["includedFrom"] !== undefined) return false;
  return typeof location["file"] !== "string" || resolve(location["file"]) === sourceFile;
}

function sourceOffset(bytes: Buffer, offset: unknown): number {
  if (!Number.isSafeInteger(offset) || (offset as number) < 0 || (offset as number) > bytes.length) {
    throw new Error("Invalid C semantic preflight source location");
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset as number)).length; }
  catch { throw new Error("Invalid C semantic preflight source location"); }
}

export async function cSemanticPreflight(source: string, sourceFile: string, astText: string,
  identity: BuildIdentity, sourceRange = { start: 0, end: source.length }): Promise<CPreflight> {
  if (!isAbsolute(sourceFile) || Buffer.byteLength(astText) > cSemanticAstBytes) throw new Error("Invalid C semantic preflight input");
  let ast: JsonObject | null;
  try { ast = object(parseUnambiguousJson(astText)); }
  catch { throw new Error("Invalid C semantic preflight output"); }
  if (ast?.["kind"] !== "TranslationUnitDecl" || !Array.isArray(ast["inner"])) throw new Error("Invalid C semantic preflight output");
  const language = (await loadLanguages()).c;
  const parser = new Parser();
  parser.setLanguage(language);
  let tree: ReturnType<typeof parseWithDeadline>;
  try { tree = parseWithDeadline(parser, source, performance.now() + 2000); }
  catch (error) { parser.delete(); throw error; }
  try {
    const functions = [...walk(tree.rootNode)].filter((node) => node.type === "function_definition")
      .map((node) => ({ start: node.startIndex, end: node.endIndex }));
    const protectedFunctions = new Map<number, { start: number; end: number; symbol: string }>();
    const nakedSymbols = new Set<string>();
    const nodes: unknown[] = [ast];
    const sourceBytes = Buffer.from(source);
    const path = resolve(sourceFile);
    while (nodes.length) {
      const node = object(nodes.pop());
      if (!node) continue;
      const inner = Array.isArray(node["inner"]) ? node["inner"] : [];
      for (const child of inner) nodes.push(child);
      if (node["kind"] !== "FunctionDecl") continue;
      const body = inner.map(object).find((item) => item?.["kind"] === "CompoundStmt");
      if (!body) continue;
      const declaration = expandedLocation(node["loc"]);
      if (inner.some((item) => object(item)?.["kind"] === "AnyX86InterruptAttr")) {
        let location = "included header";
        if (isSourceLocation(declaration, path) && Number.isSafeInteger(declaration?.["offset"])) {
          const offset = sourceOffset(sourceBytes, declaration?.["offset"]);
          location = `source.c:${source.slice(0, offset).split("\n").length}`;
        } else if (typeof declaration?.["file"] === "string" && Number.isSafeInteger(declaration["line"])) {
          location = `${basename(declaration["file"])}:${declaration["line"]}`;
        }
        const name = typeof node["name"] === "string" ? node["name"] : "function";
        throw new Error(`unsupported-calling-convention: ${location}: x86 interrupt function ${name} cannot be instrumented`);
      }
      if (!inner.some((item) => object(item)?.["kind"] === "NakedAttr")) continue;
      const named = symbol.safeParse(node["mangledName"]);
      if (!named.success || nakedSymbols.has(named.data)) throw new Error("C semantic preflight has an unsupported or duplicate naked symbol");
      nakedSymbols.add(named.data);
      const start = expandedLocation(object(body["range"])?.["begin"]);
      if (!isSourceLocation(declaration, path) || !isSourceLocation(start, path)) continue;
      const offset = sourceOffset(sourceBytes, start?.["offset"]);
      const matches = functions.filter((part) => offset >= part.start && offset < part.end);
      if (!matches.length) throw new Error("C semantic preflight could not map a naked function to source");
      for (const part of matches) {
        if (protectedFunctions.has(part.start)) throw new Error("C semantic preflight has ambiguous naked function locations");
        protectedFunctions.set(part.start, { ...part, symbol: named.data });
      }
    }
    return CPreflightSchema.parse({ version: 1, sourceSha256: await sha256(source), ...identity, sourceRange,
      nakedSymbols: [...nakedSymbols].sort(), protectedFunctions: [...protectedFunctions.values()].sort((a, b) => a.start - b.start) });
  } finally { tree.delete(); parser.delete(); }
}

export async function checkCPreflight(source: string, input: CPreflight): Promise<CPreflight> {
  const receipt = CPreflightSchema.parse(input);
  if (receipt.sourceSha256 !== await sha256(source)) throw new Error("C semantic preflight does not match the source");
  return receipt;
}
