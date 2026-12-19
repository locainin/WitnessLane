// Source equality checks and C assertion location planning

import type { Node as SyntaxNode } from "web-tree-sitter";
import { walk } from "../../../../src/server/parsers/common";
import { type Planning, siteId, span } from "../model";
import { type Span, hasCLineRemap, type EditedSource } from "../source/edits";
import { enclosingCallable, isShadowed, observation, opaqueCArgument } from "../source/scope";
import { cHeaderOffset } from "../source/declarations";
import { unsupportedCheckMessage, type UnsupportedCheck } from "../../../../src/core/evidence/check-sites";
import { lineAt, lineOffsets } from "../../../../src/core/trace/location";
import { overlapsCFunction } from "./c";

function mark(node: SyntaxNode, state: Planning, label: string): string {
  return observation(node, state, "check", label, null, "predicate");
}

function cCheck(node: SyntaxNode, state: Planning): void {
  if (node.type !== "conditional_expression") return;
  if (node.childForFieldName("consequence")?.text !== "EXIT_SUCCESS" || node.childForFieldName("alternative")?.text !== "EXIT_FAILURE") return;
  if (opaqueCArgument(node, state)) return;
  const condition = node.childForFieldName("condition");
  if (!condition) return;
  const id = mark(condition, state, "success check");
  state.edits.push({ start: condition.startIndex, end: condition.startIndex, text: "witness_generic_check(!!(", order: -1 });
  state.edits.push({ start: condition.endIndex, end: condition.endIndex, text: `), "${id}")`, order: 1 });
}

function checkName(node: SyntaxNode): string | null {
  const text = node.text;
  if (node.type === "string_literal" && text.startsWith('"') && text.endsWith('"') && text.length <= 2_048) {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === "string" && value.length > 0 && value.length <= 500) return value;
    } catch {
      // Other language-specific escapes stay unobserved rather than being decoded incorrectly
    }
  }
  return null;
}

function inRustMacro(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "token_tree") return true;
    if (parent.type === "function_item") return false;
  }
  return false;
}

function unsupported(node: SyntaxNode, state: Planning, api: string, reason: UnsupportedCheck): void {
  const message = unsupportedCheckMessage[reason];
  if (!state.diagnostics.includes(message)) state.diagnostics.push(message);
  state.sites.push({ id: siteId(state.language, "unsupported-check", node.startIndex), label: api,
    language: state.language, callableId: enclosingCallable(node, state), resourceId: null,
    span: span(node), checkUnsupported: reason });
}

function declarations(nodes: readonly SyntaxNode[], api: string): SyntaxNode[] {
  return nodes.filter((node) => node.type === "function_declarator" &&
    node.childForFieldName("declarator")?.type === "identifier" && node.childForFieldName("declarator")?.text === api);
}

function parameters(node: SyntaxNode): SyntaxNode[] {
  return node.childForFieldName("parameters")?.namedChildren.filter((part) => part.type !== "comment") ?? [];
}

function intParameter(node: SyntaxNode | undefined): boolean {
  const declarator = node?.childForFieldName("declarator");
  return node?.type === "parameter_declaration" && node.childForFieldName("type")?.text === "int" &&
    (!declarator || declarator.type === "identifier");
}

interface EqualityBinding { after: number; result: "int" | "void" }

function equalityBinding(direct: readonly SyntaxNode[], before: number): EqualityBinding | null {
  let binding: EqualityBinding | null = null;
  for (const declarator of direct) {
    const owner = declarator.parent;
    const result = owner?.childForFieldName("type")?.text;
    const [name, observed, expected, ...rest] = parameters(declarator);
    const pointer = name?.childForFieldName("declarator");
    const identifier = pointer?.childForFieldName("declarator");
    // Only ordinary file-scope declarations are safe anchors for a forwarding wrapper
    if (!owner || !["declaration", "function_definition"].includes(owner.type) || owner.parent?.type !== "translation_unit" ||
        (result !== "int" && result !== "void") || rest.length || !intParameter(observed) || !intParameter(expected) ||
        name?.type !== "parameter_declaration" || name.childForFieldName("type")?.text !== "char" ||
        !name.children.some((part) => part.type === "type_qualifier" && part.text === "const") ||
        !pointer || !["pointer_declarator", "abstract_pointer_declarator"].includes(pointer.type) ||
        (identifier && identifier.type !== "identifier") || (binding && binding.result !== result)) return null;
    if (owner.endIndex <= before) binding = { after: owner.endIndex, result };
  }
  return binding;
}

function cEquality(node: SyntaxNode, callee: SyntaxNode, state: Planning, name: string, binding: EqualityBinding, header: number): void {
  const id = siteId("c", "check", node.startIndex);
  state.sites.push({ id, label: name, language: "c", span: span(node), callableId: enclosingCallable(node, state),
    resourceId: null, checkKind: "equality", checkEncoding: "int32" });
  const wrapper = `__witnesslane_check_eq_${node.startIndex}`;
  const returnValue = binding.result === "int" ? "return " : "";
  // Leaving the arguments in the original call expression preserves C's evaluation rules
  const insertion = Math.max(binding.after, header);
  state.edits.push({ start: insertion, end: insertion,
    text: `
static inline ${binding.result} ${wrapper}(const char *name, int observed, int expected) {
` +
      `  witness_generic_check_int32(observed, expected, "${id}");
` +
      `  ${returnValue}${callee.text}(name, observed, expected);
}
` });
  state.edits.push({ start: callee.startIndex, end: callee.endIndex, text: wrapper });
}

function namedCheck(node: SyntaxNode, state: Planning, api: string, direct: readonly SyntaxNode[], predicate: boolean, header: number | null): void {
  if (node.type !== "call_expression") return;
  const callee = node.childForFieldName("function");
  if (callee?.text !== api) return;
  if (state.language === "c" && state.macros.has(api)) return unsupported(node, state, api, "macro");
  if ((state.language === "c" && opaqueCArgument(node, state)) || (state.language === "rust" && inRustMacro(node))) {
    return unsupported(node, state, api, "macro-context");
  }
  const args = node.childForFieldName("arguments")?.namedChildren.filter((part) => part.type !== "comment") ?? [];
  const equality = state.language === "c" && args.length === 3;
  if (args.length !== 2 && !equality) return unsupported(node, state, api, "signature");
  if (state.language === "c" && isShadowed(node, state, api)) return unsupported(node, state, api, "binding");
  const name = checkName(args[0]!);
  if (name === null) return unsupported(node, state, api, "name");
  if (equality) {
    const binding = equalityBinding(direct, node.startIndex);
    if (!binding || header === null || header > node.startIndex) return unsupported(node, state, api, "binding");
    return cEquality(node, callee, state, name, binding, header);
  }
  if (!predicate) return unsupported(node, state, api, "binding");
  const condition = args[1]!;
  const id = mark(condition, state, name);
  const start = state.language === "c" ? "witness_generic_check(" : "{ let __witnesslane_check_value: bool = ";
  const end = state.language === "c" ? `, "${id}")` :
    `; ::witness_runtime::check(c"${id}", if __witnesslane_check_value { 1 } else { 0 }, 1); __witnesslane_check_value }`;
  state.edits.push({ start: condition.startIndex, end: condition.startIndex, text: start, order: -1 });
  state.edits.push({ start: condition.endIndex, end: condition.endIndex, text: end, order: 1 });
}

function assertionTree(node: SyntaxNode): SyntaxNode | null {
  if (node.type !== "macro_invocation" || node.childForFieldName("macro")?.text !== "assert_eq") return null;
  return node.namedChildren.find((child) => child.type === "token_tree") ?? null;
}

function assertionOperands(node: SyntaxNode, text: string): Span[] | null {
  const tree = assertionTree(node);
  if (!tree) return null;
  const commas = tree.children.filter((child) => child.type === ",");
  if (commas.length === 0) return null;
  const firstStart = tree.startIndex + 1;
  const firstEnd = commas[0]!.startIndex;
  const secondStart = commas[0]!.endIndex;
  const secondEnd = commas[1]?.startIndex ?? tree.endIndex - 1;
  if (!text.slice(firstStart, firstEnd).trim() || !text.slice(secondStart, secondEnd).trim()) return null;
  return [{ start: firstStart, end: firstEnd }, { start: secondStart, end: secondEnd }];
}

function rustCheck(node: SyntaxNode, state: Planning): void {
  const operands = assertionOperands(node, state.text);
  if (!operands) return;
  const id = mark(node, state, "equality check");
  const tokens = assertionTree(node)!.children;
  for (const { start, end } of operands) {
    // Rust assigns a parenthesized call's debug span to the opening parenthesis.
    // Borrow a bare call directly, retaining grouping for compound expressions
    const parts = tokens.filter((part) => part.startIndex >= start && part.endIndex <= end);
    const call = parts.length === 2 && parts[0]?.type === "identifier" &&
      parts[1]?.type === "token_tree" && parts[1].text.startsWith("(");
    state.edits.push({ start, end: start, text: `__witnesslane_check::Value::new(&${call ? "" : "( "}`, order: -2 });
    state.edits.push({ start: end, end, text: `${call ? "" : " )"}, c"${id}")`, order: 2 });
  }
}

function useCanImportAssert(node: SyntaxNode): boolean {
  if (node.type !== "use_declaration") return false;
  for (const part of walk(node)) {
    if (part.type === "use_wildcard" || (part.type === "identifier" && part.text === "assert_eq")) return true;
  }
  return false;
}

function ambiguousAssert(root: SyntaxNode): boolean {
  for (const node of walk(root)) {
    if (node.type === "macro_definition" && node.childForFieldName("name")?.text === "assert_eq") return true;
    if (useCanImportAssert(node)) return true;
    if ((node.type === "attribute_item" || node.type === "inner_attribute_item") && node.text.includes("macro_use")) return true;
  }
  return false;
}

function indirectCheckReference(node: SyntaxNode, api: string): boolean {
  if (node.text !== api || !["identifier", "scoped_identifier"].includes(node.type)) return false;
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "pointer_expression") return true;
  return ["init_declarator", "let_declaration", "assignment_expression"].includes(parent.type) &&
    (parent.childForFieldName("value")?.id ?? parent.childForFieldName("right")?.id) === node.id;
}

function rustOpaqueCheck(node: SyntaxNode): boolean {
  if (node.type !== "token_tree") return false;
  const tokens = node.children;
  return tokens.some((token, index) => token.text === "witnesslane" && tokens[index + 1]?.text === "::" &&
    tokens[index + 2]?.text === "check" && tokens[index + 3]?.type === "token_tree");
}

export function checkProbes(root: SyntaxNode, state: Planning): void {
  const nodes = [...walk(root)];
  const api = state.language === "c" ? "witnesslane_check" : "witnesslane::check";
  const direct = state.language === "c" ? declarations(nodes, api) : [];
  const header = direct.length ? cHeaderOffset(root, state) : null;
  const predicate = state.language !== "c" || (direct.length > 0 && direct.every((node) => {
    const args = parameters(node);
    return args.length === 2 && intParameter(args[1]);
  }));
  const ambiguous = state.language === "rust" && ambiguousAssert(root);
  for (const node of nodes) {
    namedCheck(node, state, api, direct, predicate, header);
    if (indirectCheckReference(node, api)) unsupported(node, state, api, "binding");
    if (state.language === "rust" && rustOpaqueCheck(node)) unsupported(node, state, api, "macro-context");
    if (state.language === "c") cCheck(node, state);
    else if (ambiguous && assertionTree(node)) {
      if (!state.diagnostics.includes("An ambiguous assert_eq macro is not observed")) state.diagnostics.push("An ambiguous assert_eq macro is not observed");
    } else rustCheck(node, state);
  }
}

export interface PendingAssertion { offset: number; siteId: string }

export function planAssertions(root: SyntaxNode, state: Planning, compiler: boolean, protectedC: readonly Span[] = []): PendingAssertion[] {
  const nodes = [...walk(root)];
  const includes = nodes.filter((node) => node.type === "preproc_include");
  if (!includes.some((node) => node.childForFieldName("path")?.text === "<assert.h>")) return [];
  const lastInclude = includes.at(-1);
  const qualified = !hasCLineRemap(state.text) && lastInclude?.childForFieldName("path")?.text === "<assert.h>" &&
      !state.macros.has("assert") && !nodes.some((node) => node.type === "preproc_call" && /^\s*#\s*pragma\b/.test(node.text));
  const result: PendingAssertion[] = [];
  for (const node of nodes) {
    if (node.type !== "call_expression" || overlapsCFunction(protectedC, node.startIndex, node.endIndex) ||
        node.childForFieldName("function")?.text !== "assert" ||
        !lastInclude || node.startIndex <= lastInclude.endIndex || isShadowed(node, state, "assert") ||
        node.childForFieldName("arguments")?.namedChildren.filter((item) => item.type !== "comment").length !== 1) continue;
    const id = siteId("c", "assert", node.startIndex);
    const emitted = qualified && compiler && result.length < 128;
    state.sites.push({ id, label: qualified ? "C assertion" : "Unqualified assert call", language: "c", span: span(node),
      callableId: enclosingCallable(node, state), resourceId: null,
      ...(emitted ? { checkKind: "predicate" } : { checkUnsupported: qualified ? "probes-unavailable" : "binding" }) });
    if (!emitted) {
      const message = qualified ? "Some C assertions could not be instrumented" : "C assertion origin could not be qualified";
      if (!state.diagnostics.includes(message)) state.diagnostics.push(message);
    }
    if (emitted) result.push({ offset: node.startIndex, siteId: id });
  }
  return result;
}

export function assertionLocations(source: EditedSource, assertions: PendingAssertion[]) {
  const starts = lineOffsets(source.text);
  return assertions.map((assertion) => {
    const mapped = source.map({ start: assertion.offset, end: assertion.offset + 1 });
    if (source.text.slice(mapped.start, mapped.end) !== "a") throw new Error("Assertion location could not be mapped");
    const line = lineAt(starts, mapped.start);
    const start = starts[line - 1];
    if (start === undefined) throw new Error("Assertion has an invalid source location");
    const column = new TextEncoder().encode(source.text.slice(start, mapped.start)).length + 1;
    return { line, column, siteId: assertion.siteId };
  });
}
