// Atomic and barrier probe planning

import type { Node as SyntaxNode } from "web-tree-sitter";
import { walk } from "../../../../src/server/parsers/common";
import type { PendingResource, Planning } from "../model";
import { isShadowed, observation, opaqueCArgument } from "../source/scope";

function mark(node: SyntaxNode, state: Planning, resource: PendingResource, kind: "read" | "write", implicitOrder = false): string {
  return observation(node, state, `${kind}atomic${implicitOrder ? "seq" : ""}`, `atomic ${kind}`, resource.id);
}

function cResource(node: SyntaxNode, state: Planning): PendingResource | undefined {
  const pointer = node.childForFieldName("arguments")?.namedChildren[0];
  if (pointer?.type !== "pointer_expression" || !pointer.text.startsWith("&")) return undefined;
  const argument = pointer.childForFieldName("argument");
  if (argument?.type !== "identifier") return undefined;
  return state.resources.find((resource) => resource.kind === "atomic" && resource.name === argument.text);
}

function cStore(node: SyntaxNode, state: Planning, resource: PendingResource, args: SyntaxNode[]): void {
  if (args.length !== 2) return;
  const fn = node.childForFieldName("function")!;
  const argumentsNode = node.childForFieldName("arguments")!;
  const id = mark(node, state, resource, "write", true);
  state.edits.push({ start: fn.startIndex, end: fn.endIndex, text: "witness_generic_store_u32" });
  state.edits.push({ start: argumentsNode.endIndex - 1, end: argumentsNode.endIndex - 1, text: `, "${id}"`, order: 2 });
}

function cLoad(node: SyntaxNode, state: Planning, resource: PendingResource, implicitOrder: boolean): void {
  const id = mark(node, state, resource, "read", implicitOrder);
  state.edits.push({ start: node.startIndex, end: node.startIndex, text: "witness_generic_read_u32_at(" });
  state.edits.push({ start: node.endIndex, end: node.endIndex, text: `, &${resource.name}, "${id}")` });
}

function cAtomicName(node: SyntaxNode): string | null {
  const name = node.childForFieldName("function")?.text;
  return name === "atomic_load" || name === "atomic_load_explicit" || name === "atomic_store" ? name : null;
}

function cTarget(node: SyntaxNode, state: Planning): { name: string; resource: PendingResource } | null {
  const name = cAtomicName(node);
  if (!name) return null;
  if (!state.standardAtomics) { state.diagnostics.push("An unresolved C atomic operation is not observed"); return null; }
  if (state.macros.has(name)) { state.diagnostics.push(`Redefined atomic macro ${name} is not observed`); return null; }
  if (opaqueCArgument(node, state)) return null;
  const resource = cResource(node, state);
  if (!resource) return null;
  if (isShadowed(node, state, resource.name)) { state.diagnostics.push(`Atomic ${resource.name} is shadowed; its access was not mapped`); return null; }
  return { name, resource };
}

function cAtomic(node: SyntaxNode, state: Planning): void {
  const target = cTarget(node, state);
  if (!target) return;
  const args = node.childForFieldName("arguments")?.namedChildren ?? [];
  if (target.name === "atomic_store") cStore(node, state, target.resource, args);
  else cLoad(node, state, target.resource, target.name === "atomic_load");
}

function rustResource(node: SyntaxNode, state: Planning): { resource: PendingResource; method: string } | null {
  const functionNode = node.childForFieldName("function");
  if (functionNode?.type !== "field_expression") return null;
  const receiver = functionNode.childForFieldName("value");
  const method = functionNode.childForFieldName("field");
  if (receiver?.type !== "identifier" || !method) return null;
  const resource = state.resources.find((item) => item.kind === "atomic" && item.name === receiver.text);
  return resource ? { resource, method: method.text } : null;
}

function rustLoad(node: SyntaxNode, state: Planning, resource: PendingResource): void {
  const id = mark(node, state, resource, "read");
  const variable = `__witnesslane_value_${node.startIndex}`;
  state.edits.push({ start: node.startIndex, end: node.startIndex, text: `{ let ${variable} = ` });
  state.edits.push({ start: node.endIndex, end: node.endIndex, text: `; ::witness_runtime::read_at(c"${id}", ${variable}, ${resource.name}.as_ptr()); ${variable} }` });
}

function rustStore(node: SyntaxNode, state: Planning, resource: PendingResource): void {
  const id = mark(node, state, resource, "write");
  const variable = `__witnesslane_value_${node.startIndex}`;
  const ordering = `__witnesslane_order_${node.startIndex}`;
  const fn = node.childForFieldName("function")!;
  const receiver = fn.childForFieldName("value")!.text;
  const replacement = `(|${variable}: u32, ${ordering}| { ${receiver}.store(${variable}, ${ordering}); ::witness_runtime::write_at(c"${id}", ${variable}, ${receiver}.as_ptr()); })`;
  state.edits.push({ start: fn.startIndex, end: fn.endIndex, text: replacement });
}

function rustTarget(node: SyntaxNode, state: Planning): { resource: PendingResource; method: string } | null {
  const target = rustResource(node, state);
  if (!target || (target.method !== "load" && target.method !== "store")) return null;
  if (isShadowed(node, state, target.resource.name)) { state.diagnostics.push(`Atomic ${target.resource.name} is shadowed; its access was not mapped`); return null; }
  return target;
}

function rustAtomic(node: SyntaxNode, state: Planning): void {
  const target = rustTarget(node, state);
  if (!target) return;
  const args = node.childForFieldName("arguments")?.namedChildren ?? [];
  if (target.method === "load" && args.length === 1) rustLoad(node, state, target.resource);
  else if (target.method === "store" && args.length === 2) rustStore(node, state, target.resource);
}

export function atomicProbes(root: SyntaxNode, state: Planning, selectedLines?: ReadonlySet<number>): void {
  for (const node of walk(root)) {
    if (node.type !== "call_expression") continue;
    if (selectedLines && !selectedLines.has(node.startPosition.row + 1)) continue;
    if (state.language === "c") cAtomic(node, state);
    else rustAtomic(node, state);
  }
}

function waitMethod(node: SyntaxNode): SyntaxNode | null {
  if (node.type !== "call_expression") return null;
  const fn = node.childForFieldName("function");
  if (fn?.type !== "field_expression" || fn.childForFieldName("field")?.text !== "wait") return null;
  return fn;
}

function waitReceiver(node: SyntaxNode): SyntaxNode | null {
  const fn = waitMethod(node);
  if (!fn) return null;
  const receiver = fn.childForFieldName("value");
  if (receiver?.type !== "identifier" || node.childForFieldName("arguments")?.namedChildren.length !== 0) return null;
  return receiver;
}

function barrierTarget(node: SyntaxNode, state: Planning): PendingResource | null {
  const receiver = waitReceiver(node);
  if (!receiver) return null;
  const resource = state.resources.find((item) => item.kind === "barrier" && item.name === receiver.text);
  if (!resource) return null;
  if (isShadowed(node, state, resource.name)) { state.diagnostics.push(`Barrier ${resource.name} is shadowed; its wait was not mapped`); return null; }
  return resource;
}

function barrierWait(node: SyntaxNode, state: Planning): void {
  const resource = barrierTarget(node, state);
  if (!resource) return;
  const id = observation(node, state, "barrier", "barrier wait", resource.id);
  const result = `__witnesslane_barrier_${node.startIndex}`;
  state.edits.push({ start: node.startIndex, end: node.startIndex, text: `{ ::witness_runtime::barrier_arrive(c"${id}", 0); let ${result} = ` });
  state.edits.push({ start: node.endIndex, end: node.endIndex, text: `; ::witness_runtime::barrier_leave(c"${id}", 0); ${result} }` });
}

export function barrierProbes(root: SyntaxNode, state: Planning): void {
  if (state.language !== "rust") return;
  for (const node of walk(root)) barrierWait(node, state);
  if (state.sites.some((site) => site.label === "barrier wait")) {
    state.diagnostics.push("Barrier arrival and leave are observed; generation and causal relations are not established");
  }
}
