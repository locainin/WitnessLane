// Extracts Rust functions and calls from the syntax tree
// Tracks module scopes, bindings and foreign declarations
// Returns source facts for graph construction and region detection

import type { Node as SyntaxNode } from "web-tree-sitter";
import { isCCompatibleAbi, type DirectCall } from "../../core/source/relationships";
import type { Diagnostic, FunctionFact, SourceRange } from "../../core/source/protocol";
import { truncateText } from "../../core/text";
import { MAX_CALLS, MAX_FUNCTIONS, MAX_SIGNATURE, argumentFacts, callName, callResolution, callShape, range, syntaxDiagnostics, walk, type ParsedLanguage } from "./common";
import { isForeignSignature, itemAttributes, literal, recoveredSafe } from "./rust-attributes";
import { extractResourceSites } from "./resource-sites";

function isConditional(node: SyntaxNode): boolean {
  for (let item: SyntaxNode | null = node; item; item = item.parent) {
    if (itemAttributes(item).some((attr) => attr.name === "cfg" || attr.name === "cfg_attr")) return true;
  }
  return false;
}

function scope(node: SyntaxNode): string {
  const parents: string[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "mod_item" || parent.type === "function_item") {
      // Only nested functions inherit unqualified names from an enclosing function
      parents.push(`${parent.type === "mod_item" ? "m" : "f"}${parent.startIndex}`);
    }
  }
  return parents.reverse().join(":");
}

function factScope(node: SyntaxNode): string {
  for (let parent = node.parent; parent; parent = parent.parent) {
    // Associated methods are not visible as bare module-level functions
    if (parent.type === "impl_item" || parent.type === "trait_item") return `${scope(node)}:associated:${node.startIndex}`;
    if (parent.type === "function_item" || parent.type === "mod_item") break;
  }
  return scope(node);
}

function externAbi(node: SyntaxNode): string {
  const modifier = node.namedChildren.find((child) => child.type === "extern_modifier") ??
    node.namedChildren.find((child) => child.type === "function_modifiers")?.namedChildren.find((child) => child.type === "extern_modifier");
  if (!modifier) return "Rust";
  const name = modifier.namedChildren.find((child) => child.type === "string_literal");
  return name ? literal(name) ?? "unknown" : "C";
}

function rustParameter(parameter: SyntaxNode, index: number): { name: string | null; callback: boolean } {
  const pattern = parameter.childForFieldName("pattern");
  const name = pattern?.type === "identifier" ? pattern.text : null;
  const type = parameter.childForFieldName("type");
  const callback = !!type && [...walk(type)].some((item) => item.type === "function_type" && isCCompatibleAbi(externAbi(item)));
  return { name: callback && name === null ? `argument ${index + 1}` : name, callback };
}

function rustParameters(node: SyntaxNode): { names: (string | null)[]; callbacks: string[] } {
  const parameters = node.childForFieldName("parameters")?.namedChildren.filter((item) => item.type === "parameter") ?? [];
  const names: (string | null)[] = [];
  const callbacks: string[] = [];
  for (const parameter of parameters) {
    const item = rustParameter(parameter, names.length);
    names.push(item.name);
    if (item.callback && item.name) callbacks.push(item.name);
  }
  return { names, callbacks };
}

function addPattern(bindings: Set<string>, pattern: SyntaxNode | null): void {
  if (!pattern) return;
  for (const node of walk(pattern)) if (node.type === "identifier") bindings.add(node.text);
}

function scopeBindings(node: SyntaxNode): { bindings: Set<string>; nested: Set<string> } {
  const bindings = new Set<string>();
  const nested = new Set<string>();
  for (const item of walk(node)) {
    if (["parameter", "let_declaration", "for_expression", "let_condition", "match_arm"].includes(item.type)) {
      addPattern(bindings, item.childForFieldName("pattern"));
    } else if (item.type === "closure_parameters" || item.type === "use_declaration") {
      addPattern(bindings, item);
    } else addItemBinding(item, node, bindings, nested);
  }
  return { bindings, nested };
}

function addItemBinding(item: SyntaxNode, owner: SyntaxNode, bindings: Set<string>, nested: Set<string>): void {
  if (item.equals(owner) || !["function_item", "const_item", "static_item"].includes(item.type)) return;
  const name = item.childForFieldName("name");
  if (name?.type === "identifier") (item.type === "function_item" ? nested : bindings).add(name.text);
}

function callOwner(item: SyntaxNode, node: SyntaxNode): { kind: "function" | "other" } |
  { kind: "closure" | "deferred"; node: SyntaxNode } {
  let closure: SyntaxNode | null = null;
  for (let owner = item.parent; owner; owner = owner.parent) {
    // Async bodies stay omitted even when they contain a nested closure
    if (owner.type === "async_block") return { kind: "deferred", node: owner };
    if (!closure && owner.type === "closure_expression") closure = owner;
    if (owner.type === "function_item") {
      if (!owner.equals(node)) return { kind: "other" };
      return closure ? { kind: "closure", node: closure } : { kind: "function" };
    }
  }
  return { kind: "other" };
}

function recordDeferred(node: SyntaxNode, diagnostics: Diagnostic[], seen: Set<number>): void {
  if (seen.has(node.id)) return;
  seen.add(node.id);
  addResolutionDiagnostic(diagnostics, range(node),
    "Calls inside this async block are omitted because its caller is not modeled");
}

function addResolutionDiagnostic(diagnostics: Diagnostic[], sourceRange: SourceRange, message: string): void {
  if (diagnostics.length < 50) diagnostics.push({ language: "rust", range: sourceRange, message });
  else if (diagnostics.length === 50) diagnostics.push({ language: "rust", range: null, message: "Further Rust resolution diagnostics were omitted" });
}

function directArgument(arg: SyntaxNode, bindings: Set<string>, nested: Set<string>): string | null {
  return arg.type === "identifier" && !bindings.has(arg.text) && !nested.has(arg.text) ? arg.text : null;
}

function directCall(item: SyntaxNode, node: SyntaxNode, callerId: string, bindings: Set<string>, nested: Set<string>,
  source: string): DirectCall {
  const macro = item.type === "macro_invocation";
  const callee = item.childForFieldName(macro ? "macro" : "function");
  const args = item.childForFieldName("arguments");
  const name = callName(callee, source);
  return {
    language: "rust", callee: name, callerId, range: range(item), scope: scope(node), conditional: isConditional(item),
    resolution: callResolution(callee, name, macro, bindings, nested),
    ...callShape(callee, macro, "rust"), argumentFacts: argumentFacts(args),
    arguments: args?.namedChildren.map((arg) => directArgument(arg, bindings, nested)) ?? [],
  };
}

function functionCalls(node: SyntaxNode, callerId: string, closures: Map<number, string>, limit: number, source: string, diagnostics: Diagnostic[]): {
  calls: DirectCall[]; truncated: boolean; deferred: boolean;
} {
  const body = node.childForFieldName("body");
  if (!body) return { calls: [], truncated: false, deferred: false };
  const { bindings, nested } = scopeBindings(node);
  const calls: DirectCall[] = [];
  const seen = new Set<number>();
  let deferred = false;
  for (const item of walk(body)) {
    if (!["call_expression", "macro_invocation"].includes(item.type)) continue;
    const owner = callOwner(item, node);
    if (owner.kind === "deferred") { deferred = true; recordDeferred(owner.node, diagnostics, seen); continue; }
    if (owner.kind === "other") continue;
    const ownerId = owner.kind === "closure" ? closures.get(owner.node.id) : callerId;
    if (!ownerId) continue;
    const call = directCall(item, node, ownerId, bindings, nested, source);
    if (calls.length >= limit) return { calls, truncated: true, deferred };
    calls.push(call);
  }
  return { calls, truncated: false, deferred };
}

function closureFact(item: SyntaxNode, parentId: string, source: string): FunctionFact {
  const body = item.childForFieldName("body");
  return {
    // This identity records lexical ownership, not a thread or invocation
    id: `rust:closure:${item.startIndex}:${item.endIndex}`, language: "rust", name: `closure at line ${item.startPosition.row + 1}`,
    symbol: null, kind: "closure", parentId, abi: null,
    signature: truncateText(source.slice(item.startIndex, body?.startIndex ?? item.endIndex).trim(), MAX_SIGNATURE),
    callbackParameters: [], range: range(item), conditional: isConditional(item),
  };
}

function closureFacts(node: SyntaxNode, parentId: string, limit: number, source: string): {
  facts: FunctionFact[]; ids: Map<number, string>; truncated: boolean;
} {
  const facts: FunctionFact[] = [];
  const ids = new Map<number, string>();
  const body = node.childForFieldName("body");
  if (!body) return { facts, ids, truncated: false };
  for (const item of walk(body)) {
    if (item.type !== "closure_expression") continue;
    const owner = callOwner(item, node);
    if (owner.kind === "other" || owner.kind === "deferred") continue;
    const enclosing = owner.kind === "closure" ? ids.get(owner.node.id) : parentId;
    if (!enclosing) continue;
    if (facts.length >= limit) return { facts, ids, truncated: true };
    const fact = closureFact(item, enclosing, source);
    facts.push(fact);
    ids.set(item.id, fact.id);
  }
  return { facts, ids, truncated: false };
}

function exportedSymbol(attrs: ReturnType<typeof itemAttributes>, name: string): string | null {
  const exports = attrs.filter((item) => item.name === "export_name");
  const noMangle = attrs.some((item) => item.name === "no_mangle");
  if (exports.length === 1 && !noMangle) return exports[0]!.value;
  return exports.length === 0 && noMangle ? name : null;
}

function importedSymbol(attrs: ReturnType<typeof itemAttributes>, name: string, abi: string): string | null {
  if (!isCCompatibleAbi(abi)) return null;
  const links = attrs.filter((item) => item.name === "link_name");
  return links.length === 0 ? name : links.length === 1 ? links[0]!.value : null;
}

function symbolInfo(node: SyntaxNode, name: string, foreign: boolean, abi: string): { symbol: string | null; unresolved: boolean } {
  const attrs = itemAttributes(node);
  const unresolved = attrs.some((item) => (item.name === "link_name" || item.name === "export_name") && item.value === null);
  return { symbol: foreign ? importedSymbol(attrs, name, abi) : exportedSymbol(attrs, name), unresolved };
}

function rustRange(node: SyntaxNode, safe: SyntaxNode | null) {
  return { ...range(node, safe?.startIndex ?? node.startIndex), startLine: safe ? safe.startPosition.row + 1 : node.startPosition.row + 1 };
}

function rustFact(node: SyntaxNode, source: string, name: SyntaxNode, foreign: boolean): {
  fact: FunctionFact; names: (string | null)[]; safeId: number | null; longSignature: boolean; unresolvedName: boolean;
} {
  const safe = recoveredSafe(node);
  const abi = foreign ? externAbi(node.parent!.parent!) : externAbi(node);
  const { symbol, unresolved } = symbolInfo(node, name.text, foreign, abi);
  const body = node.childForFieldName("body");
  const sourceRange = rustRange(node, safe);
  const params = rustParameters(node);
  const signature = source.slice(sourceRange.start, body?.startIndex ?? node.endIndex).trim();
  const fact: FunctionFact = {
    id: `rust:${node.startIndex}:${name.startIndex}`, language: "rust", name: name.text, symbol,
    kind: foreign ? "declaration" : "definition",
    abi, signature: truncateText(signature, MAX_SIGNATURE), callbackParameters: params.callbacks,
    range: sourceRange,
    conditional: isConditional(node),
  };
  return { fact, names: params.names, safeId: safe?.id ?? null, longSignature: signature.length > MAX_SIGNATURE, unresolvedName: unresolved };
}

function* rustFacts(root: SyntaxNode, source: string): Generator<ReturnType<typeof rustFact> & { node: SyntaxNode }> {
  for (const node of walk(root)) {
    const foreign = isForeignSignature(node);
    if (node.type !== "function_item" && !foreign) continue;
    const name = node.childForFieldName("name");
    if (name) yield { node, ...rustFact(node, source, name, foreign) };
  }
}

function rustLimitations(recovered: boolean, truncated: boolean, callsTruncated: boolean,
  signaturesTruncated: boolean, unresolvedName: boolean, deferredCalls: boolean): string[] {
  return [
    ...(recovered ? ["Rust safe foreign declarations use syntax recovery in the pinned grammar; types and safety are not checked"] : []),
    ...(truncated ? ["Rust function facts were truncated at the inspection limit"] : []),
    ...(callsTruncated ? ["Rust call records were truncated at the inspection limit"] : []),
    ...(signaturesTruncated ? ["Long Rust signatures were truncated"] : []),
    ...(unresolvedName ? ["Some Rust link or export names contain unresolved expressions or literal escapes"] : []),
    ...(deferredCalls ? ["Calls inside Rust async blocks are omitted because their callers are not modeled"] : []),
  ];
}

export function parseRust(root: SyntaxNode, source: string): ParsedLanguage {
  const functions: FunctionFact[] = [];
  const calls: DirectCall[] = [];
  const parameters: Record<string, (string | null)[]> = {};
  const scopes: Record<string, string> = {};
  const ignoredErrors = new Set<number>();
  const resolutionDiagnostics: Diagnostic[] = [];
  let recovered = false;
  let truncated = false;
  let callsTruncated = false;
  let signaturesTruncated = false;
  let unresolvedName = false;
  let deferredCalls = false;
  for (const result of rustFacts(root, source)) {
    if (functions.length >= MAX_FUNCTIONS) { truncated = true; break; }
    if (result.safeId !== null) { ignoredErrors.add(result.safeId); recovered = true; }
    signaturesTruncated ||= result.longSignature;
    unresolvedName ||= result.unresolvedName;
    if (result.unresolvedName) addResolutionDiagnostic(resolutionDiagnostics, result.fact.range,
      "Link or export name is not a resolved string literal");
    functions.push(result.fact);
    parameters[result.fact.id] = result.names;
    scopes[result.fact.id] = factScope(result.node);
    if (result.fact.kind === "definition") {
      const closures = closureFacts(result.node, result.fact.id, MAX_FUNCTIONS - functions.length, source);
      functions.push(...closures.facts);
      for (const closure of closures.facts) scopes[closure.id] = factScope(result.node);
      truncated ||= closures.truncated;
      const found = functionCalls(result.node, result.fact.id, closures.ids, MAX_CALLS - calls.length, source, resolutionDiagnostics);
      calls.push(...found.calls);
      callsTruncated ||= found.truncated;
      deferredCalls ||= found.deferred;
    }
  }
  const sites = extractResourceSites(root, "rust", functions);
  return {
    functions, calls, parameters, scopes, resources: sites.resources, accesses: sites.accesses,
    addressBindings: sites.addressBindings, sitesTruncated: sites.truncated,
    diagnostics: syntaxDiagnostics(root, "rust", ignoredErrors), resolutionDiagnostics, truncated, callsTruncated,
    limitations: rustLimitations(recovered, truncated, callsTruncated, signaturesTruncated, unresolvedName, deferredCalls),
  };
}
