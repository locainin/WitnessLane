// Finds supported C resource declarations and accesses
// Uses declaration types and lexical scope to resolve names
// Returns source relationships for the inspection map

import type { Node as SyntaxNode } from "web-tree-sitter";
import type { AccessFact, FunctionFact } from "../../core/source/protocol";
import { cDeclaratorPath as declaratorPath, walk } from "./common";
import { accessKind, addValueAccess, enclosingScope, outerParentheses, ResourceScope } from "./resource-scope";

type TypeShadows = Map<number, Map<string, number>>;
type CContext = { headers: Set<string>; blocked: Set<string>; typeShadows: TypeShadows };
type COperation = { kind: AccessFact["kind"]; count: number; header: string; resource: "mutex" | "atomic" };
type CDeclaration = { scope: SyntaxNode; storage: "static" | "global"; typeKnown: boolean; ownerId: string | null;
  type: string; conditional: boolean };

const OPERATIONS: Record<string, COperation> = {
  pthread_mutex_lock: { kind: "lock", count: 1, header: "pthread.h", resource: "mutex" },
  atomic_load: { kind: "atomic-load", count: 1, header: "stdatomic.h", resource: "atomic" },
  atomic_load_explicit: { kind: "atomic-load", count: 2, header: "stdatomic.h", resource: "atomic" },
  atomic_store: { kind: "atomic-store", count: 2, header: "stdatomic.h", resource: "atomic" },
  atomic_store_explicit: { kind: "atomic-store", count: 3, header: "stdatomic.h", resource: "atomic" },
};

const BUILTIN_TYPES = new Set(["char", "int", "float", "double", "void", "_Bool", "bool"]);
const FIXED_WIDTH_TYPE = /^(?:u?int)(?:8|16|32|64)_t$/;

function declaredType(node: SyntaxNode, declarator: SyntaxNode): string {
  return node.namedChildren.filter((item) => item.endIndex <= declarator.startIndex &&
    item.type !== "storage_class_specifier" && item.type !== "comment").map((item) => item.text).join(" ");
}

function collectHeaders(root: SyntaxNode, model: ResourceScope): Set<string> {
  const headers = new Set<string>();
  for (const node of walk(root)) {
    if (node.type !== "preproc_include" || model.conditional(node)) continue;
    const name = /^<([^>]+)>$/.exec(node.childForFieldName("path")?.text ?? "")?.[1];
    if (name) headers.add(name);
  }
  return headers;
}

function isFileScope(node: SyntaxNode): boolean {
  return !enclosingScope(node, ["function_definition", "compound_statement"]);
}

function scalarType(type: SyntaxNode, headers: Set<string>): boolean {
  if (type.type === "sized_type_specifier" || type.type === "enum_specifier") return true;
  if (type.type !== "primitive_type") return false;
  if (BUILTIN_TYPES.has(type.text)) return type.text !== "void";
  return FIXED_WIDTH_TYPE.test(type.text) && headers.has("stdint.h");
}

function resourceKind(node: SyntaxNode, path: SyntaxNode[], headers: Set<string>): "scalar" | "atomic" | "mutex" | null {
  if (path.some((item) => ["pointer_declarator", "array_declarator", "function_declarator"].includes(item.type))) return null;
  const type = node.childForFieldName("type");
  if (headers.has("pthread.h") && type?.text === "pthread_mutex_t") return "mutex";
  if (!type || !scalarType(type, headers)) return null;
  return node.namedChildren.some((item) => item.type === "type_qualifier" && item.text === "_Atomic") ? "atomic" : "scalar";
}

function parameterOwner(node: SyntaxNode, owner: SyntaxNode, model: ResourceScope): FunctionFact | null {
  const functionDeclarator = node.parent?.parent;
  if (functionDeclarator?.type !== "function_declarator") return null;
  const functionName = declaratorPath(functionDeclarator.childForFieldName("declarator")).at(-1);
  return functionName?.type === "identifier" ? model.callable(`c:${owner.startIndex}:${functionName.startIndex}`) : null;
}

function collectParameter(node: SyntaxNode, model: ResourceScope): void {
  const owner = enclosingScope(node, ["declaration", "function_definition"]);
  const path = declaratorPath(node.childForFieldName("declarator"));
  const name = path.at(-1);
  if (!owner || name?.type !== "identifier") return;
  const functionFact = parameterOwner(node, owner, model);
  const pointer = path.some((item) => item.type === "pointer_declarator") &&
    !path.some((item) => item.type === "function_declarator");
  const resource = pointer && functionFact ? model.addResource(name, node, "pointer-parameter",
    node.text.slice(0, name.startIndex - node.startIndex).trim(), "parameter", functionFact.id) : null;
  if (owner.type === "function_definition") model.bind(owner, name, owner.startIndex, resource);
}

function supportedDeclaration(node: SyntaxNode, scope: SyntaxNode, storage: CDeclaration["storage"], owner: FunctionFact | null,
  context: CContext): boolean {
  if (storage !== "static" && !isFileScope(node)) return false;
  if (scope.type !== "translation_unit" && !owner) return false;
  const typeName = node.childForFieldName("type")?.text ?? "";
  return !context.blocked.has(typeName) && !typeIsShadowed(node, typeName, context.typeShadows);
}

function declarationInfo(node: SyntaxNode, model: ResourceScope, context: CContext): CDeclaration | null {
  const scope = enclosingScope(node, ["compound_statement", "for_statement", "translation_unit"]);
  if (!scope) return null;
  const storage = node.namedChildren.some((item) => item.type === "storage_class_specifier" && item.text === "static") ? "static" : "global";
  const declarators = node.childrenForFieldName("declarator");
  const local = scope.type !== "translation_unit";
  const owner = local ? model.owner(node) : null;
  return { scope, storage, ownerId: owner?.id ?? null,
    typeKnown: supportedDeclaration(node, scope, storage, owner, context),
    type: declarators[0] ? declaredType(node, declarators[0]) : "", conditional: model.conditional(node) };
}

function collectDeclarator(node: SyntaxNode, declarator: SyntaxNode, model: ResourceScope, context: CContext, info: CDeclaration): void {
  const path = declaratorPath(declarator);
  const name = path.at(-1);
  if (name?.type !== "identifier") return;
  const kind = info.typeKnown && !context.blocked.has(name.text) ? resourceKind(node, path, context.headers) : null;
  const resource = kind ? model.addResource(name, node, kind, info.type, info.storage, info.ownerId) : null;
  model.bind(info.scope, name, name.endIndex, resource, info.conditional);
}

function collectDeclaration(node: SyntaxNode, model: ResourceScope, context: CContext): void {
  const info = declarationInfo(node, model, context);
  if (!info) return;
  for (const declarator of node.childrenForFieldName("declarator")) collectDeclarator(node, declarator, model, context, info);
}

function collectTypeShadows(root: SyntaxNode): TypeShadows {
  const shadows: TypeShadows = new Map();
  for (const node of walk(root)) {
    if (node.type !== "type_definition") continue;
    const scope = enclosingScope(node, ["compound_statement", "for_statement", "translation_unit"]);
    if (!scope) continue;
    let names = shadows.get(scope.id);
    if (!names) { names = new Map(); shadows.set(scope.id, names); }
    for (const declarator of node.childrenForFieldName("declarator")) {
      const name = declaratorPath(declarator).at(-1);
      if (name && ["identifier", "type_identifier", "primitive_type"].includes(name.type) && !names.has(name.text)) names.set(name.text, name.endIndex);
    }
  }
  return shadows;
}

function typeIsShadowed(node: SyntaxNode, name: string, shadows: TypeShadows): boolean {
  for (let scope: SyntaxNode | null = node; scope; scope = scope.parent) {
    const position = shadows.get(scope.id)?.get(name);
    if (position !== undefined && position <= node.startIndex) return true;
  }
  return false;
}

function undefName(node: SyntaxNode): string | null {
  return node.childForFieldName("directive")?.text === "#undef" ? node.childForFieldName("argument")?.text.trim() || null : null;
}

function macroName(node: SyntaxNode): string | null {
  if (["preproc_def", "preproc_function_def"].includes(node.type)) return node.childForFieldName("name")?.text ?? null;
  return node.type === "preproc_call" ? undefName(node) : null;
}

function blockedName(node: SyntaxNode): string | null {
  const macro = macroName(node);
  if (macro) return macro;
  if (node.type !== "function_definition") return null;
  const name = declaratorPath(node.childForFieldName("declarator")).at(-1);
  return name?.type === "identifier" ? name.text : null;
}

function blockedNames(root: SyntaxNode): Set<string> {
  const blocked = new Set<string>();
  for (const node of walk(root)) {
    const name = blockedName(node);
    if (name) blocked.add(name);
  }
  return blocked;
}

function operation(node: SyntaxNode, model: ResourceScope, context: CContext): COperation | null {
  const callee = node.childForFieldName("function");
  if (callee?.type !== "identifier" || context.blocked.has(callee.text) || model.isBound(callee)) return null;
  const found = OPERATIONS[callee.text];
  return found && context.headers.has(found.header) ? found : null;
}

function addressObject(argument: SyntaxNode | undefined): SyntaxNode | null {
  const object = argument?.type === "pointer_expression" && argument.childForFieldName("operator")?.text === "&"
    ? argument.childForFieldName("argument") : null;
  return object?.type === "identifier" ? object : null;
}

function callResource(node: SyntaxNode, signature: COperation, model: ResourceScope) {
  const args = node.childForFieldName("arguments")?.namedChildren ?? [];
  if (args.length !== signature.count) return null;
  const object = addressObject(args[0]);
  return object ? model.resolve(object) : null;
}

function modeledCall(node: SyntaxNode, model: ResourceScope, context: CContext): void {
  if (node.type !== "call_expression" || unevaluated(node)) return;
  const signature = operation(node, model, context);
  if (!signature) return;
  const owner = model.owner(node);
  const resource = callResource(node, signature, model);
  if (!owner || !resource || resource.kind !== signature.resource) return;
  model.addAccess(resource, owner, node, signature.kind);
}

function unevaluated(node: SyntaxNode): boolean {
  for (let child = node, ancestor = node.parent; ancestor && ancestor.type !== "function_definition"; child = ancestor, ancestor = ancestor.parent) {
    if (ancestor.type === "sizeof_expression" || ancestor.type === "alignof_expression") return true;
    if (ancestor.type === "generic_expression" && ancestor.namedChildren[0]?.equals(child)) return true;
  }
  return false;
}

function addressOfPointer(parent: SyntaxNode): boolean {
  let use = parent.parent;
  while (use?.type === "parenthesized_expression") use = use.parent;
  return use?.type === "pointer_expression" && use.childForFieldName("operator")?.text === "&";
}

function pointerUse(node: SyntaxNode, parent: SyntaxNode, owner: FunctionFact, model: ResourceScope): void {
  const operator = parent.childForFieldName("operator")?.text;
  if (operator === "&") { model.addAddress(parent, node); return; }
  if (operator !== "*" || addressOfPointer(parent)) return;
  const resource = model.resolve(node);
  if (resource?.kind === "pointer-parameter") {
    const access = accessKind(parent);
    model.addAccess(resource, owner, access.site, access.kind);
  }
}

function valueName(node: SyntaxNode, parent: SyntaxNode): boolean {
  if (["field_expression", "sizeof_expression"].includes(parent.type) || parent.type.startsWith("preproc_")) return false;
  return parent.type !== "call_expression" || !parent.childForFieldName("function")?.equals(node);
}

function sourceName(node: SyntaxNode, model: ResourceScope, macros: Set<string>): boolean {
  return node.type === "identifier" && !model.declarationNames.has(node.id) && !macros.has(node.text) && !unevaluated(node);
}

function cName(node: SyntaxNode, model: ResourceScope, macros: Set<string>): void {
  if (!sourceName(node, model, macros)) return;
  const owner = model.owner(node);
  const parent = outerParentheses(node).parent;
  if (!owner || !parent) return;
  if (parent.type === "pointer_expression") { pointerUse(node, parent, owner, model); return; }
  if (!valueName(node, parent)) return;
  addValueAccess(node, owner, model, true);
}

export function collectCSites(root: SyntaxNode, model: ResourceScope): void {
  const context: CContext = { headers: collectHeaders(root, model), blocked: blockedNames(root), typeShadows: collectTypeShadows(root) };
  for (const node of walk(root)) {
    if (node.type === "parameter_declaration") collectParameter(node, model);
    else if (node.type === "declaration") collectDeclaration(node, model, context);
  }
  for (const node of walk(root)) {
    modeledCall(node, model, context);
    cName(node, model, context.blocked);
  }
}
