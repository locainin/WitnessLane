// Shares tree walking and result limits between language parsers
// Defines the facts returned by C and Rust inspection
// Provides bounded helpers for declarators and source ranges

import type { Node as SyntaxNode } from "web-tree-sitter";
import type { AccessFact, Diagnostic, FunctionFact, Language, ResourceFact, SourceRange, SourceRelationship } from "../../core/source/protocol";
import type { AddressSite } from "../../core/source/operations";
import type { DirectCall } from "../../core/source/relationships";
import { truncateText } from "../../core/text";

export type ParsedLanguage = {
  functions: FunctionFact[];
  calls: DirectCall[];
  resources: ResourceFact[];
  accesses: AccessFact[];
  addressBindings: AddressSite[];
  sitesTruncated: boolean;
  parameters: Record<string, (string | null)[]>;
  scopes: Record<string, string>;
  diagnostics: Diagnostic[];
  resolutionDiagnostics: Diagnostic[];
  limitations: string[];
  truncated: boolean;
  callsTruncated: boolean;
};

export const MAX_FUNCTIONS = 512;
export const MAX_SIGNATURE = 512;
export const MAX_CALLS = 2048;
export const MAX_RESOURCES = 512;
export const MAX_ACCESSES = 2048;
export const MAX_ADDRESSES = 2048;

export function cDeclaratorPath(node: SyntaxNode | null): SyntaxNode[] {
  const path: SyntaxNode[] = [];
  while (node) {
    path.push(node);
    if (node.type === "identifier") break;
    node = node.childForFieldName("declarator") ??
      (node.type === "parenthesized_declarator" ? node.namedChildren[0] ?? null : null);
  }
  return path;
}

export function* walk(root: SyntaxNode): Generator<SyntaxNode> {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    for (let index = node.namedChildCount - 1; index >= 0; index--) {
      const child = node.namedChild(index);
      if (child) stack.push(child);
    }
  }
}

export function range(node: SyntaxNode, start = node.startIndex): SourceRange {
  return { start, end: node.endIndex, startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1 };
}

export function callName(node: SyntaxNode | null, source: string): string {
  if (!node) return "<unknown>";
  // Preserve full identifiers for matching and bound only unresolved expressions
  if (node.type === "identifier") return node.text;
  return truncateText(source.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + 513)), 512);
}

export function callResolution(callee: SyntaxNode | null, name: string, macro: boolean,
  bindings: Set<string>, nested: Set<string>): DirectCall["resolution"] {
  if (macro) return "macro";
  if (callee?.type !== "identifier" || bindings.has(name)) return "indirect";
  return nested.has(name) ? "unresolved-direct" : "direct";
}

export function callShape(callee: SyntaxNode | null, macro: boolean, language: Language): Pick<DirectCall, "callForm" | "receiver" | "method" | "path"> {
  if (macro) return { callForm: "macro", receiver: null, method: null, path: null };
  if (callee?.type === "identifier") return { callForm: "identifier", receiver: null, method: null, path: null };
  if (callee?.type === "scoped_identifier") {
    return { callForm: "qualified", receiver: null, method: null, path: truncateText(callee.text, 512) };
  }
  // C field calls can name function pointers rather than methods
  if (language === "rust" && callee?.type === "field_expression") return methodShape(callee);
  return { callForm: "pointer-expression", receiver: null, method: null, path: null };
}

function boundedNode(node: SyntaxNode | null): string | null {
  return node ? truncateText(node.text, 512) : null;
}

function methodShape(node: SyntaxNode): Pick<DirectCall, "callForm" | "receiver" | "method" | "path"> {
  return { callForm: "method", receiver: boundedNode(node.childForFieldName("value")),
    method: boundedNode(node.childForFieldName("field")), path: null };
}

function argumentKind(address: boolean, symbol: string | null): "address" | "value" | "other" {
  if (!symbol) return "other";
  return address ? "address" : "value";
}

function argumentFact(item: SyntaxNode): NonNullable<SourceRelationship["arguments"]>[number] {
  // A value and the address of that value are different arguments
  const address = (item.type === "pointer_expression" || item.type === "reference_expression") && item.text.startsWith("&");
  const value = address ? item.childForFieldName("argument") ?? item.childForFieldName("value") : item;
  const symbol = value?.type === "identifier" ? truncateText(value.text, 512) : null;
  return { kind: argumentKind(address, symbol), symbol, range: range(item) };
}

export function argumentFacts(args: SyntaxNode | null): NonNullable<SourceRelationship["arguments"]> {
  return (args?.namedChildren ?? []).map(argumentFact);
}

export function syntaxDiagnostics(root: SyntaxNode, language: Language, ignored: Set<number> = new Set()): Diagnostic[] {
  if (!root.hasError) return [];
  const diagnostics: Diagnostic[] = [];
  const stack: SyntaxNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (!node.hasError) continue;
    if ((node.isError || node.isMissing) && !ignored.has(node.id)) {
      diagnostics.push({ language, message: node.isMissing ? `Syntax is missing ${node.type}` : "Syntax could not be parsed", range: range(node) });
      if (diagnostics.length === 50) {
        diagnostics.push({ language, message: "Further syntax diagnostics were omitted", range: null });
        break;
      }
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child && child.hasError) stack.push(child);
    }
  }
  return diagnostics;
}
