// Finds supported Rust resource declarations and accesses
// Resolves local type names and bindings within their scopes
// Keeps uncertain resource relationships out of confirmed facts

import type { Node as SyntaxNode } from "web-tree-sitter";
import type { AccessFact, FunctionFact } from "../../core/source/protocol";
import { walk } from "./common";
import { accessKind, addValueAccess, enclosingScope, outerParentheses, ResourceScope } from "./resource-scope";

type RustKind = "atomic" | "mutex" | "barrier";
const TYPES: Record<string, RustKind> = {
  "std::sync::atomic::AtomicU32": "atomic",
  "core::sync::atomic::AtomicU32": "atomic",
  "std::sync::Mutex": "mutex",
  "std::sync::Barrier": "barrier",
};
const SCALARS = new Set(["bool", "char", "u8", "u16", "u32", "u64", "u128", "usize",
  "i8", "i16", "i32", "i64", "i128", "isize", "f32", "f64"]);
const SCOPES = ["block", "declaration_list", "source_file"];
const METHODS: Record<string, AccessFact["kind"]> = {
  "atomic.load": "atomic-load", "atomic.store": "atomic-store", "mutex.lock": "lock", "barrier.wait": "wait",
  "pointer-parameter.read_volatile": "volatile-read", "pointer-parameter.write_volatile": "volatile-write",
};

class TypeLookup {
  private readonly imports = new Map<number, Map<string, Set<string>>>();
  private readonly localTypes = new Map<number, Set<string>>();

  addImport(scope: SyntaxNode, name: string, path: string): void {
    let names = this.imports.get(scope.id);
    if (!names) { names = new Map(); this.imports.set(scope.id, names); }
    const paths = names.get(name) ?? new Set();
    paths.add(path);
    names.set(name, paths);
  }

  addType(scope: SyntaxNode, name: string): void {
    let names = this.localTypes.get(scope.id);
    if (!names) { names = new Set(); this.localTypes.set(scope.id, names); }
    names.add(name);
  }

  kind(type: SyntaxNode): RustKind | "scalar" | null {
    const base = type.type === "generic_type" ? type.childForFieldName("type") : type;
    if (!base) return null;
    const name = base.text.replace(/^::/, "");
    if (SCALARS.has(name)) return this.visibleConflict(type, name) ? null : "scalar";
    if (name.includes("::")) return this.qualifiedKind(type, name);
    return this.importedKind(type, name);
  }

  private qualifiedKind(type: SyntaxNode, path: string): RustKind | null {
    const root = path.split("::", 1)[0]!;
    return this.visibleConflict(type, root) ? null : TYPES[path] ?? null;
  }

  private importedKind(type: SyntaxNode, name: string): RustKind | null {
    for (let scope: SyntaxNode | null = type; scope; scope = scope.parent) {
      if (this.localTypes.get(scope.id)?.has(name)) return null;
      const imports = this.imports.get(scope.id);
      if (imports?.has("*")) return null;
      const paths = imports?.get(name);
      if (paths) return this.uniqueImport(type, paths);
      if (scope.type === "mod_item") break;
    }
    return null;
  }

  private uniqueImport(type: SyntaxNode, paths: Set<string>): RustKind | null {
    return paths.size === 1 ? this.qualifiedKind(type, [...paths][0]!) : null;
  }

  private visibleConflict(node: SyntaxNode, name: string): boolean {
    for (let scope: SyntaxNode | null = node; scope; scope = scope.parent) {
      const imports = this.imports.get(scope.id);
      // A wildcard can supply even a name such as std or u32
      if (this.localTypes.get(scope.id)?.has(name) || imports?.has(name) || imports?.has("*")) return true;
      if (scope.type === "mod_item") break;
    }
    return false;
  }
}

function useLeaf(node: SyntaxNode, prefix: string, scope: SyntaxNode, types: TypeLookup, conditional: boolean): void {
  if (node.type === "use_wildcard") { types.addImport(scope, "*", "unknown"); return; }
  if (node.type === "use_as_clause") {
    const alias = node.childForFieldName("alias");
    if (alias) types.addImport(scope, alias.text, "unknown");
    return;
  }
  if (node.type !== "identifier" && node.type !== "scoped_identifier") return;
  const full = `${prefix}${node.text}`.replace(/^::/, "");
  types.addImport(scope, full.split("::").at(-1)!, conditional ? "unknown" : full);
}

function useNames(node: SyntaxNode, prefix: string, scope: SyntaxNode, types: TypeLookup, conditional: boolean): void {
  if (node.type === "use_list") {
    for (const child of node.namedChildren) useNames(child, prefix, scope, types, conditional);
  } else if (node.type === "scoped_use_list") {
    const path = node.childForFieldName("path");
    const list = node.namedChildren.find((item) => item.type === "use_list");
    if (path && list) useNames(list, `${prefix}${path.text}::`, scope, types, conditional);
  } else useLeaf(node, prefix, scope, types, conditional);
}

function collectImport(node: SyntaxNode, model: ResourceScope, types: TypeLookup): void {
  const scope = enclosingScope(node, SCOPES);
  const use = node.childForFieldName("argument");
  if (scope && use) useNames(use, "", scope, types, model.conditional(node));
}

function collectNamedType(node: SyntaxNode, types: TypeLookup): void {
  const generic = node.type === "type_parameter";
  const scope = enclosingScope(node, generic ? ["function_item", "impl_item", "trait_item"] : SCOPES);
  const name = node.childForFieldName("name");
  if (!scope || !name) return;
  if (node.type !== "extern_crate_declaration") { types.addType(scope, name.text); return; }
  const alias = node.childForFieldName("alias") ?? name;
  if (alias.text !== name.text) types.addType(scope, alias.text);
}

export function collectTypes(root: SyntaxNode, model: ResourceScope): TypeLookup {
  const types = new TypeLookup();
  const named = ["struct_item", "enum_item", "union_item", "type_item", "trait_item", "mod_item", "extern_crate_declaration", "type_parameter"];
  for (const node of walk(root)) {
    if (node.type === "use_declaration") collectImport(node, model, types);
    else if (named.includes(node.type)) collectNamedType(node, types);
  }
  return types;
}

function patternNames(pattern: SyntaxNode | null): SyntaxNode[] {
  if (!pattern) return [];
  // Unsupported destructuring still shadows matching outer names
  return [...walk(pattern)].filter((item) => item.type === "identifier");
}

function parameterOwner(owner: SyntaxNode, model: ResourceScope): FunctionFact | null {
  const functionName = owner.childForFieldName("name");
  return owner.type === "function_signature_item" && functionName
    ? model.callable(`rust:${owner.startIndex}:${functionName.startIndex}`) : model.owner(owner);
}

function collectParameter(node: SyntaxNode, model: ResourceScope): void {
  const owner = enclosingScope(node, ["function_item", "function_signature_item", "closure_expression"]);
  const pattern = node.childForFieldName("pattern");
  if (!owner || !pattern) return;
  const type = node.childForFieldName("type");
  const functionFact = parameterOwner(owner, model);
  for (const name of patternNames(pattern)) {
    const resource = pattern.equals(name) && type?.type === "pointer_type" && functionFact
      ? model.addResource(name, node, "pointer-parameter", type.text, "parameter", functionFact.id) : null;
    if (owner.type !== "function_signature_item") model.bind(owner, name, owner.startIndex, resource);
  }
}

function staticResource(node: SyntaxNode, name: SyntaxNode, type: SyntaxNode, scope: SyntaxNode,
  model: ResourceScope, types: TypeLookup) {
  const kind = node.type === "static_item" ? types.kind(type) : null;
  const owner = scope.type === "block" ? model.owner(node) : null;
  return kind && (scope.type !== "block" || owner)
    ? model.addResource(name, node, kind, type.text, "static", owner?.id ?? null) : null;
}

function collectStatic(node: SyntaxNode, model: ResourceScope, types: TypeLookup): void {
  const scope = enclosingScope(node, SCOPES);
  const name = node.childForFieldName("name");
  const type = node.childForFieldName("type");
  if (!scope || !name || !type) return;
  const resource = staticResource(node, name, type, scope, model, types);
  model.bind(scope, name, scope.startIndex, resource, model.conditional(node));
}

function collectLet(node: SyntaxNode, model: ResourceScope, types: TypeLookup): void {
  const scope = enclosingScope(node, ["block"]);
  const pattern = node.childForFieldName("pattern");
  if (!scope || !pattern) return;
  const type = node.childForFieldName("type");
  const kind = type && pattern.type === "identifier" ? types.kind(type) : null;
  const owner = model.owner(node);
  for (const name of patternNames(pattern)) {
    const resource = kind && kind !== "scalar" && owner ? model.addResource(name, node, kind, type!.text, "local", owner.id) : null;
    model.bind(scope, name, node.endIndex, resource);
  }
}

function bindPattern(model: ResourceScope, pattern: SyntaxNode, scope: SyntaxNode, position: number): void {
  for (const name of patternNames(pattern)) model.bind(scope, name, position, null);
}

function letConditionScope(node: SyntaxNode, pattern: SyntaxNode, model: ResourceScope): SyntaxNode | null {
  const control = enclosingScope(node, ["if_expression", "while_expression"]);
  const condition = control?.childForFieldName("condition");
  if (condition && !condition.equals(node)) bindPattern(model, pattern, condition, node.endIndex);
  return control?.childForFieldName(control.type === "if_expression" ? "consequence" : "body") ?? null;
}

function collectPattern(node: SyntaxNode, model: ResourceScope): void {
  const pattern = node.childForFieldName("pattern");
  if (!pattern) return;
  const scope = node.type === "let_condition" ? letConditionScope(node, pattern, model) :
    node.type === "for_expression" ? node.childForFieldName("body") : node;
  if (scope) bindPattern(model, pattern, scope, scope.startIndex);
}

function collectClosureParameters(node: SyntaxNode, model: ResourceScope): void {
  const closure = node.parent;
  if (closure?.type !== "closure_expression") return;
  for (const child of node.namedChildren) {
    if (child.type === "parameter") continue;
    for (const name of patternNames(child)) model.bind(closure, name, closure.startIndex, null);
  }
}

function methodReceiver(node: SyntaxNode): { receiver: SyntaxNode; method: string } | null {
  const callee = node.childForFieldName("function");
  if (callee?.type !== "field_expression") return null;
  const receiver = callee.childForFieldName("value");
  const method = callee.childForFieldName("field");
  return receiver?.type === "identifier" && method ? { receiver, method: method.text } : null;
}

function methodCall(node: SyntaxNode, model: ResourceScope): void {
  if (node.type !== "call_expression") return;
  const call = methodReceiver(node);
  if (!call) return;
  const owner = model.owner(node);
  const resource = model.resolve(call.receiver);
  const kind = resource ? METHODS[`${resource.kind}.${call.method}`] : null;
  if (owner && resource && kind) model.addAccess(resource, owner, node, kind);
}

function pointerUse(node: SyntaxNode, parent: SyntaxNode, owner: FunctionFact, model: ResourceScope): void {
  const resource = model.resolve(node);
  if (resource?.kind !== "pointer-parameter") return;
  const access = accessKind(parent);
  model.addAccess(resource, owner, access.site, access.kind);
}

function valueName(node: SyntaxNode, parent: SyntaxNode): boolean {
  if (["field_expression", "scoped_identifier", "scoped_type_identifier"].includes(parent.type)) return false;
  return parent.type !== "call_expression" || !parent.childForFieldName("function")?.equals(node);
}

function rustName(node: SyntaxNode, model: ResourceScope): void {
  if (node.type !== "identifier" || model.declarationNames.has(node.id)) return;
  const owner = model.owner(node);
  const parent = outerParentheses(node).parent;
  if (!owner || !parent) return;
  if (parent.type === "reference_expression") { model.addAddress(parent, node); return; }
  if (parent.type === "unary_expression" && parent.text.startsWith("*")) {
    pointerUse(node, parent, owner, model); return;
  }
  if (!valueName(node, parent)) return;
  addValueAccess(node, owner, model);
}

export function collectRustSites(root: SyntaxNode, model: ResourceScope): void {
  const types = collectTypes(root, model);
  for (const node of walk(root)) {
    if (node.type === "parameter") collectParameter(node, model);
    else if (node.type === "static_item" || node.type === "const_item") collectStatic(node, model, types);
    else if (node.type === "let_declaration") collectLet(node, model, types);
    else if (["for_expression", "match_arm", "let_condition"].includes(node.type)) collectPattern(node, model);
    else if (node.type === "closure_parameters") collectClosureParameters(node, model);
  }
  for (const node of walk(root)) {
    methodCall(node, model);
    rustName(node, model);
  }
}
