// Examines C declarations around synchronization calls
// Tracks macros, shadowing and includes that make calls uncertain
// Identifies unambiguous static default mutexes

import type { Node as SyntaxNode } from "web-tree-sitter";
import { cDeclaratorPath, walk } from "../../../../src/server/parsers/common";

export interface CCallContext {
  functions: Map<string, number[]>;
  macros: Map<string, number[]>;
  includes: number[];
  shadowed: Set<string>;
}

function rememberCPosition(items: Map<string, number[]>, name: string, position: number): void {
  const positions = items.get(name) ?? [];
  positions.push(position);
  items.set(name, positions);
}

function rememberCFunction(declarator: SyntaxNode, context: CCallContext): void {
  const path = cDeclaratorPath(declarator);
  const name = path.at(-1);
  if (name?.type !== "identifier" || path.at(-2)?.type !== "function_declarator") return;
  rememberCPosition(context.functions, name.text, declarator.endIndex);
}

function collectCFunctions(node: SyntaxNode, context: CCallContext): void {
  if (node.parent?.type !== "translation_unit") return;
  if (node.type === "function_definition") {
    const declarator = node.childForFieldName("declarator");
    if (declarator) rememberCFunction(declarator, context);
  } else if (node.type === "declaration") {
    for (const declarator of node.childrenForFieldName("declarator")) rememberCFunction(declarator, context);
  }
}

function rememberCBinding(node: SyntaxNode, declarator: SyntaxNode, context: CCallContext): void {
  const path = cDeclaratorPath(declarator);
  const name = path.at(-1);
  if (name?.type !== "identifier") return;
  if (node.type === "parameter_declaration" || path.at(-2)?.type !== "function_declarator") context.shadowed.add(name.text);
}

function collectCBindings(node: SyntaxNode, context: CCallContext): void {
  if (node.type !== "declaration" && node.type !== "parameter_declaration") return;
  for (const declarator of node.childrenForFieldName("declarator")) rememberCBinding(node, declarator, context);
}

export function cCallContext(root: SyntaxNode): CCallContext {
  const context: CCallContext = { functions: new Map(), macros: new Map(), includes: [], shadowed: new Set() };
  // Later includes and macros can replace a known declaration
  for (const node of walk(root)) {
    if (node.type === "preproc_include") context.includes.push(node.startIndex);
    const macro = cMacroName(node);
    if (macro) rememberCPosition(context.macros, macro, node.startIndex);
    collectCFunctions(node, context);
    collectCBindings(node, context);
  }
  return context;
}

function knownCFunction(call: SyntaxNode, context: CCallContext): boolean {
  const fn = call.childForFieldName("function");
  if (fn?.type !== "identifier") return false;
  if (context.shadowed.has(fn.text)) return false;
  if (context.macros.get(fn.text)?.some((position) => position < call.startIndex)) return false;
  // Only declarations that remain visible at this call are trusted
  const declaration = context.functions.get(fn.text)?.findLast((position) => position <= call.startIndex);
  if (declaration === undefined) return false;
  return !context.includes.some((position) => position > declaration && position < call.startIndex);
}

export function hasOpaqueCArguments(node: SyntaxNode, context: CCallContext): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type !== "argument_list") continue;
    const call = parent.parent;
    if (call?.type === "call_expression" && !knownCFunction(call, context)) return true;
  }
  return false;
}

function cMacroName(node: SyntaxNode): string | undefined {
  if (!["preproc_def", "preproc_function_def"].includes(node.type)) return undefined;
  return node.childForFieldName("name")?.text;
}

function isDefaultArrayInitializer(value: SyntaxNode | null): boolean {
  if (value?.type !== "initializer_list") return false;
  const elements = value.namedChildren;
  return elements.length > 0 && elements.every((element) => element.text === "PTHREAD_MUTEX_INITIALIZER");
}

function isDefaultDeclaration(node: SyntaxNode, declaration: SyntaxNode): boolean {
  if (node.parent?.type !== "translation_unit" || node.childForFieldName("type")?.text !== "pthread_mutex_t" ||
      !node.namedChildren.some((part) => part.type === "storage_class_specifier" && part.text === "static") ||
      declaration.type !== "init_declarator") return false;
  const target = declaration.childForFieldName("declarator");
  const value = declaration.childForFieldName("value");
  if (target?.type === "identifier") return value?.text === "PTHREAD_MUTEX_INITIALIZER";
  return target?.type === "array_declarator" && target.childForFieldName("declarator")?.type === "identifier" &&
    isDefaultArrayInitializer(value);
}

function collectCDeclarations(node: SyntaxNode, candidates: Set<string>, counts: Map<string, number>): void {
  if (node.type !== "declaration" && node.type !== "parameter_declaration") return;
  for (const declaration of node.childrenForFieldName("declarator")) {
    const name = cDeclaratorPath(declaration).find((part) => part.type === "identifier");
    if (!name) continue;
    counts.set(name.text, (counts.get(name.text) ?? 0) + 1);
    if (isDefaultDeclaration(node, declaration)) candidates.add(name.text);
  }
}

export function defaultMutexes(root: SyntaxNode): Set<string> {
  const candidates = new Set<string>();
  const macros = new Set<string>();
  const counts = new Map<string, number>();
  for (const node of walk(root)) {
    const name = cMacroName(node);
    if (name === "PTHREAD_MUTEX_INITIALIZER") return new Set();
    if (name) macros.add(name);
    collectCDeclarations(node, candidates, counts);
  }
  // A reused or macro-defined name cannot identify a single static mutex
  return new Set([...candidates].filter((name) => counts.get(name) === 1 && !macros.has(name)));
}

