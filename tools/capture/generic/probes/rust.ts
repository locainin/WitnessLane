// Rust field, pointer, and static memory probe planning

import type { Node as SyntaxNode } from "web-tree-sitter";
import { walk } from "../../../../src/server/parsers/common";
import { collectTypes } from "../../../../src/server/parsers/resource-rust-sites";
import { ResourceScope } from "../../../../src/server/parsers/resource-scope";
import { siteId, span, type PendingResource, type Planning } from "../model";
import { enclosingParentheses, isShadowed, observation } from "../source/scope";

type Fields = Map<string, Map<string, PendingResource>>;

function fieldsOf(structure: SyntaxNode, name: SyntaxNode, state: Planning): Map<string, PendingResource> {
  const fields = new Map<string, PendingResource>();
  for (const field of structure.childForFieldName("body")?.namedChildren ?? []) {
    const fieldName = field.childForFieldName("name");
    if (field.type !== "field_declaration" || !fieldName || field.childForFieldName("type")?.text !== "u32") continue;
    const resource: PendingResource = { id: `${siteId("rust", "resource", name.startIndex)}-${fieldName.startIndex}`, name: `${name.text}.${fieldName.text}`, language: "rust", kind: "scalar", span: span(fieldName) };
    fields.set(fieldName.text, resource);
    state.resources.push(resource);
  }
  return fields;
}

function mutexStructure(item: SyntaxNode, types: ReturnType<typeof collectTypes>, structures: Map<string | undefined, SyntaxNode>) {
  if (item.type !== "static_item") return null;
  const type = item.childForFieldName("type");
  const name = item.childForFieldName("name");
  if (!type || !name || types.kind(type) !== "mutex") return null;
  const args = type.childForFieldName("type_arguments")?.namedChildren ?? [];
  const structure = args.length === 1 ? structures.get(args[0]!.text) : null;
  return structure ? { name, structure } : null;
}

function protectedFields(root: SyntaxNode, state: Planning): Fields {
  const types = collectTypes(root, new ResourceScope("rust", []));
  const structures = new Map(root.namedChildren.filter((item) => item.type === "struct_item").map((item) => [item.childForFieldName("name")?.text, item]));
  const result: Fields = new Map();
  for (const item of root.namedChildren) {
    const target = mutexStructure(item, types, structures);
    if (target) result.set(target.name.text, fieldsOf(target.structure, target.name, state));
  }
  return result;
}

function lockMethod(node: SyntaxNode): { method: string; value: SyntaxNode } | null {
  if (node.type !== "call_expression") return null;
  const fn = node.childForFieldName("function");
  if (fn?.type !== "field_expression") return null;
  const method = fn.childForFieldName("field");
  const value = fn.childForFieldName("value");
  if (!method || !value) return null;
  return { method: method.text, value };
}

function lockReceiver(node: SyntaxNode): string | null {
  const target = lockMethod(node);
  if (!target) return null;
  const { method, value } = target;
  if (method === "lock") return value.type === "identifier" && node.childForFieldName("arguments")?.namedChildren.length === 0 ? value.text : null;
  if (method === "expect" || method === "unwrap") return lockReceiver(value);
  return null;
}

function recordGuardLet(item: SyntaxNode, start: number, fields: Fields, entries: Map<string, string | null>): void {
  const pattern = item.childForFieldName("pattern");
  const value = item.childForFieldName("value");
  if (!pattern) return;
  if (pattern.type !== "identifier") {
    for (const name of walk(pattern)) if (name.type === "identifier") entries.set(`${start}:${name.text}`, null);
    return;
  }
  const key = `${start}:${pattern.text}`;
  const owner = value ? lockReceiver(value) : null;
  const replacement = owner && fields.has(owner) ? owner : null;
  entries.set(key, entries.has(key) ? null : replacement);
}

function recordGuardBindings(node: SyntaxNode, fields: Fields, entries: Map<string, string | null>): void {
  for (const item of walk(node)) {
    if (item.type === "let_declaration") recordGuardLet(item, node.startIndex, fields, entries);
    else if (item.type === "assignment_expression") {
      const left = item.childForFieldName("left");
      if (left?.type === "identifier") entries.set(`${node.startIndex}:${left.text}`, null);
    }
  }
}

function safeGuardUse(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "let_declaration") return parent.childForFieldName("pattern")?.equals(node) ?? false;
  if (parent.type === "field_expression") return parent.childForFieldName("value")?.equals(node) ?? false;
  return false;
}

function discardEscapedGuards(node: SyntaxNode, entries: Map<string, string | null>): void {
  for (const item of walk(node)) {
    if (item.type !== "identifier") continue;
    const key = `${node.startIndex}:${item.text}`;
    if (entries.has(key) && !safeGuardUse(item)) entries.set(key, null);
  }
}

function guardBindings(root: SyntaxNode, fields: Fields): Map<string, string> {
  const entries = new Map<string, string | null>();
  for (const node of walk(root)) if (node.type === "function_item") recordGuardBindings(node, fields, entries);
  for (const node of walk(root)) if (node.type === "function_item") discardEscapedGuards(node, entries);
  return new Map([...entries].filter((item): item is [string, string] => item[1] !== null));
}

function receiverName(value: SyntaxNode, guards: Map<string, string>): string | null {
  const direct = lockReceiver(value);
  if (direct) return direct;
  if (value.type !== "identifier") return null;
  let parent: SyntaxNode | null = value.parent;
  while (parent && parent.type !== "function_item") parent = parent.parent;
  return parent ? guards.get(`${parent.startIndex}:${value.text}`) ?? null : null;
}

function mappedField(node: SyntaxNode, state: Planning, fields: Fields, guards: Map<string, string>): PendingResource | null {
  if (node.type !== "field_expression") return null;
  const field = node.childForFieldName("field");
  const value = node.childForFieldName("value");
  if (!field || !value) return null;
  const owner = receiverName(value, guards);
  const resource = owner ? fields.get(owner)?.get(field.text) : undefined;
  if (!resource || isShadowed(node, state, owner!)) return null;
  return resource;
}

function writeField(node: SyntaxNode, assignment: SyntaxNode, state: Planning, id: string, variable: string): void {
  const right = assignment.childForFieldName("right");
  if (!right) throw new Error("Invalid field assignment");
  state.edits.push({ start: assignment.startIndex, end: right.startIndex, text: "match " });
  state.edits.push({ start: assignment.endIndex, end: assignment.endIndex, text: ` { ${variable} => { ${node.text} = ${variable}; ::witness_runtime::write(c"${id}", ${variable}); } }`, order: 2 });
}

function readField(node: SyntaxNode, state: Planning, id: string, variable: string): void {
  // A match scrutinee keeps temporaries in the surrounding statement's scope
  const parenthesize = ["binary_expression", "unary_expression", "range_expression", "type_cast_expression"].includes(node.parent?.type ?? "");
  state.edits.push({ start: node.startIndex, end: node.startIndex, text: parenthesize ? "(match " : "match " });
  state.edits.push({ start: node.endIndex, end: node.endIndex, text: ` { ${variable} => { ::witness_runtime::read(c"${id}", ${variable}); ${variable} } }${parenthesize ? ")" : ""}` });
}

function fieldAssignment(node: SyntaxNode): SyntaxNode | null {
  const expression = enclosingParentheses(node);
  const parent = expression.parent;
  if (!parent || parent.type !== "assignment_expression") return null;
  return parent.childForFieldName("left")?.equals(expression) ? parent : null;
}

function borrowedOrCompound(node: SyntaxNode): boolean {
  const expression = enclosingParentheses(node);
  const parent = expression.parent;
  if (!parent) return false;
  if (parent.type === "reference_expression") return true;
  return parent.type === "compound_assignment_expr" && (parent.childForFieldName("left")?.equals(expression) ?? false);
}

function eligibleField(node: SyntaxNode, assignment: SyntaxNode | null, state: Planning): boolean {
  if (borrowedOrCompound(node)) {
    state.diagnostics.push("Borrowed or compound field accesses are not observed");
    return false;
  }
  if (assignment && node.childForFieldName("value")?.type !== "identifier") {
    state.diagnostics.push("A field write with a complex receiver is not observed");
    return false;
  }
  const right = assignment?.childForFieldName("right");
  if (right && [...walk(right)].some((item) => item.type === "struct_expression")) {
    state.diagnostics.push("A field write with a struct temporary is not observed");
    return false;
  }
  return true;
}

function observeField(node: SyntaxNode, state: Planning, fields: Fields, guards: Map<string, string>): void {
  const resource = mappedField(node, state, fields, guards);
  if (!resource) return;
  const assignment = fieldAssignment(node);
  if (!eligibleField(node, assignment, state)) return;
  const observed = assignment ?? node;
  const id = observation(observed, state, assignment ? "write" : "read", assignment ? "scalar write" : "scalar read", resource.id);
  const variable = `__witnesslane_field_${observed.startIndex}`;
  if (assignment) writeField(node, assignment, state, id, variable);
  else readField(node, state, id, variable);
}

export function rustFieldProbes(root: SyntaxNode, state: Planning): void {
  if (state.language !== "rust") return;
  const fields = protectedFields(root, state);
  const guards = guardBindings(root, fields);
  for (const node of walk(root)) observeField(node, state, fields, guards);
}

type Parameter = { name: string; mutable: boolean; bits: 8 | 16 | 32 | 64 };

function parameters(fn: SyntaxNode): Parameter[] {
  const result: Parameter[] = [];
  for (const parameter of fn.childForFieldName("parameters")?.namedChildren ?? []) {
    const pattern = parameter.childForFieldName("pattern");
    const type = parameter.childForFieldName("type");
    if (parameter.type !== "parameter" || pattern?.type !== "identifier" || type?.type !== "pointer_type") continue;
    const inner = type.childForFieldName("type")?.text;
    const bits = inner === "u8" ? 8 : inner === "u16" ? 16 : inner === "u32" ? 32 : inner === "u64" ? 64 : null;
    if (!bits) continue;
    result.push({ name: pattern.text, bits, mutable: type.namedChildren.some((child) => child.type === "mutable_specifier") });
  }
  return result;
}

function hasRebinding(body: SyntaxNode, name: string): boolean {
  for (const node of walk(body)) {
    if (["let_declaration", "for_expression", "match_arm", "let_condition", "parameter"].includes(node.type)) {
      const pattern = node.childForFieldName("pattern");
      if (pattern && [...walk(pattern)].some((child) => child.type === "identifier" && child.text === name)) return true;
    }
    if (node.type === "closure_parameters" && [...walk(node)].some((child) => child.type === "identifier" && child.text === name)) return true;
  }
  return false;
}

function withinClosure(node: SyntaxNode, fn: SyntaxNode): boolean {
  for (let parent = node.parent; parent && !parent.equals(fn); parent = parent.parent) {
    if (["closure_expression", "function_item", "macro_invocation"].includes(parent.type)) return true;
  }
  return false;
}

function instrumentRead(node: SyntaxNode, state: Planning, parameter: Parameter): void {
  const { name, bits } = parameter;
  const id = observation(node, state, bits === 32 ? "readaddr" : `readaddr${bits / 8}`, "scalar read", null);
  const pointer = `__witnesslane_ptr_${node.startIndex}`;
  const value = `__witnesslane_value_${node.startIndex}`;
  const parenthesize = ["binary_expression", "unary_expression", "range_expression", "type_cast_expression"].includes(node.parent?.type ?? "");
  const hook = bits === 32 ? "read_at" : `read_at_u${bits}`;
  const expression = `match ${name} { ${pointer} => { let ${value} = *${pointer}; ::witness_runtime::${hook}(c"${id}", ${value}, ${pointer}); ${value} } }`;
  state.edits.push({ start: node.startIndex, end: node.endIndex, text: parenthesize ? `(${expression})` : expression });
}

function instrumentWrite(assignment: SyntaxNode, state: Planning, parameter: Parameter): void {
  const { name, bits } = parameter;
  const right = assignment.childForFieldName("right");
  if (!right) return;
  const id = observation(assignment, state, bits === 32 ? "writeaddr" : `writeaddr${bits / 8}`, "scalar write", null);
  const pointer = `__witnesslane_ptr_${assignment.startIndex}`;
  const value = `__witnesslane_value_${assignment.startIndex}`;
  // Rust evaluates the right side before the destination
  state.edits.push({ start: assignment.startIndex, end: right.startIndex, text: "match " });
  const hook = bits === 32 ? "write_at" : `write_at_u${bits}`;
  state.edits.push({ start: assignment.endIndex, end: assignment.endIndex, text:
    ` { ${value} => { let ${pointer} = ${name}; *${pointer} = ${value}; ::witness_runtime::${hook}(c"${id}", ${value}, ${pointer}); } }`, order: 2 });
}

function instrumentUse(node: SyntaxNode, fn: SyntaxNode, parameter: Parameter, state: Planning): void {
  if (node.type !== "unary_expression" || node.firstChild?.text !== "*" || node.namedChildren.length !== 1 ||
    node.namedChildren[0]?.type !== "identifier" || node.namedChildren[0].text !== parameter.name || withinClosure(node, fn)) return;
  const expression = enclosingParentheses(node);
  const parent = expression.parent;
  if (!parent || ["reference_expression", "field_expression", "index_expression", "compound_assignment_expr"].includes(parent.type)) return;
  if (parent.type === "assignment_expression" && parent.childForFieldName("left")?.equals(expression)) {
    if (parameter.mutable) instrumentWrite(parent, state, parameter);
    return;
  }
  instrumentRead(node, state, parameter);
}

export function rustPointerProbes(root: SyntaxNode, state: Planning, recordAccesses = true): void {
  if (state.language !== "rust") return;
  for (const fn of walk(root)) {
    if (fn.type !== "function_item") continue;
    const body = fn.childForFieldName("body");
    if (!body) continue;
    for (const parameter of parameters(fn)) {
      if (hasRebinding(body, parameter.name)) {
        state.diagnostics.push("Rebound raw pointer parameters are not observed");
        continue;
      }
      const declaration = fn.childForFieldName("parameters")?.namedChildren.find((item) =>
        item.childForFieldName("pattern")?.text === parameter.name);
      if (!declaration) continue;
      const id = observation(declaration, state, "pointer", "pointer argument", null);
      state.edits.push({ start: body.startIndex + 1, end: body.startIndex + 1,
        text: `\n::witness_runtime::pointer(c"${id}", ${parameter.name});\n` });
      if (recordAccesses) for (const node of walk(body)) instrumentUse(node, fn, parameter, state);
    }
  }
}

function topLevelFunction(node: SyntaxNode): SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (["closure_expression", "macro_invocation"].includes(parent.type)) return null;
    if (parent.type === "function_item") return parent.parent?.type === "source_file" ? parent : null;
  }
  return null;
}

function nestedNames(fn: SyntaxNode, cache: Map<number, Set<string>>): Set<string> {
  const saved = cache.get(fn.startIndex);
  if (saved) return saved;
  const names = new Set<string>();
  for (const item of walk(fn)) {
    if (!["static_item", "const_item"].includes(item.type)) continue;
    const name = item.childForFieldName("name");
    if (name) names.add(name.text);
  }
  cache.set(fn.startIndex, names);
  return names;
}

function resourceFor(node: SyntaxNode, state: Planning, cache: Map<number, Set<string>>): PendingResource | null {
  if (node.type !== "identifier") return null;
  const resource = state.resources.find((entry) => entry.kind === "scalar" && entry.name === node.text);
  const fn = resource ? topLevelFunction(node) : null;
  if (!resource || !fn || isShadowed(node, state, resource.name)) return null;
  if (nestedNames(fn, cache).has(resource.name)) return null;
  return resource;
}

function read(node: SyntaxNode, state: Planning, resource: PendingResource): void {
  const id = observation(node, state, "readaddr", "scalar read", resource.id);
  const value = `__witnesslane_value_${node.startIndex}`;
  const expression = `match ${node.text} { ${value} => { ::witness_runtime::read_at(c"${id}", ${value}, &raw const ${node.text}); ${value} } }`;
  const parenthesize = ["binary_expression", "unary_expression", "range_expression", "type_cast_expression"].includes(node.parent?.type ?? "");
  state.edits.push({ start: node.startIndex, end: node.endIndex, text: parenthesize ? `(${expression})` : expression });
}

function write(assignment: SyntaxNode, name: string, state: Planning, resource: PendingResource): void {
  const right = assignment.childForFieldName("right");
  if (!right) return;
  const id = observation(assignment, state, "writeaddr", "scalar write", resource.id);
  const value = `__witnesslane_value_${assignment.startIndex}`;
  state.edits.push({ start: assignment.startIndex, end: right.startIndex, text: "match " });
  state.edits.push({ start: assignment.endIndex, end: assignment.endIndex,
    text: ` { ${value} => { ${name} = ${value}; ::witness_runtime::write_at(c"${id}", ${value}, &raw const ${name}); } }`, order: 2 });
}

export function rustStaticProbes(root: SyntaxNode, state: Planning): void {
  if (state.language !== "rust") return;
  const cache = new Map<number, Set<string>>();
  for (const node of walk(root)) {
    const resource = resourceFor(node, state, cache);
    if (!resource) continue;
    const expression = enclosingParentheses(node);
    const parent = expression.parent;
    if (!parent || ["reference_expression", "field_expression", "scoped_identifier", "index_expression", "compound_assignment_expr"].includes(parent.type)) continue;
    if (parent.type === "assignment_expression" && parent.childForFieldName("left")?.equals(expression)) {
      write(parent, node.text, state, resource);
      continue;
    }
    read(node, state, resource);
  }
}
