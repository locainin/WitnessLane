// Tracks resource bindings within parsed source scopes
// Resolves names near each access and classifies access kinds
// Preserves source ranges for resource and operation facts

import type { Node as SyntaxNode } from "web-tree-sitter";
import type { AccessFact, FunctionFact, Language, ResourceFact } from "../../core/source/protocol";
import { truncateText } from "../../core/text";
import { itemAttributes } from "./rust-attributes";
import { MAX_ACCESSES, MAX_ADDRESSES, MAX_RESOURCES, range } from "./common";

const MAX_LABEL = 512;

type Binding = { position: number; resource: ResourceFact | null; conditional: boolean };
type Bindings = { items: Binding[]; firstConditional: number };

function moduleScope(node: SyntaxNode): boolean {
  return node.type === "declaration_list" || node.type === "source_file";
}

export class ResourceScope {
  readonly resources: ResourceFact[] = [];
  readonly accesses: AccessFact[] = [];
  readonly addressBindings: { argumentStart: number; resourceId: string }[] = [];
  readonly declarationNames = new Set<number>();
  truncated = false;
  private readonly bindings = new Map<number, Map<string, Bindings>>();
  private readonly callableEnds = new Map<number, FunctionFact[]>();
  private readonly callables = new Map<string, FunctionFact>();

  constructor(readonly language: Language, functions: FunctionFact[]) {
    for (const fact of functions) {
      this.callables.set(fact.id, fact);
      if (fact.kind === "declaration") continue;
      const atEnd = this.callableEnds.get(fact.range.end) ?? [];
      atEnd.push(fact);
      this.callableEnds.set(fact.range.end, atEnd);
    }
  }

  callable(id: string): FunctionFact | null {
    return this.callables.get(id) ?? null;
  }

  // A missing inner callable must never be replaced by its enclosing function
  owner(node: SyntaxNode): FunctionFact | null {
    for (let item: SyntaxNode | null = node; item; item = item.parent) {
      if (item.type === "async_block" || item.type === "macro_invocation") return null;
      if (!["function_definition", "function_item", "closure_expression"].includes(item.type)) continue;
      return this.matchOwner(item);
    }
    return null;
  }

  private matchOwner(node: SyntaxNode): FunctionFact | null {
    let nearest: FunctionFact | null = null;
    for (const fact of this.callableEnds.get(node.endIndex) ?? []) {
      const matches = node.type === "closure_expression" ? fact.kind === "closure" && fact.range.start === node.startIndex
        : fact.kind === "definition" && fact.range.start <= node.startIndex;
      if (matches && (!nearest || fact.range.start > nearest.range.start)) nearest = fact;
    }
    return nearest;
  }

  addResource(name: SyntaxNode, declaration: SyntaxNode, kind: ResourceFact["kind"], declaredType: string,
    storage: ResourceFact["storage"], ownerId: string | null): ResourceFact | null {
    this.declarationNames.add(name.id);
    if (this.resources.length >= MAX_RESOURCES) { this.truncated = true; return null; }
    const fact: ResourceFact = {
      id: `resource:${this.language}:${name.startIndex}`, language: this.language, name: truncateText(name.text, MAX_LABEL),
      kind, declaredType: truncateText(declaredType, MAX_LABEL), storage, ownerId, range: range(declaration),
      conditional: this.conditional(declaration),
    };
    this.resources.push(fact);
    return fact;
  }

  bind(scope: SyntaxNode, name: SyntaxNode, position: number, resource: ResourceFact | null, conditional = false): void {
    this.declarationNames.add(name.id);
    let names = this.bindings.get(scope.id);
    if (!names) { names = new Map(); this.bindings.set(scope.id, names); }
    const bindings = names.get(name.text) ?? { items: [], firstConditional: Number.POSITIVE_INFINITY };
    const at = upperBound(bindings.items, position);
    bindings.items.splice(at, 0, { position, resource, conditional });
    if (conditional) bindings.firstConditional = Math.min(bindings.firstConditional, position);
    names.set(name.text, bindings);
  }

  private *visibleScopes(node: SyntaxNode): Generator<SyntaxNode> {
    let nestedFunction = false;
    let functionsSeen = 0;
    for (let scope: SyntaxNode | null = node; scope; scope = scope.parent) {
      if (nestedFunction && moduleScope(scope)) nestedFunction = false;
      if (this.language === "rust" && scope.type === "function_item") {
        functionsSeen++;
        nestedFunction ||= functionsSeen > 1;
      }
      if (!nestedFunction) yield scope;
      if (this.language === "rust" && scope.type === "mod_item") break;
    }
  }

  private binding(node: SyntaxNode): Binding | null {
    for (const scope of this.visibleScopes(node)) {
      const found = this.visibleBinding(scope, node);
      if (found) return found;
    }
    return null;
  }

  private visibleBinding(scope: SyntaxNode, node: SyntaxNode): Binding | null {
    const atScope = this.bindings.get(scope.id)?.get(node.text);
    if (!atScope) return null;
    const count = upperBound(atScope.items, node.startIndex);
    if (!count) return null;
    // Conditional or duplicate declarations cannot establish one binding
    if (atScope.firstConditional <= node.startIndex || (this.language === "c" && count > 1)) {
      return { position: node.startIndex, resource: null, conditional: true };
    }
    return atScope.items[count - 1]!;
  }

  resolve(node: SyntaxNode): ResourceFact | null {
    return this.binding(node)?.resource ?? null;
  }

  isBound(node: SyntaxNode): boolean {
    return this.binding(node) !== null;
  }

  addAccess(resource: ResourceFact, owner: FunctionFact, node: SyntaxNode, kind: AccessFact["kind"]): void {
    if (this.accesses.length >= MAX_ACCESSES) { this.truncated = true; return; }
    this.accesses.push({
      id: `access:${this.language}:${node.startIndex}:${node.endIndex}:${kind}`, language: this.language,
      resourceId: resource.id, callerId: owner.id, kind, range: range(node),
      conditional: resource.conditional || this.conditional(node),
    });
  }

  addAddress(argument: SyntaxNode, name: SyntaxNode): void {
    if (!this.owner(argument) || !["argument_list", "arguments"].includes(argument.parent?.type ?? "")) return;
    const resource = this.resolve(name);
    if (!resource) return;
    if (this.addressBindings.length >= MAX_ADDRESSES) { this.truncated = true; return; }
    this.addressBindings.push({ argumentStart: argument.startIndex, resourceId: resource.id });
  }

  conditional(node: SyntaxNode): boolean {
    for (let item: SyntaxNode | null = node; item; item = item.parent) {
      if (this.language === "c" && /^preproc_(if|ifdef|elif|else)/.test(item.type)) return true;
      if (this.language === "c" && item.type === "generic_expression") return true;
      if (this.language === "rust" && itemAttributes(item).some((attr) => attr.name === "cfg" || attr.name === "cfg_attr")) return true;
    }
    return false;
  }
}

function upperBound(bindings: Binding[], position: number): number {
  let start = 0;
  let end = bindings.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (bindings[middle]!.position <= position) start = middle + 1;
    else end = middle;
  }
  return start;
}

export function enclosingScope(node: SyntaxNode, types: readonly string[]): SyntaxNode | null {
  for (let item = node.parent; item; item = item.parent) if (types.includes(item.type)) return item;
  return null;
}

export function outerParentheses(node: SyntaxNode): SyntaxNode {
  let target = node;
  while (target.parent?.type === "parenthesized_expression") target = target.parent;
  return target;
}

export function accessKind(node: SyntaxNode): { kind: "read" | "write" | "read-write"; site: SyntaxNode } {
  // Parentheses preserve the lvalue role without changing the source site
  const target = outerParentheses(node);
  const parent = target.parent;
  if (parent?.type === "update_expression") return { kind: "read-write", site: parent };
  if (!parent?.childForFieldName("left")?.equals(target)) return { kind: "read", site: node };
  if (parent.type === "assignment_expression") {
    return { kind: assignmentKind(parent), site: node };
  }
  if (parent.type === "compound_assignment_expr") return { kind: "read-write", site: node };
  return { kind: "read", site: node };
}

function assignmentKind(node: SyntaxNode): "write" | "read-write" {
  // Rust represents plain assignment without a named operator field
  const operator = node.childForFieldName("operator")?.text ?? "=";
  return operator === "=" ? "write" : "read-write";
}

export function addValueAccess(node: SyntaxNode, owner: FunctionFact, model: ResourceScope, includeAtomic = false): void {
  const resource = model.resolve(node);
  if (!resource || (resource.kind !== "scalar" && !(includeAtomic && resource.kind === "atomic"))) return;
  const access = accessKind(node);
  model.addAccess(resource, owner, access.site, access.kind);
}
