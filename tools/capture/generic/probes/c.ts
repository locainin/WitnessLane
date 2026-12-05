// C scalar, pointer, and protected-attribute probe planning

import type { Node as SyntaxNode } from "web-tree-sitter";
import { walk, cDeclaratorPath } from "../../../../src/server/parsers/common";
import type { PendingResource, Planning } from "../model";
import { enclosingCallable, enclosingParentheses, isShadowed, observation, opaqueCArgument } from "../source/scope";
import type { Span } from "../source/edits";

function mark(node: SyntaxNode, state: Planning, resource: PendingResource, kind: "read" | "write"): string {
  return observation(node, state, `${kind}addr`, `scalar ${kind}`, resource.id);
}

export function insideUnevaluated(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (["sizeof_expression", "alignof_expression", "generic_expression"].includes(parent.type)) return true;
    if (parent.type === "function_definition") break;
  }
  return false;
}

function scalarResource(node: SyntaxNode, state: Planning): PendingResource | null {
  if (node.type !== "identifier" || !enclosingCallable(node, state) || insideUnevaluated(node)) return null;
  const resource = state.resources.find((item) => item.kind === "scalar" && item.name === node.text);
  if (!resource || isShadowed(node, state, resource.name)) return null;
  if (opaqueCArgument(node, state)) return null;
  return resource;
}

function scalarWrite(node: SyntaxNode, parent: SyntaxNode, state: Planning, resource: PendingResource): void {
  const value = parent.childForFieldName("right");
  if (!value || parent.childForFieldName("operator")?.text !== "=") return;
  const id = mark(parent, state, resource, "write");
  state.edits.push({ start: parent.startIndex, end: value.startIndex, text: `witness_generic_assign_u32(&${node.text}, ` });
  state.edits.push({ start: parent.endIndex, end: parent.endIndex, text: `, "${id}")`, order: 2 });
}

function scalarUse(node: SyntaxNode, state: Planning): void {
  const resource = scalarResource(node, state);
  if (!resource) return;
  const expression = enclosingParentheses(node);
  const parent = expression.parent;
  if (!parent || ["pointer_expression", "update_expression", "field_expression"].includes(parent.type)) return;
  if (parent.type === "assignment_expression" && parent.childForFieldName("left")?.equals(expression)) {
    scalarWrite(node, parent, state, resource);
    return;
  }
  const id = mark(node, state, resource, "read");
  state.edits.push({ start: node.startIndex, end: node.startIndex, text: "witness_generic_read_u32_at(" });
  state.edits.push({ start: node.endIndex, end: node.endIndex, text: `, &${node.text}, "${id}")` });
}

export function scalarProbes(root: SyntaxNode, state: Planning): void {
  if (state.language !== "c") return;
  for (const node of walk(root)) scalarUse(node, state);
}

const pointerTypes = new Map([["uint8_t", 8], ["uint16_t", 16], ["uint32_t", 32], ["uint64_t", 64]]);

function pointerParameters(fn: SyntaxNode, state: Planning): SyntaxNode[] {
  const declarator = fn.childForFieldName("declarator");
  const parameters = declarator?.childForFieldName("parameters")?.namedChildren ?? [];
  return parameters.filter((parameter) => {
    const pointer = parameter.childForFieldName("declarator");
    const type = parameter.childForFieldName("type")?.text;
    return parameter.type === "parameter_declaration" && type !== undefined && pointerTypes.has(type) &&
      pointer?.type === "pointer_declarator" && pointer.childForFieldName("declarator")?.type === "identifier" &&
      ![...walk(parameter)].some((node) => node.type === "type_qualifier") && !state.macros.has(type);
  });
}

function hasRebinding(body: SyntaxNode, name: string): boolean {
  for (const node of walk(body)) {
    if (node.type !== "declaration") continue;
    for (const declarator of node.childrenForFieldName("declarator")) {
      if (cDeclaratorPath(declarator).some((part) => part.type === "identifier" && part.text === name)) return true;
    }
  }
  return false;
}

function pointerUse(node: SyntaxNode, name: string, bits: number, state: Planning): void {
  if (node.type !== "pointer_expression" || node.firstChild?.text !== "*" ||
    node.childForFieldName("argument")?.type !== "identifier" || node.childForFieldName("argument")?.text !== name ||
    insideUnevaluated(node) || opaqueCArgument(node, state)) return;
  const expression = enclosingParentheses(node);
  const parent = expression.parent;
  if (!parent || ["pointer_expression", "update_expression", "field_expression", "subscript_expression"].includes(parent.type)) return;
  if (parent.type === "assignment_expression" && parent.childForFieldName("left")?.equals(expression)) {
    const value = parent.childForFieldName("right");
    if (!value || parent.childForFieldName("operator")?.text !== "=") return;
    const id = observation(parent, state, bits === 32 ? "writeaddr" : `writeaddr${bits / 8}`, "scalar write", null);
    state.edits.push({ start: parent.startIndex, end: value.startIndex, text: `witness_generic_assign_u${bits}(${name}, ` });
    state.edits.push({ start: parent.endIndex, end: parent.endIndex, text: `, "${id}")`, order: 2 });
    return;
  }
  const id = observation(node, state, bits === 32 ? "readaddr" : `readaddr${bits / 8}`, "scalar read", null);
  state.edits.push({ start: node.startIndex, end: node.startIndex, text: `witness_generic_read_u${bits}_at(` });
  state.edits.push({ start: node.endIndex, end: node.endIndex, text: `, ${name}, "${id}")` });
}

export function cPointerProbes(root: SyntaxNode, state: Planning, recordAccesses = true): void {
  if (state.language !== "c") return;
  for (const fn of walk(root)) {
    if (fn.type !== "function_definition") continue;
    const body = fn.childForFieldName("body");
    if (!body) continue;
    for (const parameter of pointerParameters(fn, state)) {
      const name = parameter.childForFieldName("declarator")?.childForFieldName("declarator")?.text;
      const bits = pointerTypes.get(parameter.childForFieldName("type")?.text ?? "");
      if (!name || !bits || state.macros.has(name) || hasRebinding(body, name)) continue;
      const id = observation(parameter, state, "pointer", "pointer argument", null);
      state.edits.push({ start: body.startIndex + 1, end: body.startIndex + 1,
        text: `\nwitness_generic_pointer_u${bits}(${name}, "${id}");\n` });
      if (recordAccesses) for (const node of walk(body)) pointerUse(node, name, bits, state);
    }
  }
}

function functionName(declarator: SyntaxNode): string | null {
  const path = cDeclaratorPath(declarator);
  const name = path.at(-1);
  return name?.type === "identifier" && path.at(-2)?.type === "function_declarator" ? name.text : null;
}

function knownSafeAttribute(node: SyntaxNode, macros: ReadonlySet<string>): boolean {
  const gnu = /^__attribute(?:__)?\s*\(\s*\(\s*(noinline|__noinline__)\s*\)\s*\)$/.exec(node.text);
  if (gnu) return !macros.has(gnu[1]!) && !macros.has("__attribute__") && !macros.has("__attribute");
  const standard = /^\[\[\s*gnu\s*::\s*(noinline|__noinline__)\s*\]\]$/.exec(node.text);
  return !!standard && !macros.has(standard[1]!) && !macros.has("gnu");
}

function uncertainSignature(node: SyntaxNode, macros: ReadonlySet<string>): boolean {
  const body = node.childForFieldName("body");
  for (const child of node.namedChildren) {
    if (body && child.startIndex >= body.startIndex) continue;
    for (const part of walk(child)) {
      if ((part.type === "attribute_specifier" || part.type === "attribute_declaration") && !knownSafeAttribute(part, macros)) return true;
      if ((part.type === "identifier" || part.type === "type_identifier") && macros.has(part.text)) return true;
      if (part.type === "function_declarator") {
        const parameters = part.childForFieldName("parameters");
        if (parameters && part.namedChildren.some((item) => item.type === "identifier" && item.startIndex >= parameters.endIndex)) return true;
      }
    }
  }
  return false;
}

export function protectedCFunctions(root: SyntaxNode): Span[] {
  const nodes = [...walk(root)];
  const macros = new Set<string>();
  for (const node of nodes) {
    if (node.type !== "preproc_def" && node.type !== "preproc_function_def") continue;
    const name = node.childForFieldName("name");
    if (name) macros.add(name.text);
  }
  const opaqueHeaders = nodes.some((node) => node.type === "preproc_include");
  const uncertain = new Set<string>();
  const functions: Array<{ node: SyntaxNode; name: string; body: SyntaxNode }> = [];
  for (const node of nodes) {
    if (node.type !== "function_definition" && node.type !== "declaration") continue;
    const body = node.childForFieldName("body");
    for (const declarator of node.childrenForFieldName("declarator")) {
      const name = functionName(declarator);
      if (!name) continue;
      if (uncertainSignature(node, macros)) uncertain.add(name);
      if (node.type === "function_definition" && body) functions.push({ node, name, body });
    }
  }
  return functions.flatMap(({ node, name, body }) => {
    // Assembly and empty bodies may inherit a naked attribute from a header
    const assembly = [...walk(body)].some((part) => part.type === "gnu_asm_expression");
    const empty = opaqueHeaders && body.namedChildren.every((part) => part.type === "comment");
    return uncertain.has(name) || assembly || empty ? [{ start: node.startIndex, end: node.endIndex }] : [];
  });
}

export function overlapsCFunction(ranges: readonly Span[], start: number, end: number): boolean {
  return ranges.some((range) => start === end ? start >= range.start && start < range.end : start < range.end && end > range.start);
}
