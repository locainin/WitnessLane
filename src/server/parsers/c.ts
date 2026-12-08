// Extracts C functions and calls from the syntax tree
// Tracks declaration scopes and callback parameters
// Returns source facts for graph construction and region detection

import type { Node as SyntaxNode } from "web-tree-sitter";
import type { DirectCall } from "../../core/source/relationships";
import type { FunctionFact } from "../../core/source/protocol";
import { truncateText } from "../../core/text";
import { MAX_CALLS, MAX_FUNCTIONS, MAX_SIGNATURE, argumentFacts, callName, callResolution, callShape, cDeclaratorPath as declaratorPath, range, syntaxDiagnostics, walk, type ParsedLanguage } from "./common";
import { extractResourceSites } from "./resource-sites";

function functionDeclarator(declarator: SyntaxNode): { functionNode: SyntaxNode; name: SyntaxNode } | null {
  const path = declaratorPath(declarator);
  const name = path.at(-1);
  const direct = [...path].reverse().find((node) => node.type === "pointer_declarator" || node.type === "function_declarator");
  if (name?.type !== "identifier" || direct?.type !== "function_declarator" ||
      path.filter((node) => node.type === "function_declarator").length !== 1) return null;
  return { functionNode: direct, name };
}

function cParameter(parameter: SyntaxNode, index: number): { name: string | null; callback: boolean } {
  const path = declaratorPath(parameter.childForFieldName("declarator"));
  const leaf = path.at(-1);
  const name = leaf?.type === "identifier" ? leaf.text : null;
  const types = [...path].reverse().filter((node) => node.type === "pointer_declarator" || node.type === "function_declarator");
  const callback = isFunctionParameter(types);
  return { name: callback && name === null ? `argument ${index + 1}` : name, callback };
}

// C adjusts a function-typed parameter to a pointer to that function
function isFunctionParameter(types: SyntaxNode[]): boolean {
  return types[0]?.type === "function_declarator" ||
    (types[0]?.type === "pointer_declarator" && types[1]?.type === "function_declarator");
}

function cParameters(functionNode: SyntaxNode): { names: (string | null)[]; callbacks: string[] } {
  const parameters = functionNode.childForFieldName("parameters")?.namedChildren.filter((node) => node.type === "parameter_declaration") ?? [];
  if (parameters.length === 1 && parameters[0]?.text.trim() === "void") return { names: [], callbacks: [] };
  const names: (string | null)[] = [];
  const callbacks: string[] = [];
  for (const parameter of parameters) {
    const item = cParameter(parameter, names.length);
    names.push(item.name);
    if (item.callback && item.name) callbacks.push(item.name);
  }
  return { names, callbacks };
}

function cFact(node: SyntaxNode, declarator: SyntaxNode, first: SyntaxNode, multiple: boolean, source: string): {
  fact: FunctionFact; names: (string | null)[]; longSignature: boolean;
} | null {
  const item = functionDeclarator(declarator);
  if (!item) return null;
  // A nested C function is not an externally linked definition
  const internal = !!enclosingFunction(node) ||
    node.namedChildren.some((child) => child.type === "storage_class_specifier" && child.text === "static");
  const body = node.childForFieldName("body");
  const params = cParameters(item.functionNode);
  const signature = multiple
    ? source.slice(node.startIndex, first.startIndex) + source.slice(declarator.startIndex, declarator.endIndex) + ";"
    : source.slice(node.startIndex, body?.startIndex ?? node.endIndex).trim();
  return {
    fact: {
      id: `c:${node.startIndex}:${item.name.startIndex}`, language: "c", name: item.name.text,
      symbol: internal ? null : item.name.text, kind: node.type === "function_definition" ? "definition" : "declaration", abi: "C",
      signature: truncateText(signature, MAX_SIGNATURE), callbackParameters: params.callbacks,
      range: range(node), conditional: conditional(node),
    },
    names: params.names, longSignature: signature.length > MAX_SIGNATURE,
  };
}

function enclosingFunction(node: SyntaxNode): SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "function_definition") return parent;
  }
  return null;
}

function scope(node: SyntaxNode): string {
  const parents: string[] = [];
  for (let parent = enclosingFunction(node); parent; parent = enclosingFunction(parent)) parents.push(`f${parent.startIndex}`);
  return parents.reverse().join(":");
}

function conditional(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (/^preproc_(if|ifdef|elif|else)/.test(parent.type)) return true;
  }
  return false;
}

function scopeBindings(node: SyntaxNode): { bindings: Set<string>; nested: Set<string> } {
  const bindings = new Set<string>();
  const nested = new Set<string>();
  for (const item of walk(node)) {
    if (item !== node && item.type === "function_definition") {
      const declarator = item.childForFieldName("declarator");
      const name = declarator && functionDeclarator(declarator)?.name;
      if (name) nested.add(name.text);
    }
    addBindings(item, bindings);
  }
  return { bindings, nested };
}

function addBindings(item: SyntaxNode, bindings: Set<string>): void {
  if (item.type !== "parameter_declaration" && item.type !== "declaration") return;
  for (const declarator of item.childrenForFieldName("declarator")) {
    const name = declaratorPath(declarator).at(-1);
    if (name?.type === "identifier") bindings.add(name.text);
  }
}

function directArgument(node: SyntaxNode, bindings: Set<string>, nested: Set<string>): string | null {
  if (node.type === "pointer_expression" && node.text.startsWith("&")) {
    node = node.childForFieldName("argument") ?? node;
  }
  return node.type === "identifier" && !bindings.has(node.text) && !nested.has(node.text) ? node.text : null;
}

function directCall(node: SyntaxNode, owner: SyntaxNode, callerId: string, bindings: Set<string>, nested: Set<string>,
  macros: Set<string>, source: string): DirectCall | null {
  if (node.type !== "call_expression" || !enclosingFunction(node)?.equals(owner)) return null;
  const callee = node.childForFieldName("function");
  const args = node.childForFieldName("arguments");
  const name = callName(callee, source);
  return {
    language: "c", callee: name, callerId, range: range(node), scope: scope(owner), conditional: conditional(node),
    resolution: callResolution(callee, name, macros.has(name), bindings, nested),
    ...callShape(callee, macros.has(name), "c"), argumentFacts: argumentFacts(args),
    arguments: args?.namedChildren.map((arg) => directArgument(arg, bindings, nested)) ?? [],
  };
}

function functionCalls(node: SyntaxNode, callerId: string, limit: number, macros: Set<string>, source: string): { calls: DirectCall[]; truncated: boolean } {
  const { bindings, nested } = scopeBindings(node);
  for (const macro of macros) bindings.add(macro);
  const calls: DirectCall[] = [];
  const body = node.childForFieldName("body");
  if (!body) return { calls, truncated: false };
  for (const item of walk(body)) {
    const call = directCall(item, node, callerId, bindings, nested, macros, source);
    if (!call) continue;
    if (calls.length >= limit) return { calls, truncated: true };
    calls.push(call);
  }
  return { calls, truncated: false };
}

function macroNames(root: SyntaxNode): Set<string> {
  const macros = new Set<string>();
  for (const node of walk(root)) {
    if (node.type === "preproc_def" || node.type === "preproc_function_def") {
      const name = node.childForFieldName("name");
      if (name) macros.add(name.text);
    }
  }
  return macros;
}

function fileScopeDeclaration(node: SyntaxNode): boolean {
  if (node.type === "function_definition") return true;
  // Local declarations can name objects or shadow foreign symbols
  return node.type === "declaration" && (node.parent?.type === "translation_unit" ||
    !!node.parent?.type.startsWith("preproc_"));
}

function* cFacts(root: SyntaxNode, source: string): Generator<{
  node: SyntaxNode; fact: FunctionFact; names: (string | null)[]; longSignature: boolean;
}> {
  for (const node of walk(root)) {
    if (!fileScopeDeclaration(node)) continue;
    const declarators = node.childrenForFieldName("declarator");
    for (const declarator of declarators) {
      const item = cFact(node, declarator, declarators[0]!, node.type === "declaration" && declarators.length > 1, source);
      if (item) yield { node, ...item };
    }
  }
}

function cLimitations(truncated: boolean, callsTruncated: boolean, signaturesTruncated: boolean): string[] {
  return [
    ...(truncated ? ["C function facts were truncated at the inspection limit"] : []),
    ...(callsTruncated ? ["C call records were truncated at the inspection limit"] : []),
    ...(signaturesTruncated ? ["Long C signatures were truncated"] : []),
  ];
}

export function parseC(root: SyntaxNode, source: string): ParsedLanguage {
  const functions: FunctionFact[] = [];
  const calls: DirectCall[] = [];
  const parameters: Record<string, (string | null)[]> = {};
  const scopes: Record<string, string> = {};
  const macros = macroNames(root);
  let truncated = false;
  let callsTruncated = false;
  let signaturesTruncated = false;
  for (const item of cFacts(root, source)) {
    if (functions.length >= MAX_FUNCTIONS) { truncated = true; break; }
    signaturesTruncated ||= item.longSignature;
    functions.push(item.fact);
    parameters[item.fact.id] = item.names;
    scopes[item.fact.id] = scope(item.node);
    if (item.fact.kind === "definition") {
      const found = functionCalls(item.node, item.fact.id, MAX_CALLS - calls.length, macros, source);
      calls.push(...found.calls);
      callsTruncated ||= found.truncated;
    }
  }
  const sites = extractResourceSites(root, "c", functions);
  return { functions, calls, parameters, scopes, resources: sites.resources, accesses: sites.accesses,
    addressBindings: sites.addressBindings, sitesTruncated: sites.truncated,
    diagnostics: syntaxDiagnostics(root, "c"), resolutionDiagnostics: [], truncated, callsTruncated,
    limitations: cLimitations(truncated, callsTruncated, signaturesTruncated),
  };
}
