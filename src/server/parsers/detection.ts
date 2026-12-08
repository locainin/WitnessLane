// Finds possible C and Rust regions in an authored document
// Uses bounded token and syntax checks to assess candidates
// Keeps ambiguous regions separate from confirmed source units

import { Parser, type Language as Grammar, type Node as SyntaxNode } from "web-tree-sitter";
import type { Language, SourceRange } from "../../core/source/protocol";
import { SourceError } from "../../core/source/input";
import { parseC } from "./c";
import { range, walk, type ParsedLanguage } from "./common";
import { parseWithDeadline } from "./loader";
import { parseRust } from "./rust";

export const MAX_REGIONS = 12;
const MAX_ATTEMPTS = 24;
const MAX_BYTES = 1024 * 1024;
const MAX_TOKENS = 128;
const MAX_SYNTAX_DEPTH = 128;

export type Token = { type: "comment" | "string"; start: number; end: number };
export type Span = { start: number; end: number };
export type Observation = {
  language: Language;
  parsed: ParsedLanguage;
  strong: Span[];
  constructs: number;
  tokens: Token[];
  tokensTruncated: boolean;
  topMains: string[];
};

const C_ITEMS = new Set(["function_definition", "declaration", "type_definition", "struct_specifier", "union_specifier", "enum_specifier"]);
const RUST_ITEMS = new Set(["function_item", "foreign_mod_item", "use_declaration", "impl_item", "mod_item", "struct_item",
  "enum_item", "type_item", "const_item", "static_item", "trait_item", "macro_definition", "macro_invocation"]);

function meaningful(node: SyntaxNode, language: Language): boolean {
  return language === "c" ? C_ITEMS.has(node.type) || node.type.startsWith("preproc_") : RUST_ITEMS.has(node.type);
}

// A bare C type name may be an unknown typedef, so it is weaker evidence
function strongItem(node: SyntaxNode, language: Language, cTypes: Set<string>): boolean {
  if (language === "rust") return true;
  if (node.type !== "function_definition" && node.type !== "declaration") return true;
  const type = node.childForFieldName("type");
  return !!type && (type.type !== "type_identifier" || cTypes.has(type.text));
}

function tokenKind(node: SyntaxNode): Token["type"] | null {
  if (["comment", "line_comment", "block_comment"].includes(node.type)) return "comment";
  if (["string_literal", "raw_string_literal"].includes(node.type)) return "string";
  return null;
}

function rootMain(node: SyntaxNode, language: Language, mains: Map<number, string>): string | undefined {
  if (language === "c" && node.type !== "function_definition") return undefined;
  if (language === "rust" && node.type !== "function_item") return undefined;
  return mains.get(node.startIndex);
}

function grammarEvidence(root: SyntaxNode, language: Language, mains: Map<number, string>, topMains: string[]):
  Pick<Observation, "constructs" | "strong"> {
  let constructs = 0;
  const strong: Span[] = [];
  const cTypes = new Set(root.namedChildren.filter((node) => node.type === "type_definition")
    .flatMap((node) => node.childrenForFieldName("declarator"))
    .filter((node) => node.type === "type_identifier").map((node) => node.text));
  for (const node of root.namedChildren) {
    if (!meaningful(node, language)) continue;
    constructs++;
    if (!node.hasError && strongItem(node, language, cTypes)) strong.push({ start: node.startIndex, end: node.endIndex });
    const main = rootMain(node, language, mains);
    if (main) topMains.push(main);
  }
  return { constructs, strong };
}

function conditionalMain(node: SyntaxNode, mains: Map<number, string>, topMains: string[]): void {
  if (node.type !== "function_definition" || node.parent?.type === "translation_unit") return;
  let parent = node.parent;
  while (parent?.type.startsWith("preproc_")) parent = parent.parent;
  if (parent?.type !== "translation_unit") return;
  const main = mains.get(node.startIndex);
  if (main) topMains.push(main);
}

function collectTokens(root: SyntaxNode, language: Language, mains: Map<number, string>, topMains: string[]):
  Pick<Observation, "tokens" | "tokensTruncated"> {
  const tokens: Token[] = [];
  let coveredUntil = -1;
  let tokensTruncated = false;
  for (const node of walk(root)) {
    if (language === "c") conditionalMain(node, mains, topMains);
    const type = tokenKind(node);
    if (!type || node.startIndex < coveredUntil) continue;
    coveredUntil = node.endIndex;
    // Keep scanning for conditional entry points after the token list is full
    if (tokens.length === MAX_TOKENS) { tokensTruncated = true; continue; }
    tokens.push({ type, start: node.startIndex, end: node.endIndex });
  }
  return { tokens, tokensTruncated };
}

function summarize(root: SyntaxNode, language: Language, parsed: ParsedLanguage): Omit<Observation, "language" | "parsed"> {
  const mains = new Map(parsed.functions.filter((item) => item.name === "main" && item.kind === "definition")
    .map((item) => [item.range.start, item.id]));
  const topMains: string[] = [];
  const evidence = grammarEvidence(root, language, mains, topMains);
  const tokens = collectTokens(root, language, mains, topMains);
  return { ...evidence, ...tokens, topMains };
}

function depthWithinLimit(root: SyntaxNode): boolean {
  const stack: { node: SyntaxNode; depth: number }[] = [{ node: root, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_SYNTAX_DEPTH) return false;
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push({ node: child, depth: depth + 1 });
    }
  }
  return true;
}

function addMissingSyntax(root: SyntaxNode, language: Language, diagnostics: ParsedLanguage["diagnostics"]): void {
  if (!root.hasError) return;
  // Missing punctuation may be an unnamed node absent from named-child walks
  const stack = [root];
  while (stack.length && diagnostics.length < 50) {
    const node = stack.pop()!;
    if (!node.hasError) continue;
    if (node.isMissing && !diagnostics.some((item) => item.range?.start === node.startIndex && item.message.startsWith("Syntax is missing"))) {
      diagnostics.push({ language, message: `Syntax is missing ${node.type}`, range: range(node) });
    }
    for (let i = node.childCount - 1; i >= 0; i--) {
      const child = node.child(i);
      if (child && child.hasError) stack.push(child);
    }
  }
}

export class ParseBudget {
  readonly metrics = { attempts: 0, parsedBytes: 0 };
  limited = false;
  private readonly encoder = new TextEncoder();
  constructor(private readonly parser: Parser, private readonly grammars: Record<Language, Grammar>,
    private readonly source: string, private readonly deadline: number) {}

  private checkDeadline(): void {
    if (performance.now() >= this.deadline) throw new SourceError("PARSE_TIMEOUT", "Parser deadline exceeded");
  }

  private reserve(view: string): boolean {
    this.checkDeadline();
    const bytes = this.encoder.encode(view).length;
    if (this.metrics.attempts >= MAX_ATTEMPTS || this.metrics.parsedBytes + bytes > MAX_BYTES) {
      this.limited = true;
      return false;
    }
    this.metrics.attempts++;
    this.metrics.parsedBytes += bytes;
    return true;
  }

  parse(language: Language, view: string): Observation | null {
    if (!this.reserve(view)) return null;
    this.parser.setLanguage(this.grammars[language]);
    const tree = parseWithDeadline(this.parser, view, this.deadline);
    try {
      // Do not traverse or extract facts from arbitrarily deep syntax trees
      if (!depthWithinLimit(tree.rootNode)) {
        this.limited = true;
        return null;
      }
      const parsed = language === "c" ? parseC(tree.rootNode, this.source) : parseRust(tree.rootNode, this.source);
      addMissingSyntax(tree.rootNode, language, parsed.diagnostics);
      const evidence = summarize(tree.rootNode, language, parsed);
      this.checkDeadline();
      return { language, parsed, ...evidence };
    } finally {
      tree.delete();
    }
  }
}

function exclusiveStrong(left: Observation, right: Observation): boolean {
  let index = 0;
  let tokenIndex = 0;
  for (const span of left.strong) {
    // A complete parse can establish that foreign-looking syntax is inside text
    while (right.tokens[tokenIndex] && right.tokens[tokenIndex]!.end <= span.start) tokenIndex++;
    const token = right.tokens[tokenIndex];
    if (right.parsed.diagnostics.length === 0 && token &&
        token.start <= span.start && token.end >= span.end) continue;
    // Root-level spans are ordered and disjoint, so each span is visited once
    while (right.strong[index] && right.strong[index]!.end <= span.start) index++;
    if (!right.strong[index] || right.strong[index]!.start >= span.end) return true;
  }
  return false;
}

// Recovered prose alone is not evidence of a declaration or language
function viable(item: Observation): boolean {
  return item.constructs > 0 &&
    (item.strong.length > 0 || item.parsed.functions.length > 0 || item.parsed.diagnostics.length === 0);
}

export function chooseLanguage(c: Observation, rust: Observation): Observation | null {
  if (!viable(c)) return viable(rust) ? rust : null;
  if (!viable(rust)) return c;

  const cComplete = c.parsed.diagnostics.length === 0;
  const rustComplete = rust.parsed.diagnostics.length === 0;
  // Error recovery in two grammars cannot establish the language
  if (!cComplete && !rustComplete) return null;
  const cOnly = exclusiveStrong(c, rust);
  const rustOnly = exclusiveStrong(rust, c);
  // Separate C and Rust constructs need explicit source boundaries
  if (cOnly && rustOnly) return null;
  if (cComplete && !rustOnly && (!rustComplete || cOnly)) return c;
  if (rustComplete && !cOnly && (!cComplete || rustOnly)) return rust;
  return null;
}

// Masking keeps the same UTF-16 offsets and line breaks in every parse
export function viewOf(text: string, span: Span): string {
  if (span.start === 0 && span.end === text.length) return text;
  const masked = text.replace(/[^\n]/g, " ");
  return masked.slice(0, span.start) + text.slice(span.start, span.end) + masked.slice(span.end);
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  let pos = text.indexOf("\n");
  while (pos !== -1 && pos < offset) {
    line++;
    pos = text.indexOf("\n", pos + 1);
  }
  return line;
}

export function sourceRange(text: string, span: Span): SourceRange {
  const startLine = lineNumberAt(text, span.start);
  let endLine = startLine;
  let pos = text.indexOf("\n", span.start);
  while (pos !== -1 && pos < span.end) {
    endLine++;
    pos = text.indexOf("\n", pos + 1);
  }
  return { ...span, startLine, endLine };
}

type TokenContent = { span: Span; label: boolean };

function commentContent(value: string, token: Token): TokenContent | null {
  if (value.startsWith("//")) return { span: { start: token.start + 2, end: token.end }, label: false };
  if (!value.startsWith("/*") || !value.endsWith("*/")) return null;
  const open = /^\/\*[ \t]*(RUST|C)[ \t]*\n/.exec(value);
  const close = open && new RegExp(`\\n[ \\t]*END ${open[1]}[ \\t]*\\*\\/$`).exec(value);
  if (open && close) return { span: { start: token.start + open[0].length, end: token.start + close.index + 1 }, label: true };
  return { span: { start: token.start + 2, end: token.end - 2 }, label: false };
}

function stringContent(value: string, token: Token): TokenContent | null {
  const open = /^(?:u8|u|U|L|br|r|b)?(#{0,255})"/.exec(value);
  if (!open) return null;
  const close = `"${open[1]}`;
  if (!value.endsWith(close)) return null;
  // Escape decoding changes positions, so only raw or unescaped contents can be mapped exactly
  if (!/^(?:br|r)#{0,255}"/.test(value) && value.includes("\\")) return null;
  return { span: { start: token.start + open[0].length, end: token.end - close.length }, label: false };
}

export function tokenContent(text: string, token: Token): TokenContent | null {
  const value = text.slice(token.start, token.end);
  return token.type === "comment" ? commentContent(value, token) : stringContent(value, token);
}

// Only complete, standalone fenced blocks are treated as separate source units
export function fencedBlocks(text: string): { blocks: Span[]; incomplete: boolean } | null {
  const lines = text.split("\n");
  const blocks: Span[] = [];
  let bodyStart: number | null = null;
  let sawFence = false;
  let outsideText = false;
  let offset = 0;
  for (const line of lines) {
    if (bodyStart === null) {
      if (/^[ \t]*```(?:[ \t]*(?:c|rust))?[ \t]*$/i.test(line)) {
        sawFence = true;
        bodyStart = offset + line.length + 1;
      } else if (line.trim()) outsideText = true;
    } else if (/^[ \t]*```[ \t]*$/.test(line)) {
      blocks.push({ start: bodyStart, end: offset });
      bodyStart = null;
    }
    offset += line.length + 1;
  }
  if (!sawFence || outsideText) return null;
  return { blocks, incomplete: bodyStart !== null };
}
