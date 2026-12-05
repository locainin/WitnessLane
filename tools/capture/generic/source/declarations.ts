// Finds supported declarations for generic instrumentation
// Creates resource identities for recognized C and Rust values
// Checks placement before adding recorder declarations

import type { Node as SyntaxNode } from "web-tree-sitter";
import { cDeclaratorPath, walk } from "../../../../src/server/parsers/common";
import { collectTypes } from "../../../../src/server/parsers/resource-rust-sites";
import { ResourceScope } from "../../../../src/server/parsers/resource-scope";
import { UnsupportedCapture } from "../../source-edits";
import { siteId, span, type GenericInput, type Planning } from "../model";
import { rustBindingNames } from "./scope";
import { overlapsCFunction } from "../probes/c";
import type { Span } from "./edits";

export class CHeaderPlacementError extends UnsupportedCapture {
  constructor() {
    super("C preprocessor directives prevent safe helper placement. Move feature definitions and includes before the first instrumented function.");
  }
}

function unsafeDirective(node: SyntaxNode): boolean {
  if (node.type === "preproc_if") {
    const condition = node.childForFieldName("condition");
    return condition?.type !== "number_literal" || !["0", "1"].includes(condition.text);
  }
  return /^preproc_(def|function_def|include|call|ifdef|elif|elifdef)$/.test(node.type);
}

function cName(node: SyntaxNode): SyntaxNode | null {
  return cDeclaratorPath(node.childForFieldName("declarator")).find((item) => item.type === "identifier") ?? null;
}

function staticU32(node: SyntaxNode): boolean {
  if (node.type !== "declaration" || node.parent?.type !== "translation_unit") return false;
  if (node.childForFieldName("type")?.text !== "uint32_t") return false;
  return node.namedChildren.some((child) => child.type === "storage_class_specifier" && child.text === "static");
}

function cValueKind(node: SyntaxNode, state: Planning): "atomic" | "scalar" | null {
  if (!staticU32(node)) return null;
  if (node.namedChildren.some((child) => child.type === "type_qualifier" && child.text === "volatile")) {
    state.diagnostics.push("Volatile shared values are left to the race detector");
    return null;
  }
  const atomic = node.namedChildren.some((child) => child.type === "type_qualifier" && child.text === "_Atomic");
  return atomic ? "atomic" : "scalar";
}

function cDeclarations(node: SyntaxNode, state: Planning): void {
  const kind = cValueKind(node, state);
  if (!kind) return;
  for (const declaration of node.childrenForFieldName("declarator")) {
    const name = declaration.type === "init_declarator" ? declaration.childForFieldName("declarator") : declaration;
    if (name?.type === "identifier") {
      state.resources.push({ id: siteId("c", "resource", name.startIndex), name: name.text, language: "c", kind, span: span(name) });
    }
  }
}

function rustStatic(node: SyntaxNode, state: Planning, types: ReturnType<typeof collectTypes>): void {
  if (node.type !== "static_item" || node.parent?.type !== "source_file") return;
  const type = node.childForFieldName("type");
  if (!type) return;
  const kind = type.text === "u32" && node.namedChildren.some((child) => child.type === "mutable_specifier")
    ? "scalar" : types.kind(type);
  if (kind !== "atomic" && kind !== "barrier" && kind !== "scalar") return;
  const name = node.childForFieldName("name");
  if (name) state.resources.push({ id: siteId("rust", "resource", name.startIndex), name: name.text, language: "rust", kind, span: span(name) });
}

function threadEntries(root: SyntaxNode): Set<string> {
  const names = new Set<string>();
  for (const node of walk(root)) {
    if (node.type !== "call_expression" || node.childForFieldName("function")?.text !== "pthread_create") continue;
    const callback = node.childForFieldName("arguments")?.namedChildren[2];
    if (callback?.type === "identifier") names.add(callback.text);
  }
  return names;
}

function threadGuard(state: Planning, name: string, id: string, host: GenericInput["host"], workers: Set<string>): string {
  if (state.language === "rust") {
    if (host !== "rust" || name !== "main") return "";
    return `let __witnesslane_thread_${id.replaceAll("-", "_")} = ::witness_runtime::Thread::start(c"${id}", ::witness_runtime::ThreadRole::Main);\n`;
  }
  const main = host === "c" && name === "main";
  if (!main && !workers.has(name)) return "";
  return `WITNESS_GENERIC_THREAD("${id}", ${main ? 1 : 0}, __witnesslane_thread_${id.replaceAll("-", "_")});\n`;
}

function functionScope(node: SyntaxNode, state: Planning, host: GenericInput["host"], workers: Set<string>, protectedC: readonly Span[]): void {
  const wanted = state.language === "c" ? "function_definition" : "function_item";
  if (node.type !== wanted) return;
  const name = state.language === "c" ? cName(node) : node.childForFieldName("name");
  const body = node.childForFieldName("body");
  if (!name || !body) return;
  // The sanitizer calls its options hook before the event recorder can run
  if (name.text === "__tsan_default_options") throw new Error("The sanitizer startup hook requires the unchanged source build");
  if (state.language === "c" && overlapsCFunction(protectedC, node.startIndex, node.endIndex)) return;

  const id = siteId(state.language, "function", node.startIndex);
  const callableId = siteId(state.language, "callable", node.startIndex);
  state.callables.push({ id: callableId, name: name.text, language: state.language, span: span(node) });
  state.sites.push({ id, language: state.language, label: name.text, callableId, resourceId: null, span: span(node) });
  const guard = state.language === "c"
    ? `WITNESS_GENERIC_SCOPE("${id}", __witnesslane_scope_${node.startIndex});\n`
    : `let __witnesslane_scope_${node.startIndex} = ::witness_runtime::Scope::enter(c"${id}");\n`;
  state.edits.push({ start: body.startIndex + 1, end: body.startIndex + 1, text: `\n${threadGuard(state, name.text, id, host, workers)}${guard}` });
}

function spawnCall(node: SyntaxNode): SyntaxNode | null {
  const args = node.parent;
  if (!args || args.type !== "arguments") return null;
  const spawn = args.parent;
  return spawn?.type === "call_expression" ? spawn : null;
}

function namespaceShadowed(node: SyntaxNode, name: string): boolean {
  for (const item of walk(node.tree.rootNode)) {
    if (["mod_item", "struct_item", "enum_item", "union_item", "type_item", "trait_item", "type_parameter"].includes(item.type) &&
        item.childForFieldName("name")?.text === name) return true;
    if (["use_as_clause", "extern_crate_declaration"].includes(item.type) && item.childForFieldName("alias")?.text === name) return true;
  }
  return false;
}

function threadImport(root: SyntaxNode): boolean {
  if (namespaceShadowed(root, "thread")) return false;
  for (const item of walk(root)) {
    const path = item.type === "use_declaration" ? item.childForFieldName("argument") : null;
    if (path?.type === "scoped_identifier" && path.childForFieldName("name")?.text === "thread" &&
        path.text !== "std::thread") return false;
  }
  return root.namedChildren.some((child) => child.type === "use_declaration" &&
    child.childForFieldName("argument")?.text === "std::thread");
}

function importedThread(node: SyntaxNode, imported: boolean): boolean {
  if (!imported) return false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    // A nested module may supply another binding for the same name
    if (parent.type === "mod_item") return false;
  }
  return true;
}

interface ThreadNames { standard: boolean; imported: boolean; scopes: Map<number, Set<string>> }

function standardThreadPath(path: string, suffix: string, imported: boolean): boolean {
  return path === `::std::thread::${suffix}` || path === `std::thread::${suffix}` ||
    (imported && path === `thread::${suffix}`);
}

function standardBuilder(method: SyntaxNode, imported: boolean): boolean {
  let receiver = method.childForFieldName("value");
  while (receiver?.type === "call_expression") {
    const functionNode = receiver.childForFieldName("function");
    const args = receiver.childForFieldName("arguments")?.namedChildren;
    if (functionNode?.type === "scoped_identifier") {
      return standardThreadPath(functionNode.text, "Builder::new", imported) && args?.length === 0;
    }
    // These methods retain the same standard builder without changing its type
    if (functionNode?.type !== "field_expression" || args?.length !== 1 ||
        !["name", "stack_size"].includes(functionNode.childForFieldName("field")?.text ?? "")) return false;
    receiver = functionNode.childForFieldName("value");
  }
  return false;
}

function scopeCall(node: SyntaxNode, imported: boolean): boolean {
  const outer = node.parent?.parent;
  if (!outer || outer.type !== "call_expression") return false;
  const path = outer.childForFieldName("function")?.text;
  return path !== undefined && standardThreadPath(path, "scope", imported);
}

function matchingScope(node: SyntaxNode, receiver: string, imported: boolean, names: ThreadNames): boolean {
  if (node.type !== "closure_expression" || !scopeCall(node, imported)) return false;
  const params = node.childForFieldName("parameters")?.namedChildren ?? [];
  if (params.length !== 1 || params[0]?.type !== "identifier" || params[0].text !== receiver) return false;
  let bindings = names.scopes.get(node.startIndex);
  if (!bindings) {
    bindings = new Set<string>();
    const body = node.childForFieldName("body");
    if (!body) return false;
    for (const item of walk(body)) for (const name of rustBindingNames(item)) bindings.add(name);
    names.scopes.set(node.startIndex, bindings);
  }
  return !bindings.has(receiver);
}

function scopedWorker(node: SyntaxNode, names: ThreadNames): boolean {
  const spawn = spawnCall(node);
  const method = spawn?.childForFieldName("function");
  const args = spawn?.childForFieldName("arguments")?.namedChildren;
  if (!method || !args) return false;
  const field = method.childForFieldName("field")?.text;
  const target = method.childForFieldName("value");
  if ((field !== "spawn" && field !== "spawn_scoped") || !names.standard) return false;
  const imported = importedThread(node, names.imported);
  let receiver: string | undefined;
  if (field === "spawn" && args.length === 1 && args[0]?.equals(node) && target?.type === "identifier") {
    receiver = target.text;
  } else if (field === "spawn_scoped" && args.length === 2 && args[1]?.equals(node) &&
    args[0]?.type === "identifier" && standardBuilder(method, imported)) {
    receiver = args[0].text;
  }
  if (!receiver) return false;
  let current: SyntaxNode | null = node.parent;
  while (current) {
    if (matchingScope(current, receiver, imported, names)) return true;
    current = current.parent;
  }
  return false;
}

function ordinaryWorker(node: SyntaxNode, names: ThreadNames): boolean {
  const spawn = spawnCall(node);
  const method = spawn?.childForFieldName("function");
  const args = spawn?.childForFieldName("arguments")?.namedChildren;
  if (!method || args?.length !== 1 || !args[0]?.equals(node)) return false;
  if (method.type !== "scoped_identifier" &&
      (method.type !== "field_expression" || method.childForFieldName("field")?.text !== "spawn")) return false;
  if (!names.standard) return false;
  const imported = importedThread(node, names.imported);
  if (method.type === "scoped_identifier") return standardThreadPath(method.text, "spawn", imported);
  return method.type === "field_expression" && method.childForFieldName("field")?.text === "spawn" &&
    standardBuilder(method, imported);
}

function threadClosure(node: SyntaxNode, state: Planning, names: ThreadNames): void {
  if (state.language !== "rust" || node.type !== "closure_expression" || (!scopedWorker(node, names) && !ordinaryWorker(node, names))) return;
  const body = node.childForFieldName("body");
  if (!body) return;
  const id = siteId("rust", "worker", node.startIndex);
  const callableId = siteId("rust", "callable", node.startIndex);
  state.callables.push({ id: callableId, name: "thread closure", language: "rust", span: span(node) });
  state.sites.push({ id, language: "rust", label: "thread closure", callableId, resourceId: null, span: span(node) });
  const guards = `let __witnesslane_thread_${node.startIndex} = ::witness_runtime::Thread::start(c"${id}", ::witness_runtime::ThreadRole::Worker);\n` +
    `let __witnesslane_scope_${node.startIndex} = ::witness_runtime::Scope::enter(c"${id}");\n`;
  if (body.type === "block") {
    state.edits.push({ start: body.startIndex + 1, end: body.startIndex + 1, text: `\n${guards}`, group: id });
  } else {
    state.edits.push({ start: body.startIndex, end: body.startIndex, text: `{ ${guards}`, order: -1, group: id });
    state.edits.push({ start: body.endIndex, end: body.endIndex, text: " }", order: 1, group: id });
  }
}

function recordPreprocessorName(node: SyntaxNode, state: Planning): void {
  if (node.type === "preproc_def" || node.type === "preproc_function_def") {
    const name = node.childForFieldName("name");
    if (name) state.macros.add(name.text);
  }
  if (node.type === "preproc_call" && node.childForFieldName("directive")?.text === "#undef") {
    const name = node.childForFieldName("argument")?.text.trim();
    if (name) state.macros.add(name);
  }
}

function declaration(node: SyntaxNode, state: Planning, host: GenericInput["host"], workers: Set<string>,
  types: ReturnType<typeof collectTypes> | null, threadNames: ThreadNames, protectedC: readonly Span[]): void {
  if (node.type === "identifier" && node.text.startsWith("__witnesslane_")) throw new Error("Reserved instrumentation identifier");
  recordPreprocessorName(node, state);
  if (state.language === "c") cDeclarations(node, state);
  else if (types) rustStatic(node, state, types);
  functionScope(node, state, host, workers, protectedC);
  threadClosure(node, state, threadNames);
}

export function cHeaderOffset(root: SyntaxNode, state: Planning): number | null {
  const first = state.callables[0]?.span.start;
  if (first === undefined) return null;
  const container = root.namedChildren.find((node) => node.startIndex <= first && node.endIndex > first);
  if (!container) return first;
  for (const node of walk(root)) {
    if (node.startIndex >= container.startIndex && unsafeDirective(node)) {
      throw new CHeaderPlacementError();
    }
  }
  return container.startIndex;
}

export function declarations(root: SyntaxNode, state: Planning, host: GenericInput["host"], protectedC: readonly Span[] = []): void {
  const workers = state.language === "c" ? threadEntries(root) : new Set<string>();
  state.standardAtomics = state.language === "c" && root.namedChildren.some((node) => node.type === "preproc_include" && node.childForFieldName("path")?.text === "<stdatomic.h>");
  const types = state.language === "rust" ? collectTypes(root, new ResourceScope("rust", [])) : null;
  const threadNames = { standard: state.language === "rust" && !namespaceShadowed(root, "std"),
    imported: state.language === "rust" && threadImport(root), scopes: new Map<number, Set<string>>() };
  for (const node of walk(root)) declaration(node, state, host, workers, types, threadNames, protectedC);
  if (state.language === "c" && state.callables.length) {
    const first = cHeaderOffset(root, state)!;
    state.edits.push({ start: first, end: first, text: '\n#include "witness-generic.h"\n' });
  }
}
