// Source location preservation, Rust const/worker guards, and self-include checks

import type { Node as SyntaxNode } from "web-tree-sitter";
import { walk } from "../../../../src/server/parsers/common";
import { type Span, applyEdits, type Edit } from "./edits";
import { lineAt, lineOffsets } from "../../../../src/core/trace/location";
import type { PendingSite } from "../model";
import { codeMatches, UnsupportedCapture } from "../../source-edits";

export function rustConstRanges(root: SyntaxNode): Span[] {
  const ranges: Span[] = [];
  for (const node of walk(root)) {
    let protectedNode: SyntaxNode | null = null;
    if (node.type === "function_item" && node.namedChildren.some((child) =>
      child.type === "function_modifiers" && child.children.some((part) => part.type === "const"))) {
      protectedNode = node;
    } else if (node.type === "const_item" || node.type === "static_item" || node.type === "enum_variant" || node.type === "const_parameter") {
      protectedNode = node.childForFieldName("value");
    } else if (node.type === "const_block") {
      protectedNode = node.childForFieldName("body");
    } else if (node.type === "array_type" || node.type === "array_expression") {
      protectedNode = node.childForFieldName("length");
    } else if (node.type === "type_arguments") {
      for (const argument of node.namedChildren) {
        if (argument.type === "block") ranges.push({ start: argument.startIndex, end: argument.endIndex });
      }
    }
    if (protectedNode) ranges.push({ start: protectedNode.startIndex, end: protectedNode.endIndex });
  }
  return ranges;
}

export function insideConst(ranges: readonly Span[], start: number, end: number): boolean {
  return ranges.some((range) => start >= range.start && start < range.end && end <= range.end);
}

const locationMacro = /\b(?:line|column)\s*!\s*[([{]|\b(?:line|column)\s+as\s+/;
const callerTracking = /\b(?:caller|location|set_hook|take_hook|update_hook)\s*(?:\(|as\b)|\btrack_caller\b/;
const callerMethod = /(?:^|::|\.)(?:unwrap|unwrap_err|expect|expect_err)$/;

function position(text: string, lines: readonly number[], offset: number): [number, number] {
  const line = lineAt(lines, offset);
  return [line, [...text.slice(lines[line - 1], offset)].length];
}

export function preserveRustLocations(root: SyntaxNode, source: string, authored: string, edits: readonly Edit[], strictColumns: boolean):
  { edits: Edit[]; columnsChanged: boolean } | null {
  // Newlines in generated probes would move every later source line
  const compact = edits.map((edit) => ({ ...edit,
    text: edit.start === source.length ? edit.text : edit.text.replaceAll("\n", " ") }));
  const generated = applyEdits(source, compact);
  const originalLines = lineOffsets(source);
  const authoredLines = lineOffsets(authored);
  const generatedLines = lineOffsets(generated.text);
  const positions = new Set<number>();
  const sensitive = new Set<number>();
  const trackCallers = callerTracking.test(source);
  const trackMacros = locationMacro.test(source);
  for (const node of walk(root)) {
    if (node.type !== "call_expression" && node.type !== "macro_invocation") continue;
    positions.add(node.startIndex);
    if (trackCallers || (trackMacros && node.type === "macro_invocation")) sensitive.add(node.startIndex);
    if (node.type === "call_expression") {
      const callee = node.childForFieldName("function");
      const name = callee?.text.match(callerMethod)?.[0]?.replace(/^.*(?:\.|::)/, "");
      if (callee && name) {
        const offset = callee.endIndex - name.length;
        positions.add(offset);
        sensitive.add(offset);
      }
    }
  }
  for (const match of source.matchAll(/\b(?:r#)?[A-Za-z_][A-Za-z_0-9]*\s*!\s*[([{]/g)) {
    positions.add(match.index);
    if (trackCallers || trackMacros) sensitive.add(match.index);
  }
  let columnsChanged = false;
  for (const offset of positions) {
    const [line, column] = position(source, originalLines, offset);
    const [authoredLine, authoredColumn] = position(authored, authoredLines, offset);
    if ((line !== authoredLine || column !== authoredColumn) && strictColumns && sensitive.has(offset)) {
      throw new Error("Rust source locations cannot be preserved after masking");
    }
    columnsChanged ||= column !== authoredColumn || line !== authoredLine;
  }
  for (const offset of positions) {
    let mapped: number;
    try { mapped = generated.map({ start: offset, end: offset }).start; }
    catch { return null; }
    const [line, column] = position(source, originalLines, offset);
    const [newLine, newColumn] = position(generated.text, generatedLines, mapped);
    if (line !== newLine || (strictColumns && sensitive.has(offset) && column !== newColumn)) return null;
    columnsChanged ||= column !== newColumn;
  }
  return { edits: compact, columnsChanged };
}

function outerCall(worker: SyntaxNode): SyntaxNode | null {
  const start = worker.parent?.parent;
  if (!start || start.type !== "call_expression") return null;
  let current: SyntaxNode = start;
  for (;;) {
    const field: SyntaxNode | null = current.parent;
    const call: SyntaxNode | null = field?.parent ?? null;
    if (!field || field.type !== "field_expression" || !field.childForFieldName("value")?.equals(current) ||
        !call || call.type !== "call_expression" || !call.childForFieldName("function")?.equals(field)) return current;
    current = call;
  }
}

function macro(name: string, id: string, scoped: boolean, moving: boolean): string {
  const guards = `let __witnesslane_thread = ::witness_runtime::Thread::start(c"${id}", ::witness_runtime::ThreadRole::Worker); ` +
    `let __witnesslane_scope = ::witness_runtime::Scope::enter(c"${id}"); `;
  const capture = scoped ? "$s:expr, " : "";
  const argument = scoped ? "$s, " : "";
  const ownership = moving ? "move " : "";
  return `\nmacro_rules! ${name} { (@s [$($p:tt)*] $method:ident(${capture}${ownership}|| $b:expr $(,)?) $($r:tt)*) => { ` +
    `$($p)* $method(${argument}${ownership}|| { ${guards} $b }) $($r)* }; ` +
    `(@s [$($p:tt)*] $t:tt $($r:tt)*) => { ${name}!(@s [$($p)* $t] $($r)*) }; ` +
    `($($t:tt)*) => { ${name}!(@s [] $($t)*) }; } use ${name};\n`;
}

export function rustWorkerLocationEdits(root: SyntaxNode, source: string, edits: readonly Edit[], sites: readonly PendingSite[]): Edit[] | null {
  if (/#\s*!?\s*\[\s*(?:recursion_limit|cfg|cfg_attr)\b/.test(source)) return null;
  const workers = sites.filter((site) => site.label === "thread closure");
  if (!workers.length) return null;
  const byStart = new Map(workers.map((site) => [site.span.start, site]));
  const groups = new Set(workers.map((site) => site.id));
  const remaining = edits.filter((edit) => !edit.group || !groups.has(edit.group));
  const names = [..."abcdefghijklmnopqrstuvwxyz"].filter((name) => !new RegExp(`\\b${name}\\b`).test(source));
  const literals = [...walk(root)].filter((node) => node.type.includes("string") || node.type.includes("comment"));
  const lines = new Set<number>();
  const result = [...remaining];
  let definitions = "";
  let count = 0;
  for (const node of walk(root)) {
    const site = node.type === "closure_expression" ? byStart.get(node.startIndex) : undefined;
    if (!site) continue;
    for (let parent = node.parent; parent; parent = parent.parent) if (parent.type === "mod_item") return null;
    const body = node.childForFieldName("body");
    const spawn = node.parent?.parent;
    const expression = outerCall(node);
    const name = names[count++];
    if (!body || !spawn || !expression || !name || !/^\s*(?:move\s*)?\|\|\s*$/.test(source.slice(node.startIndex, body.startIndex)) ||
        remaining.some((edit) => edit.start >= expression.startIndex && edit.start <= expression.endIndex &&
          !(edit.end <= node.startIndex && edit.text.length === edit.end - edit.start &&
            !edit.text.includes("\n") && /^\s*__wl_sp_\d+$/.test(edit.text)))) return null;
    let complexity = 0;
    for (const item of walk(expression)) {
      if (++complexity > 80) return null;
      if (item.type === "call_expression" && !item.equals(spawn) &&
          item.childForFieldName("arguments")?.namedChildren.some((argument) => argument.type === "closure_expression")) return null;
    }
    const line = source.lastIndexOf("\n", expression.startIndex - 1) + 1;
    if (lines.has(line) || source.slice(line, line + 3) !== "   " ||
        literals.some((literal) => literal.startIndex < line + 3 && literal.endIndex > line)) return null;
    lines.add(line);
    result.push({ start: line, end: line + 3, text: "" },
      { start: expression.startIndex, end: expression.startIndex, text: `${name}!(` },
      { start: expression.endIndex, end: expression.endIndex, text: ")" });
    definitions += macro(name, site.id, node.parent?.namedChildren.length === 2,
      /^\s*move\b/.test(source.slice(node.startIndex, body.startIndex)));
  }
  if (count !== workers.length) return null;
  result.push({ start: source.length, end: source.length, text: definitions });
  return result;
}

function lastName(text: string): string {
  return (text.split("::").at(-1) ?? "").replace(/^r#/, "");
}

function literalArgument(node: SyntaxNode | undefined): boolean {
  const args = node?.namedChildren.filter((child) => child.type !== "line_comment" && child.type !== "block_comment") ?? [];
  return args.length === 1 && ["string_literal", "raw_string_literal"].includes(args[0]!.type);
}

export function rejectRustSelfInclude(root: SyntaxNode): void {
  const files = new Set(["file"]);
  const includes = new Set(["include", "include_str", "include_bytes"]);
  const aliases: { original: string; alias: string }[] = [];
  const macros: { name: string; literal: boolean }[] = [];
  const bare = new Set<string>();
  let localMacro = false;
  for (const node of walk(root)) {
    if (node.type === "macro_definition") localMacro = true;
    if (node.type === "use_as_clause") {
      const original = node.childForFieldName("path");
      const alias = node.childForFieldName("alias");
      if (original && alias) aliases.push({ original: lastName(original.text), alias: lastName(alias.text) });
    }
    if (node.type === "macro_invocation") {
      const macro = node.childForFieldName("macro");
      if (macro) macros.push({ name: lastName(macro.text), literal: literalArgument(node.namedChildren.find((child) => child.type === "token_tree")) });
    }
    if (node.type !== "token_tree" && node.type !== "token_tree_pattern") continue;
    const children = node.children;
    for (let index = 0; index < children.length; index++) {
      const child = children[index]!;
      if (child.type !== "identifier") continue;
      const name = lastName(child.text);
      if (children[index + 1]?.type === "!") {
        macros.push({ name, literal: literalArgument(children[index + 2]) });
      } else bare.add(name);
    }
  }
  // Follow renamed imports before checking direct and locally expanded macros
  let changed = true;
  while (changed) {
    changed = false;
    for (const { original, alias } of aliases) {
      if (files.has(original) && !files.has(alias)) { files.add(alias); changed = true; }
      if (includes.has(original) && !includes.has(alias)) { includes.add(alias); changed = true; }
    }
  }
  const filename = macros.some((macro) => files.has(macro.name)) || (localMacro && [...files].some((name) => bare.has(name)));
  const indirectInclude = macros.some((macro) => includes.has(macro.name) && !macro.literal) ||
    (localMacro && [...includes].some((name) => bare.has(name)));
  if (filename && indirectInclude) {
    throw new UnsupportedCapture("Cannot freeze Rust source when a filename macro may feed an include; replace the self-include with fixed data");
  }
}

export function rejectCSelfInclude(root: SyntaxNode): void {
  let filename = false;
  let indirectInclude = false;
  for (const node of walk(root)) {
    if (node.type === "identifier" && node.text === "__FILE__") filename = true;
    if (node.type === "preproc_arg" && codeMatches(node.text, "__FILE__").some((offset) =>
      !/[A-Za-z_0-9]/.test(node.text[offset - 1] ?? "") && !/[A-Za-z_0-9]/.test(node.text[offset + 8] ?? ""))) {
      filename = true;
    }
    if (node.type === "preproc_include") {
      const path = node.childForFieldName("path");
      if (path && path.type !== "system_lib_string" && path.type !== "string_literal") indirectInclude = true;
    }
  }
  if (filename && indirectInclude) {
    throw new UnsupportedCapture("Cannot freeze C source when __FILE__ may feed a nonliteral include; replace the self-include with fixed data");
  }
}
