// Maps requested observation focus to compiler source lines
// Uses copied spans to connect authored and generated units
// Rejects focused lines that cannot be mapped reliably

import { lineAt, lineOffsets } from "../../../src/core/trace/location";
import { hasCLineRemap } from "../generic/source/edits";
import type { GenericResult, Language } from "../generic/model";

export type CompilerFocus =
  | { kind: "all" }
  | { kind: "atomic" }
  | { kind: "source-lines"; lines: Record<Language, number[]> };
type RequestedFocus = { kind: "atomic" } | { kind: "source-lines"; lines: readonly number[] };

// Compile-time locations refer to edited units, so map authored lines first
export function compilerFocus(adapted: GenericResult, focus?: RequestedFocus): CompilerFocus {
  if (!focus) return { kind: "all" };
  if (focus.kind === "atomic") return { kind: "atomic" };
  const original = adapted.source.original;
  const originalLines = lineOffsets(original);
  const selected: Record<Language, Set<number>> = { c: new Set(), rust: new Set() };
  if (adapted.source.c && hasCLineRemap(adapted.source.c)) throw new Error("Source-line focus requires C source without line remapping");
  for (const language of ["c", "rust"] as const) {
    if (adapted.source[language] && !adapted.sourceMaps?.[language]) {
      throw new Error("Source-line focus requires an exact source map");
    }
  }
  for (const line of focus.lines) {
    const start = originalLines[line - 1];
    if (!Number.isInteger(line) || line <= 0 || start === undefined) throw new Error("Source focus line is outside the authored source");
    const end = originalLines[line] ?? original.length;
    let mapped = false;
    for (const language of ["c", "rust"] as const) {
      const generatedLines = lineOffsets(adapted.source[language]);
      for (const span of adapted.sourceMaps?.[language] ?? []) {
        const first = Math.max(start, span.originalStart);
        const last = Math.min(end, span.originalStart + span.length);
        if (first >= last || !original.slice(first, last).trim()) continue;
        const generatedStart = span.generatedStart + first - span.originalStart;
        const generatedEnd = span.generatedStart + last - span.originalStart;
        for (let mappedLine = lineAt(generatedLines, generatedStart); mappedLine <= lineAt(generatedLines, generatedEnd - 1); mappedLine++) {
          selected[language].add(mappedLine);
        }
        mapped = true;
      }
    }
    if (!mapped) throw new Error(`Source focus line ${line} has no mapped code`);
  }
  return { kind: "source-lines", lines: {
    c: [...selected.c].sort((a, b) => a - b),
    rust: [...selected.rust].sort((a, b) => a - b),
  } };
}
