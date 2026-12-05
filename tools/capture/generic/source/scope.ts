// Shares scope and site helpers for generic probes
// Finds enclosing callables and records source observations
// Handles syntax boundaries used by the probe planners

import type { Node as SyntaxNode } from "web-tree-sitter";
import { cDeclaratorPath, walk } from "../../../../src/server/parsers/common";
import { siteId, span, type Planning } from "../model";

export function enclosingCallable(node: SyntaxNode, state: Planning): string | null {
  let current: SyntaxNode | null = node.parent;
  while (current) {
    const match = state.callables.find((item) => item.span.start === current!.startIndex && item.span.end === current!.endIndex);
    if (match) return match.id;
    current = current.parent;
  }
  return null;
}

export function observation(node: SyntaxNode, state: Planning, kind: string, label: string, resourceId: string | null,
  checkKind?: Planning["sites"][number]["checkKind"]): string {
  const id = siteId(state.language, kind, node.startIndex);
  state.sites.push({ id, language: state.language, label, callableId: enclosingCallable(node, state), resourceId, span: span(node), checkKind });
  return id;
}

export function enclosingParentheses(node: SyntaxNode): SyntaxNode {
  let expression = node;
  while (expression.parent?.type === "parenthesized_expression") expression = expression.parent;
  return expression;
}

const transparentAtomicCalls = new Set(["atomic_load", "atomic_load_explicit", "atomic_store"]);

function transparentArgumentList(node: SyntaxNode, state: Planning): boolean {
  const call = node.parent;
  if (!call || call.type !== "call_expression") return false;
  const name = call.childForFieldName("function")?.text;
  return name !== undefined && state.standardAtomics && transparentAtomicCalls.has(name) && !state.macros.has(name);
}

// An unknown C call may be a macro that stringifies or discards its arguments
export function opaqueCArgument(node: SyntaxNode, state: Planning): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "function_definition") break;
    if (current.type === "argument_list" && !transparentArgumentList(current, state)) {
      if (!state.diagnostics.includes("Some C call arguments are not observed because they may be macros")) {
        state.diagnostics.push("Some C call arguments are not observed because they may be macros");
      }
      return true;
    }
  }
  return false;
}

function cBindingNames(node: SyntaxNode): string[] {
  if (node.type !== "declaration" && node.type !== "parameter_declaration") return [];
  return node.childrenForFieldName("declarator").flatMap((item) => {
    const name = cDeclaratorPath(item).find((part) => part.type === "identifier");
    return name ? [name.text] : [];
  });
}

export function rustBindingNames(node: SyntaxNode): string[] {
  if (["let_declaration", "parameter", "for_expression", "match_arm", "let_condition"].includes(node.type)) {
    const pattern = node.childForFieldName("pattern");
    return pattern ? [...walk(pattern)].filter((item) => item.type === "identifier").map((item) => item.text) : [];
  }
  if (node.type === "closure_parameters") return node.namedChildren.filter((item) => item.type === "identifier").map((item) => item.text);
  return [];
}

export function isShadowed(node: SyntaxNode, state: Planning, name: string): boolean {
  let current: SyntaxNode | null = node;
  while (current && current.type !== "function_definition" && current.type !== "function_item") current = current.parent;
  if (!current) return true;
  let names = state.bindings.get(current.startIndex);
  if (!names) {
    names = new Set<string>();
    for (const child of walk(current)) {
      const bindings = state.language === "c" ? cBindingNames(child) : rustBindingNames(child);
      for (const binding of bindings) names.add(binding);
    }
    state.bindings.set(current.startIndex, names);
  }
  return names.has(name);
}
