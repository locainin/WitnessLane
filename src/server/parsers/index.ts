// Coordinates parsing of the selected source regions
// Combines language facts and reports incomplete inspections
// Applies shared budgets while preserving source offsets

import { Parser } from "web-tree-sitter";
import { SourceError } from "../../core/source/input";
import { findRelationships, MAX_RELATIONSHIPS, type DirectCall } from "../../core/source/relationships";
import { findBindings, type AddressSite } from "../../core/source/operations";
import type { AccessFact, Diagnostic, FunctionFact, ResourceFact, SourceFacts, SourceRegion } from "../../core/source/protocol";
import { MAX_ACCESSES, MAX_ADDRESSES, MAX_CALLS, MAX_FUNCTIONS, MAX_RESOURCES, type ParsedLanguage } from "./common";
import { chooseLanguage, fencedBlocks, MAX_REGIONS, ParseBudget, sourceRange, tokenContent, viewOf,
  type Observation, type Span, type Token } from "./detection";
import { loadLanguages } from "./loader";

type GrammarPair = { c: Observation; rust: Observation };
type CandidateContent = NonNullable<ReturnType<typeof tokenContent>> & { value: string };

function region(text: string, span: Span, language: SourceRegion["language"], context: SourceRegion["context"],
  status: SourceRegion["status"], participation: SourceRegion["buildParticipation"], evidence: string): SourceRegion {
  return { id: `region:${language}:${span.start}:${span.end}`, language, context, status,
    buildParticipation: participation, range: sourceRange(text, span), evidence };
}

function appendDiagnostics(target: Diagnostic[], items: Diagnostic[]): void {
  for (const item of items) {
    if (target.length >= 49) {
      if (target.length === 49) target.push({ language: "source", message: "Further diagnostics were omitted", range: null });
      break;
    }
    target.push(item);
  }
}

function reportLimit(diagnostics: Diagnostic[]): void {
  const item: Diagnostic = { language: "source", message: "Inspection reached a limit; inspect a smaller source unit for remaining facts", range: null };
  if (diagnostics.some((entry) => entry.message === item.message)) return;
  if (diagnostics.length < 50) diagnostics.push(item);
  else diagnostics[49] = item;
}

function parseBoth(text: string, span: Span, budget: ParseBudget): GrammarPair | null {
  const view = viewOf(text, span);
  const c = budget.parse("c", view);
  if (!c || budget.limited) return null;
  const rust = budget.parse("rust", view);
  if (!rust || budget.limited) return null;
  return { c, rust };
}

function unresolvedSource(text: string, span: Span, context: "source" | "code-block", budget: ParseBudget,
  pair: GrammarPair, regions: SourceRegion[], unclassified: Observation[], diagnostics: Diagnostic[]): void {
  regions.push(region(text, span, "unresolved", context, "unresolved", "unconfirmed", "The syntax does not establish one language"));
  // With no host language, only token boundaries agreed by both grammars are safe to inspect
  const tokens = pair.c.tokens.filter((token) => pair.rust.tokens.some((other) =>
    token.type === other.type && token.start === other.start && token.end === other.end));
  const tokensTruncated = pair.c.tokensTruncated || pair.rust.tokensTruncated;
  if (tokensTruncated) budget.limited = true;
  if (tokens.length) unclassified.push({ ...pair.c, tokens, tokensTruncated });
  appendDiagnostics(diagnostics, [{ language: "source", message: "Source language is ambiguous or incomplete", range: sourceRange(text, span) }]);
}

function sourceUnit(text: string, span: Span, context: "source" | "code-block", budget: ParseBudget,
  regions: SourceRegion[], selected: Observation[], unclassified: Observation[], diagnostics: Diagnostic[]): boolean {
  const pair = parseBoth(text, span, budget);
  if (!pair) {
    regions.push(region(text, span, "unresolved", context, "unresolved", "unconfirmed", "Inspection stopped at a limit"));
    return false;
  }
  const chosen = chooseLanguage(pair.c, pair.rust);
  if (!chosen) {
    unresolvedSource(text, span, context, budget, pair, regions, unclassified, diagnostics);
    return false;
  }
  const complete = chosen.parsed.diagnostics.length === 0;
  regions.push(complete
    ? region(text, span, chosen.language, context, "resolved", "source", "Language selected from parsed source constructs")
    : region(text, span, chosen.language, context, "candidate", "unconfirmed", "The parser recovered from incomplete syntax"));
  selected.push(chosen);
  appendDiagnostics(diagnostics, chosen.parsed.diagnostics);
  appendDiagnostics(diagnostics, chosen.parsed.resolutionDiagnostics);
  return complete;
}

function canInspectRegion(regions: SourceRegion[], budget: ParseBudget): boolean {
  if (budget.limited || regions.length >= MAX_REGIONS) { budget.limited = true; return false; }
  return true;
}

function orderedTokens(text: string, source: Observation): Token[] {
  // Multiline comments are inspected first so short prose cannot exhaust the budget first
  return [...source.tokens].sort((a, b) =>
    Number(text.slice(b.start, b.end).includes("\n") && b.type === "comment") -
    Number(text.slice(a.start, a.end).includes("\n") && a.type === "comment"));
}

function eligibleContent(text: string, token: Token): CandidateContent | null {
  const content = tokenContent(text, token);
  if (!content) return null;
  const value = text.slice(content.span.start, content.span.end);
  // Punctuation filters prose without guessing a language from words
  if (!content.label && !/[{}();]/.test(value)) return null;
  return { ...content, value };
}

function unresolvedCandidate(text: string, token: Token, content: CandidateContent, pair: GrammarPair,
  regions: SourceRegion[], diagnostics: Diagnostic[]): boolean {
  if (token.type !== "comment") return true;
  if (!content.label && (!/[({]/.test(content.value) || !/[{};]/.test(content.value))) return true;
  if (!pair.c.parsed.diagnostics.length && !pair.rust.parsed.diagnostics.length) return true;
  regions.push(region(text, content.span, "unresolved", token.type, "unresolved", "unconfirmed",
    "Possible code in this text could not be classified"));
  appendDiagnostics(diagnostics, [{ language: "source", message: "Possible embedded syntax is incomplete or ambiguous", range: sourceRange(text, content.span) }]);
  return false;
}

function appendCandidate(text: string, token: Token, content: CandidateContent, pair: GrammarPair,
  regions: SourceRegion[], selected: Observation[], diagnostics: Diagnostic[]): boolean {
  const found = chooseLanguage(pair.c, pair.rust);
  if (!found || (found.parsed.diagnostics.length > 0 && !found.parsed.functions.some((fn) => fn.kind === "definition"))) {
    return unresolvedCandidate(text, token, content, pair, regions, diagnostics);
  }
  regions.push(region(text, content.span, found.language, token.type, "candidate", "unconfirmed",
    "Language syntax occurs inside a comment or string"));
  selected.push(found);
  appendDiagnostics(diagnostics, found.parsed.diagnostics);
  appendDiagnostics(diagnostics, found.parsed.resolutionDiagnostics);
  return found.parsed.diagnostics.length === 0;
}

function candidateUnits(text: string, source: Observation, budget: ParseBudget, regions: SourceRegion[], selected: Observation[],
  diagnostics: Diagnostic[]): boolean {
  if (budget.limited) return false;
  if (source.tokensTruncated) { budget.limited = true; return false; }
  let complete = true;
  for (const token of orderedTokens(text, source)) {
    const content = eligibleContent(text, token);
    if (!content) continue;
    if (!canInspectRegion(regions, budget)) return false;
    const pair = parseBoth(text, content.span, budget);
    if (!pair) return false;
    if (!appendCandidate(text, token, content, pair, regions, selected, diagnostics)) complete = false;
  }
  return complete;
}

function gather(selected: Observation[]): { functions: FunctionFact[]; calls: DirectCall[]; resources: ResourceFact[];
  accesses: AccessFact[]; addresses: AddressSite[]; parameters: ParsedLanguage["parameters"];
  scopes: ParsedLanguage["scopes"]; truncated: boolean; callsTruncated: boolean; sitesTruncated: boolean; limitations: string[] } {
  const functions: FunctionFact[] = [];
  const calls: DirectCall[] = [];
  const resources: ResourceFact[] = [];
  const accesses: AccessFact[] = [];
  const addresses: AddressSite[] = [];
  const parameters: ParsedLanguage["parameters"] = {};
  const scopes: ParsedLanguage["scopes"] = {};
  const limitations = new Set<string>();
  let truncated = false;
  let callsTruncated = false;
  let sitesTruncated = false;
  for (const observation of selected) {
    const parsed = observation.parsed;
    truncated ||= parsed.truncated || functions.length + parsed.functions.length > MAX_FUNCTIONS;
    callsTruncated ||= parsed.callsTruncated || calls.length + parsed.calls.length > MAX_CALLS;
    // Every region shares the same public fact limits
    sitesTruncated ||= parsed.sitesTruncated || resources.length + parsed.resources.length > MAX_RESOURCES ||
      accesses.length + parsed.accesses.length > MAX_ACCESSES || addresses.length + parsed.addressBindings.length > MAX_ADDRESSES;
    functions.push(...parsed.functions.slice(0, MAX_FUNCTIONS - functions.length));
    calls.push(...parsed.calls.slice(0, MAX_CALLS - calls.length));
    resources.push(...parsed.resources.slice(0, MAX_RESOURCES - resources.length));
    accesses.push(...parsed.accesses.slice(0, MAX_ACCESSES - accesses.length));
    addresses.push(...parsed.addressBindings.slice(0, MAX_ADDRESSES - addresses.length));
    Object.assign(parameters, parsed.parameters);
    Object.assign(scopes, parsed.scopes);
    for (const limit of parsed.limitations) limitations.add(limit);
  }
  functions.sort((a, b) => a.range.start - b.range.start);
  return { functions, calls, resources, accesses, addresses, parameters, scopes, truncated, callsTruncated, sitesTruncated, limitations: [...limitations] };
}

function entryPoint(source: Observation[], functions: FunctionFact[], uncertain: boolean): SourceFacts["detection"]["entryPoint"] {
  const ids = new Set(source.flatMap((item) => item.topMains));
  const mains = functions.filter((item) => ids.has(item.id));
  if (mains.length > 1) return { kind: "ambiguous", functionIds: mains.map((item) => item.id), reason: "More than one source definition of main was found" };
  if (uncertain || mains.some((item) => item.conditional)) return { kind: "unresolved", functionIds: mains.map((item) => item.id), reason: "Incomplete or conditional source prevents a unique entry point" };
  if (!mains.length) return { kind: "none", functionIds: [], reason: "No top-level source definition of main was found" };
  return { kind: mains[0]!.language, functionIds: [mains[0]!.id], reason: "A top-level source definition of main was found" };
}

function boundOutput(facts: SourceFacts): void {
  const encoder = new TextEncoder();
  if (encoder.encode(JSON.stringify(facts)).length < 950_000) return;
  facts.relationships = [];
  facts.resources = [];
  facts.accesses = [];
  facts.bindings = [];
  facts.detection.status = "partial";
  facts.detection.entryPoint = { kind: "unresolved", functionIds: [], reason: "Output was truncated" };
  facts.limitations.push("Output facts were truncated at the serialized size limit");
  reportLimit(facts.diagnostics);
  while (facts.functions.length && encoder.encode(JSON.stringify(facts)).length >= 950_000) {
    facts.functions.length = Math.floor(facts.functions.length / 2);
  }
}

type SourceUnits = {
  regions: SourceRegion[];
  source: Observation[];
  unclassified: Observation[];
  diagnostics: Diagnostic[];
  sourceComplete: boolean;
};

type DetectedUnits = Omit<SourceUnits, "unclassified"> & { selected: Observation[]; candidatesComplete: boolean };
type Collected = ReturnType<typeof gather>;

function sourceUnits(text: string, budget: ParseBudget): SourceUnits {
  const fences = fencedBlocks(text);
  const spans = fences ? fences.blocks : [{ start: 0, end: text.length }];
  const context = fences ? "code-block" : "source";
  const regions: SourceRegion[] = [];
  const source: Observation[] = [];
  const unclassified: Observation[] = [];
  const diagnostics: Diagnostic[] = [];
  let sourceComplete = !fences?.incomplete;
  if (fences?.incomplete) appendDiagnostics(diagnostics, [{ language: "source", message: "A fenced source block is incomplete", range: null }]);
  for (const span of spans) {
    if (!canInspectRegion(regions, budget)) { sourceComplete = false; break; }
    if (!sourceUnit(text, span, context, budget, regions, source, unclassified, diagnostics)) sourceComplete = false;
  }
  return { regions, source, unclassified, diagnostics, sourceComplete };
}

function detectUnits(text: string, budget: ParseBudget): DetectedUnits {
  const { regions, source, unclassified, diagnostics, sourceComplete } = sourceUnits(text, budget);
  const selected = [...source];
  let candidatesComplete = true;
  for (const item of [...source, ...unclassified]) {
    if (!candidateUnits(text, item, budget, regions, selected, diagnostics)) candidatesComplete = false;
  }
  return { regions, source, selected, diagnostics, sourceComplete, candidatesComplete };
}

function relationshipsFor(all: Collected, regions: SourceRegion[], limited: boolean): {
  relationships: SourceFacts["relationships"]; relationshipLimit: boolean;
} {
  const found = all.truncated ? [] : findRelationships(all.functions, all.calls, all.parameters, all.scopes, regions);
  // An uninspected region could contain another definition of an apparently unique target
  const relationships = limited ? found.filter((item) => item.kind === "declares" || item.kind === "unresolved-indirect") : found;
  return { relationships, relationshipLimit: found.length >= MAX_RELATIONSHIPS };
}

function limitationsFor(all: Collected, relationshipLimit: boolean, budgetLimited: boolean): string[] {
  return [
    "Static inspection does not execute code or verify ABI compatibility",
    "C includes, preprocessing, macros, and conditional compilation are not resolved",
    "Rust macros, conditional compilation, complex symbol expressions, and pointer aliases are not resolved",
    "Comment and string regions do not establish build participation",
    "Escaped string contents are not decoded for language detection",
    ...(all.truncated ? ["Function facts were truncated; relationships are omitted because symbol uniqueness is unknown"] : []),
    ...(all.callsTruncated ? ["Direct calls were truncated at the inspection limit"] : []),
    ...(all.sitesTruncated ? ["Resource or access facts reached the inspection limit; access and binding links are omitted"] : []),
    ...(relationshipLimit ? ["Relationships reached the inspection limit"] : []),
    ...(budgetLimited ? ["Region, parser attempt, parsed-byte, token, or syntax nesting limit reached; unique-target relationships are omitted"] : []),
    ...all.limitations,
  ];
}

function detectionFor(units: DetectedUnits, all: Collected, limited: boolean, budget: ParseBudget): SourceFacts["detection"] {
  const partial = !units.sourceComplete || !units.candidatesComplete || limited;
  return {
    status: units.source.length ? partial ? "partial" : "resolved" : "unresolved",
    languages: (["c", "rust"] as const).filter((language) => units.regions.some((item) => item.language === language)),
    entryPoint: entryPoint(units.source, all.functions, !units.source.length || !units.sourceComplete || all.truncated),
    metrics: budget.metrics,
  };
}

function operationsFor(all: Collected, relationships: SourceFacts["relationships"], limited: boolean): {
  resources: SourceFacts["resources"]; accesses: SourceFacts["accesses"]; bindings: SourceFacts["bindings"]; truncated: boolean;
} {
  const callableIds = new Set(all.functions.map((item) => item.id));
  const resources = all.resources.filter((item) => !item.ownerId || callableIds.has(item.ownerId));
  const found = limited ? { bindings: [], truncated: false } : findBindings(relationships, resources, all.parameters, all.addresses);
  return { resources, accesses: limited ? [] : all.accesses, bindings: found.bindings, truncated: found.truncated };
}

function assembleFacts(units: DetectedUnits, budget: ParseBudget): SourceFacts {
  const all = gather(units.selected);
  const { relationships, relationshipLimit } = relationshipsFor(all, units.regions, budget.limited);
  // Missing sites can hide a shadowing declaration, so avoid guessing links
  const semanticLimit = budget.limited || all.truncated || all.callsTruncated || all.sitesTruncated;
  const operations = operationsFor(all, relationships, semanticLimit);
  const limited = semanticLimit || relationshipLimit || operations.truncated;
  if (limited) reportLimit(units.diagnostics);
  const facts: SourceFacts = {
    regions: units.regions,
    detection: detectionFor(units, all, limited, budget),
    functions: all.functions,
    relationships,
    resources: operations.resources,
    accesses: operations.accesses,
    bindings: operations.bindings,
    diagnostics: units.diagnostics,
    limitations: [...limitationsFor(all, relationshipLimit, budget.limited),
      ...(operations.truncated ? ["Address-to-parameter bindings reached the inspection limit"] : [])],
  };
  boundOutput(facts);
  return facts;
}

export async function parseSource(text: string, requestDeadline?: number): Promise<SourceFacts> {
  const languages = await loadLanguages();
  // Fixed grammar setup is trusted; source work retains its own bounded budget
  const started = performance.now();
  const deadline = Math.min(started + 1400, requestDeadline ?? Infinity);
  if (started >= deadline) throw new SourceError("PARSE_TIMEOUT", "Parser deadline exceeded");
  const parser = new Parser();
  try {
    // All grammar passes share the same attempt, byte, and time budgets
    const budget = new ParseBudget(parser, languages, text, deadline);
    const facts = assembleFacts(detectUnits(text, budget), budget);
    if (performance.now() >= deadline) throw new SourceError("PARSE_TIMEOUT", "Parser deadline exceeded");
    return facts;
  } finally {
    parser.delete();
  }
}
