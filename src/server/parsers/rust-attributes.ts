// Reads Rust linkage and attribute syntax from parsed nodes
// Decodes supported literal names and foreign signatures
// Leaves ambiguous attribute expressions unresolved

import type { Node as SyntaxNode } from "web-tree-sitter";

export function isForeignSignature(node: SyntaxNode): boolean {
  return node.type === "function_signature_item" && node.parent?.type === "declaration_list" &&
    node.parent.parent?.type === "foreign_mod_item";
}

const treeTexts = new WeakMap<object, string>();
const treeAttributes = new WeakMap<object, Map<number, Attribute[]>>();

function rootText(node: SyntaxNode): string {
  const tree = node.tree as object;
  let text = treeTexts.get(tree);
  if (text === undefined) {
    text = node.tree.rootNode.text;
    treeTexts.set(tree, text);
  }
  return text;
}

function previousNonComment(node: SyntaxNode): SyntaxNode | null {
  const text = rootText(node);
  let cursor = node.startIndex;
  let previous = node.previousNamedSibling;
  while (previous && (previous.type === "line_comment" || previous.type === "block_comment")) {
    if (!/^\s*$/.test(text.slice(previous.endIndex, cursor))) return null;
    cursor = previous.startIndex;
    previous = previous.previousNamedSibling;
  }
  return previous && /^\s*$/.test(text.slice(previous.endIndex, cursor)) ? previous : null;
}

// The pinned grammar recovers Rust 2024's safe modifier as a sibling error
export function recoveredSafe(node: SyntaxNode): SyntaxNode | null {
  if (!isForeignSignature(node)) return null;
  const previous = previousNonComment(node);
  return previous?.type === "ERROR" && previous.text === "safe" ? previous : null;
}

type Attribute = { name: string; value: string | null };

function unicodeEscape(content: string, index: number): { value: string; end: number } | null {
  if (content[index + 1] !== "{") return null;
  const close = content.indexOf("}", index + 2);
  const hex = close < 0 ? "" : content.slice(index + 2, close).replace(/_/g, "");
  if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return null;
  const point = Number.parseInt(hex, 16);
  if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return null;
  return { value: String.fromCodePoint(point), end: close };
}

function escapeSequence(content: string, index: number): { value: string; end: number } | null {
  const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", "0": "\0", "\\": "\\", '"': '"', "'": "'" };
  const escape = content[index];
  if (escape && simple[escape] !== undefined) return { value: simple[escape], end: index };
  if (escape === "x") {
    const hex = content.slice(index + 1, index + 3);
    if (!/^[0-7][0-9a-fA-F]$/.test(hex)) return null;
    return { value: String.fromCharCode(Number.parseInt(hex, 16)), end: index + 2 };
  }
  return escape === "u" ? unicodeEscape(content, index) : null;
}

function cookedLiteral(content: string): string | null {
  let value = "";
  for (let index = 0; index < content.length; index++) {
    const char = content[index]!;
    if (char !== "\\") { value += char; continue; }
    const parsed = escapeSequence(content, index + 1);
    if (!parsed) return null;
    value += parsed.value;
    index = parsed.end;
  }
  return value;
}

export function literal(node: SyntaxNode | null): string | null {
  if (!node) return null;
  if (node.type === "raw_string_literal") {
    const raw = /^r(#{0,255})"([\s\S]*)"\1$/.exec(node.text);
    return raw ? raw[2]! : null;
  }
  return node.type === "string_literal" ? cookedLiteral(node.text.slice(1, -1)) : null;
}

function unsafeValue(tree: SyntaxNode, name: SyntaxNode): Attribute | null {
  const children = tree.namedChildren;
  const tail = (start: number, end: number) => tree.text.slice(start - tree.startIndex, end - tree.startIndex).trim();
  if (tail(tree.startIndex + 1, name.startIndex) !== "") return null;
  if (name.text === "no_mangle") {
    return children.length === 1 && tail(name.endIndex, tree.endIndex - 1) === "" ? { name: name.text, value: null } : null;
  }
  const value = children[1];
  if (children.length !== 2 || !value || tail(name.endIndex, value.startIndex) !== "=" ||
      tail(value.endIndex, tree.endIndex - 1) !== "") return { name: name.text, value: null };
  return { name: name.text, value: literal(value) };
}

function unsafeAttribute(inner: SyntaxNode): Attribute | null {
  const tree = inner.namedChildren.find((child) => child.type === "token_tree");
  const name = tree?.namedChildren[0];
  return tree && name?.type === "identifier" ? unsafeValue(tree, name) : null;
}

function attribute(item: SyntaxNode): Attribute | null {
  const inner = item.namedChildren.find((child) => child.type === "attribute");
  const key = inner?.namedChildren[0];
  if (!inner || key?.type !== "identifier") return null;
  if (key.text === "unsafe") return unsafeAttribute(inner);
  if (key.text === "no_mangle" && inner.namedChildren.length !== 1) return null;
  return { name: key.text, value: literal(inner.childForFieldName("value")) };
}

export function itemAttributes(node: SyntaxNode): Attribute[] {
  const tree = node.tree as object;
  let cache = treeAttributes.get(tree);
  const existing = cache?.get(node.id);
  if (existing) return existing;
  const result: Attribute[] = [];
  let previous = recoveredSafe(node)?.previousNamedSibling ?? node.previousNamedSibling;
  while (previous) {
    if (previous.type === "attribute_item") {
      const value = attribute(previous);
      if (value) result.unshift(value);
    } else if (previous.type !== "line_comment" && previous.type !== "block_comment") break;
    previous = previous.previousNamedSibling;
  }
  if (!cache) {
    cache = new Map();
    treeAttributes.set(tree, cache);
  }
  cache.set(node.id, result);
  return result;
}
