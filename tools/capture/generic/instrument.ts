// Plans and applies generic source instrumentation
// Collects supported call, resource, check and synchronization sites
// Returns generated units with metadata and source mappings

import { Parser, type Language as Grammar, type Tree } from "web-tree-sitter";
import { loadLanguages, parseWithDeadline } from "../../../src/server/parsers/loader";
import { lineAt, lineOffsets } from "../../../src/core/trace/location";
import { walk } from "../../../src/server/parsers/common";
import { recoveredSafe } from "../../../src/server/parsers/rust-attributes";
import { canonicalize, SourceError } from "../../../src/core/source/input";
import { UnsupportedCapture } from "../source-edits";
import { applyEdits, type EditedSource, type Span } from "./source/edits";
import { unchangedSourceMap } from "./source/edits";
import { cHeaderOffset, declarations } from "./source/declarations";
import { atomicProbes } from "./probes/sync";
import { barrierProbes } from "./probes/sync";
import { scalarProbes } from "./probes/c";
import { cPointerProbes } from "./probes/c";
import { rustFieldProbes } from "./probes/rust";
import { rustPointerProbes } from "./probes/rust";
import { rustStaticProbes } from "./probes/rust";
import { checkProbes } from "./probes/checks";
import { assertionLocations, planAssertions, type PendingAssertion } from "./probes/checks";
import { planGenericLockRoots, type LockPlan } from "./probes/locks";
import { insideConst, rustConstRanges } from "./source/locations";
import { preserveRustLocations } from "./source/locations";
import { rustWorkerLocationEdits } from "./source/locations";
import { rejectCSelfInclude, rejectRustSelfInclude } from "./source/locations";
import { overlapsCFunction, protectedCFunctions } from "./probes/c";
import type { CPreflight } from "../../../src/core/capture/c-preflight";
import { checkCPreflight } from "./c-preflight/semantic";
import { cPreflightSourceMatches } from "../../../src/core/capture/c-preflight";
import type { GenericInput, GenericResult, Language, Planning } from "./model";

function checkUnit(unit: string, original: string): void {
  if (unit === "") return;
  if (unit.length !== original.length) throw new Error("Source unit does not preserve original offsets");
  for (let index = 0; index < unit.length; index++) {
    if (unit[index] !== original[index] && (unit[index] !== " " || original[index] === "\n")) {
      throw new Error("Source unit does not preserve original offsets");
    }
  }
}

function rustModules(root: Tree["rootNode"], state: Planning, locks: LockPlan, checks: boolean): void {
  const item = root.namedChildren.find((child) => !["inner_attribute_item", "line_comment", "block_comment", "shebang"].includes(child.type));
  if (item) {
    const lockModule = locks.edits.rust.length ? '#[path = "locks.rs"] mod __witnesslane_locks;\n' : "";
    const checkModule = checks ? '#[path = "check.rs"] mod __witnesslane_check;\n' : "";
    state.edits.push({ start: item.startIndex, end: item.startIndex, text: lockModule + checkModule });
  }
}

function runtimeEdits(root: Tree["rootNode"], state: Planning, locks: LockPlan): void {
  state.edits.push(...locks.edits[state.language]);
  for (const site of locks.sites.filter((item) => item.language === state.language)) {
    state.sites.push({ id: site.id, language: state.language, label: site.kind, callableId: null, resourceId: null, span: { start: site.start, end: site.end } });
  }
  const checks = state.language === "rust" && state.sites.some((site) => site.label === "equality check");
  if (!locks.edits[state.language].length && !checks) return;
  if (state.language === "rust") return rustModules(root, state, locks, checks);
  const first = cHeaderOffset(root, state);
  if (first !== null) state.edits.push({ start: first, end: first, text: '\n#include "locks.h"\n' });
}

function checkSyntax(language: Language, tree: Tree): void {
  const ignored = new Set<number>();
  if (language === "rust") for (const node of walk(tree.rootNode)) {
    const safe = recoveredSafe(node);
    if (safe) ignored.add(safe.id);
  }
  const pending = [tree.rootNode];
  while (pending.length) {
    const node = pending.pop()!;
    if ((node.isError || node.isMissing) && !ignored.has(node.id)) throw new Error(`Invalid ${language} syntax`);
    pending.push(...node.children);
  }
}

function plan(language: Language, text: string, tree: Tree, host: Language, locks: LockPlan, observeSynchronization: boolean,
  syntaxMemory: boolean, constRanges: readonly Span[], protectedC: readonly Span[], selectedLines?: ReadonlySet<number>): Planning {
  const state: Planning = { language, text, edits: [], sites: [], callables: [], resources: [], diagnostics: [], bindings: new Map(), macros: new Set(), standardAtomics: false };
  declarations(tree.rootNode, state, host, protectedC);
  // Preserve Rust atomic arguments for the compiler observer
  if (syntaxMemory || language === "c") atomicProbes(tree.rootNode, state, selectedLines);
  if (syntaxMemory) {
    scalarProbes(tree.rootNode, state);
    rustFieldProbes(tree.rootNode, state);
    rustStaticProbes(tree.rootNode, state);
  }
  cPointerProbes(tree.rootNode, state, syntaxMemory);
  rustPointerProbes(tree.rootNode, state, syntaxMemory);
  // The compiler observes the resolved Rust wait, including locals and shared handles
  if (observeSynchronization && syntaxMemory) barrierProbes(tree.rootNode, state);
  checkProbes(tree.rootNode, state);
  if (language === "rust" && constRanges.length) {
    const before = state.edits.length;
    state.edits = state.edits.filter((edit) => !insideConst(constRanges, edit.start, edit.end));
    state.sites = state.sites.filter((site) => !insideConst(constRanges, site.span.start, site.span.end));
    state.callables = state.callables.filter((item) => !insideConst(constRanges, item.span.start, item.span.end));
    state.resources = state.resources.filter((item) => !insideConst(constRanges, item.span.start, item.span.end));
    if (state.edits.length !== before) state.diagnostics.push("Runtime source probes are omitted in Rust constant contexts");
  }
  if (selectedLines) state.diagnostics.push("Atomic syntax probes outside selected authored source lines were not installed");
  runtimeEdits(tree.rootNode, state, locks);
  if (language === "c" && protectedC.length) {
    const omitted = state.sites.filter((site) => overlapsCFunction(protectedC, site.span.start, site.span.end));
    const ids = omitted.map((site) => `"${site.id}"`);
    state.sites = state.sites.filter((site) => !overlapsCFunction(protectedC, site.span.start, site.span.end));
    state.edits = state.edits.filter((edit) => !overlapsCFunction(protectedC, edit.start, edit.end) &&
      !ids.some((id) => edit.text.includes(id)));
    state.diagnostics.push("C function probes were omitted where attributes or assembly may prevent safe calls");
  }
  return state;
}

function range(text: string, value: Span, offsets: readonly number[]) {
  if (value.end > text.length) throw new Error("Source range exceeds source");
  return { ...value, startLine: lineAt(offsets, value.start), endLine: lineAt(offsets, value.end) };
}

function metadata(states: Planning[], source: Record<Language, EditedSource>, original: string): GenericResult["metadata"] {
  const originalLines = lineOffsets(original);
  const lines = { c: lineOffsets(source.c.text), rust: lineOffsets(source.rust.text) };
  const mapped = (language: Language, value: Span) => range(source[language].text, source[language].map(value), lines[language]);
  const siteMap = states.flatMap((state) => state.sites.map((site) => ({
    id: site.id, label: site.label, language: site.language, sourceId: site.language,
    callableId: site.callableId, resourceId: site.resourceId,
    ...(site.checkKind && { checkKind: site.checkKind }),
    ...(site.checkEncoding && { checkEncoding: site.checkEncoding }),
    ...(site.checkUnsupported && { checkUnsupported: site.checkUnsupported }),
    range: mapped(site.language, site.span), original: { sourceId: "original", range: range(original, site.span, originalLines) },
  })));
  const callables = states.flatMap((state) => state.callables.map((item) => ({
    id: item.id, name: item.name, language: item.language, sourceId: item.language, range: mapped(item.language, item.span),
  })));
  const resources = states.flatMap((state) => state.resources.map((item) => ({
    id: item.id, name: item.name, sourceId: item.language, range: mapped(item.language, item.span),
  })));
  return { siteMap, callables, resources };
}

function checkGenerated(source: EditedSource): void {
  try { canonicalize(source.text); }
  catch (error) {
    if (error instanceof SourceError && (error.code === "SOURCE_TOO_LARGE" || error.code === "TOO_MANY_LINES")) {
      throw new UnsupportedCapture("Instrumented source exceeds the recording limit of 64 KiB or 2,000 lines. Reduce the source or number of observed operations.");
    }
    throw error;
  }
}

function applyPlans(input: GenericInput, states: Planning[], locks: LockPlan, assertions: PendingAssertion[]): GenericResult {
  const edited = {
    c: applyEdits(input.units.c, states.find((item) => item.language === "c")?.edits ?? []),
    rust: applyEdits(input.units.rust, states.find((item) => item.language === "rust")?.edits ?? []),
  };
  for (const source of Object.values(edited)) checkGenerated(source);
  const tables = metadata(states, edited, input.canonicalText);
  const sourceMaps: NonNullable<GenericResult["sourceMaps"]> = {};
  for (const language of ["c", "rust"] as const) {
    const map = unchangedSourceMap(input.units[language], input.canonicalText, edited[language].copied);
    if (map) sourceMaps[language] = map;
  }
  return {
    source: { c: edited.c.text, rust: edited.rust.text, original: input.canonicalText },
    metadata: tables,
    capabilities: [...new Set(tables.siteMap.map((site) => site.label))],
    diagnostics: [...states.flatMap((state) => state.diagnostics), ...locks.limitations],
    locks: { sites: locks.sites, limitations: locks.limitations, coverage: locks.coverage, coverageAssumptions: locks.coverageAssumptions },
    sourceMaps,
    ...(assertions.length ? { assertions: assertionLocations(edited.c, assertions) } : {}),
  };
}

function parsePlans(input: GenericInput, languages: Record<Language, Grammar>, observeSynchronization: boolean, syntaxMemory: boolean,
  cPreflight?: CPreflight): GenericResult {
  const parsed: { language: Language; parser: Parser; tree: Tree }[] = [];
  try {
    for (const language of ["c", "rust"] as const) {
      if (!input.units[language]) continue;
      const parser = new Parser();
      parser.setLanguage(languages[language]);
      let tree: Tree;
      try { tree = parseWithDeadline(parser, input.units[language], performance.now() + 2000); }
      catch (error) { parser.delete(); throw error; }
      parsed.push({ language, parser, tree });
      checkSyntax(language, tree);
      if (language === "rust") rejectRustSelfInclude(tree.rootNode);
      else rejectCSelfInclude(tree.rootNode);
    }
    const roots = Object.fromEntries(parsed.map((item) => [item.language, item.tree.rootNode]));
    const locks: LockPlan = observeSynchronization ? planGenericLockRoots(roots) :
      { edits: { c: [], rust: [] }, sites: [], limitations: [], coverage: "partial", coverageAssumptions: ["Synchronization probes disabled for comparison"] };
    const cTree = parsed.find((part) => part.language === "c");
    const protectedC = cTree ? cPreflight?.protectedFunctions ?? protectedCFunctions(cTree.tree.rootNode) : [];
    if (cTree && cPreflight) {
      const functions = [...walk(cTree.tree.rootNode)].filter((node) => node.type === "function_definition");
      if (protectedC.some((range) => !functions.some((node) => node.startIndex === range.start && node.endIndex === range.end))) {
        throw new Error("C semantic preflight ranges do not match the source");
      }
    }
    const lockCount = locks.sites.length;
    locks.edits.c = locks.edits.c.filter((edit) => !overlapsCFunction(protectedC, edit.start, edit.end));
    locks.sites = locks.sites.filter((site) => site.language !== "c" || !overlapsCFunction(protectedC, site.start, site.end));
    if (locks.sites.length !== lockCount) locks.limitations.push("C synchronization probes were omitted in functions with uncertain attributes");
    const rust = parsed.find((part) => part.language === "rust");
    const constRanges = rust ? rustConstRanges(rust.tree.rootNode) : [];
    locks.edits.rust = locks.edits.rust.filter((edit) => !insideConst(constRanges, edit.start, edit.end));
    locks.sites = locks.sites.filter((site) => site.language !== "rust" || !insideConst(constRanges, site.start, site.end));
    const focus = input.captureOptions?.focus;
    const selectedLines = focus?.kind === "source-lines" ? new Set(focus.lines) : undefined;
    const states = parsed.map(({ language, tree }) => plan(language, input.units[language], tree, input.host, locks,
      observeSynchronization, syntaxMemory, constRanges, protectedC, selectedLines));
    for (const { language, tree } of parsed) {
      const state = states.find((item) => item.language === language)!;
      if (language === "rust") {
        let preserved = preserveRustLocations(tree.rootNode, state.text, input.canonicalText, state.edits, !syntaxMemory);
        if (!preserved && !syntaxMemory) {
          const workerEdits = rustWorkerLocationEdits(tree.rootNode, state.text, state.edits, state.sites);
          const candidate = workerEdits ? preserveRustLocations(tree.rootNode, state.text, input.canonicalText, workerEdits, true) : null;
          if (candidate && !candidate.columnsChanged) {
            try { checkGenerated(applyEdits(state.text, candidate.edits)); preserved = candidate; }
            catch (error) { if (!(error instanceof UnsupportedCapture)) throw error; }
          }
        }
        if (preserved) {
          state.edits = preserved.edits;
          if (preserved.columnsChanged) state.diagnostics.unshift(syntaxMemory
            ? "Rust syntax probes may change caller columns"
            : "External Rust macros and caller-sensitive functions may see generated columns");
          continue;
        }
      } else {
        const sourceLines = /\b__LINE__\b/.test(state.text) ||
          (/#\s*include\s*<assert\.h>/.test(state.text) && /\bassert\s*\(/.test(state.text));
        if (!sourceLines) {
          if (/#\s*include\b/.test(state.text) && state.edits.some((edit) => edit.text.includes("\n"))) {
            state.diagnostics.unshift("Macros from C headers may see generated line numbers");
          }
          continue;
        }
      }
      // Keep the compiler observer when source probes would change program locations
      state.edits = [];
      state.sites = [];
      state.callables = [];
      state.resources = [];
      locks.edits[language] = [];
      locks.sites = locks.sites.filter((site) => site.language !== language);
      const message = `${language === "rust" ? "Rust" : "C"} source probes were omitted to preserve source-location values`;
      locks.limitations.push(message);
    }
    const c = parsed.find((part) => part.language === "c");
    const state = states.find((part) => part.language === "c");
    const assertions = c && state ? planAssertions(c.tree.rootNode, state, !syntaxMemory, protectedC) : [];
    return applyPlans(input, states, locks, assertions);
  } finally {
    for (const { tree, parser } of parsed) { tree.delete(); parser.delete(); }
  }
}

export async function instrumentGeneric(input: GenericInput, mode: "full" | "memory-only" | "compiler" = "full",
  cPreflight?: CPreflight): Promise<GenericResult> {
  for (const language of ["c", "rust"] as const) checkUnit(input.units[language], input.canonicalText);
  const checked = cPreflight ? await checkCPreflight(input.units.c, cPreflight) : undefined;
  if (checked && !cPreflightSourceMatches(checked, input.canonicalText, { text: input.units.c, sha256: checked.sourceSha256 })) {
    throw new Error("C semantic preflight source range does not match the original");
  }
  return parsePlans(input, await loadLanguages(), mode !== "memory-only", mode !== "compiler", checked);
}
