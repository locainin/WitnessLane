// Validates trace snapshots and referenced entities
// Checks source ranges, identities, and call ancestry

import { canonicalize, COMPILER_PASS_BYTES, COMPILER_SOURCE_BYTES, COMPILER_SOURCE_LINES, SOURCE_BYTES } from "../source/input";
import { splitsUnicodeCharacter } from "../text";
import { lineAt, lineOffsets } from "./location";
import type { TraceBundle } from "../trace";
import { canonicalJson, sha256 } from "./primitives";
import { reject, type Indexes } from "./validation-context";

type Site = TraceBundle["siteMap"][number];
type Call = TraceBundle["calls"][number];
type RangeReference = Pick<Site, "sourceId" | "range">;

function sourceLines(text: string, maxBytes: number, maxLines?: number): number[] {
  // Validation is shared with inspected text; the returned snapshot stays exact
  try { canonicalize(text, maxBytes, maxLines); } catch { reject("Source exceeds recording bounds or contains invalid characters"); }
  return lineOffsets(text);
}

function validRange(text: string, starts: number[], range: Site["range"]): void {
  if (range.start > range.end || range.end > text.length || lineAt(starts, range.start) !== range.startLine || lineAt(starts, range.end) !== range.endLine) reject("Invalid source range");
  for (const offset of [range.start, range.end]) {
    // A range cannot point into the second half of a Unicode character
    if (splitsUnicodeCharacter(text, offset)) reject("Source range splits a Unicode character");
  }
}

function validateSourceReference(item: RangeReference, indexes: Indexes, lines: Map<string, number[]>): void {
  const source = indexes.sources.get(item.sourceId);
  if (!source) reject("Unknown source reference");
  validRange(source.text, lines.get(source.id)!, item.range);
}

function uniqueEvidenceIds(bundle: TraceBundle): void {
  const ids = new Set<string>();
  // Source evidence kinds share the same identity namespace
  for (const item of [...bundle.siteMap, ...bundle.callables, ...bundle.resources]) {
    if (ids.has(item.id)) reject("Duplicate source evidence ID");
    ids.add(item.id);
  }
}

async function validateSnapshots(bundle: TraceBundle, compilerSources?: Readonly<{ passSha256: string; bridgeSha256: string }>): Promise<Map<string, number[]>> {
  const lines = new Map<string, number[]>();
  for (const source of bundle.sources) {
    const expected = source.id === "compiler-pass-cpp" ? compilerSources?.passSha256 :
      source.id === "compiler-probe-c" ? compilerSources?.bridgeSha256 : undefined;
    const compilerLimit = source.id === "compiler-pass-cpp" ? COMPILER_PASS_BYTES : COMPILER_SOURCE_BYTES;
    lines.set(source.id, expected === source.sha256 ? sourceLines(source.text, compilerLimit, COMPILER_SOURCE_LINES)
      : sourceLines(source.text, SOURCE_BYTES));
    if (await sha256(source.text) !== source.sha256) reject("Source hash mismatch");
  }
  // The map hash also covers each claimed original-to-instrumented mapping
  if (await sha256(canonicalJson(bundle.siteMap)) !== bundle.instrumentation.siteMapHash) reject("Site map hash mismatch");
  return lines;
}

function validateSite(site: Site, indexes: Indexes): void {
  if (site.checkUnsupported && site.checkKind) reject("Unsupported check cannot be an emitted site");
  if (site.checkEncoding && (site.checkKind !== "equality" || site.language !== "c")) reject("Invalid signed check site");
  if (site.callableId !== null) {
    const callable = indexes.callables.get(site.callableId);
    if (!callable || callable.sourceId !== site.sourceId || callable.language !== site.language) reject("Invalid site callable reference");
  }
  if (site.resourceId !== null && !indexes.resources.has(site.resourceId)) reject("Unknown site resource reference");
}

function validateSourceEntities(bundle: TraceBundle, indexes: Indexes, lines: Map<string, number[]>): void {
  uniqueEvidenceIds(bundle);
  for (const item of [...bundle.siteMap, ...bundle.callables, ...bundle.resources]) validateSourceReference(item, indexes, lines);
  for (const site of bundle.siteMap) {
    if (site.original !== null) validateSourceReference(site.original, indexes, lines);
    validateSite(site, indexes);
  }
}

function validateCallParents(calls: Call[], callIndex: Map<string, Call>): void {
  const done = new Set<string>();
  for (const call of calls) {
    const path: string[] = [];
    const visiting = new Set<string>();
    let current: Call | undefined = call;
    while (current && !done.has(current.id)) {
      // A parent always stays on the same native thread and cannot loop
      if (visiting.has(current.id)) reject("Cyclic call parent relation");
      visiting.add(current.id);
      path.push(current.id);
      if (current.parentId === null) break;
      const parent = callIndex.get(current.parentId);
      if (!parent || parent.threadId !== current.threadId) reject("Invalid call parent");
      current = parent;
    }
    for (const id of path) done.add(id);
  }
}

function validateRuntimeEntities(bundle: TraceBundle, indexes: Indexes): void {
  for (const instance of bundle.resourceInstances) if (!indexes.resources.has(instance.resourceId)) reject("Unknown resource instance reference");
  for (const call of bundle.calls) if (!indexes.callables.has(call.callableId) || !indexes.threads.has(call.threadId)) reject("Unknown call reference");
  validateCallParents(bundle.calls, indexes.calls);
}

export async function validateStructure(bundle: TraceBundle, indexes: Indexes,
  compilerSources?: Readonly<{ passSha256: string; bridgeSha256: string }>): Promise<void> {
  const lines = await validateSnapshots(bundle, compilerSources);
  validateSourceEntities(bundle, indexes, lines);
  validateRuntimeEntities(bundle, indexes);
}
