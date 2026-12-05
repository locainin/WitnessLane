// Defines data shared by generic source instrumentation
// Describes pending sites, resources, edits and generated units
// Keeps source planning separate from captured execution events

import type { Node as SyntaxNode } from "web-tree-sitter";
import type { TraceBundle } from "../../../src/core/trace";
import type { CaptureOptions } from "../../../src/core/capture/options";
import type { CopiedSpan, Edit, Span } from "./source/edits";
import type { LockPlan } from "./probes/locks";

export type Language = "c" | "rust";
export interface GenericInput {
  host: Language;
  canonicalText: string;
  units: Readonly<Record<Language, string>>;
  captureOptions?: Pick<CaptureOptions, "focus"> | undefined;
}
export interface PendingSite {
  id: string;
  language: Language;
  label: string;
  callableId: string | null;
  resourceId: string | null;
  checkKind?: TraceBundle["siteMap"][number]["checkKind"];
  checkEncoding?: TraceBundle["siteMap"][number]["checkEncoding"];
  checkUnsupported?: TraceBundle["siteMap"][number]["checkUnsupported"];
  span: Span;
}
export interface PendingCallable { id: string; name: string; language: Language; span: Span }
export interface PendingResource { id: string; name: string; language: Language; kind: "atomic" | "barrier" | "scalar"; span: Span }
export interface Planning {
  language: Language;
  text: string;
  edits: Edit[];
  sites: PendingSite[];
  callables: PendingCallable[];
  resources: PendingResource[];
  diagnostics: string[];
  bindings: Map<number, Set<string>>;
  macros: Set<string>;
  standardAtomics: boolean;
}
export interface GenericResult {
  source: { c: string; rust: string; original: string };
  metadata: { siteMap: TraceBundle["siteMap"]; callables: TraceBundle["callables"]; resources: TraceBundle["resources"] };
  capabilities: string[];
  diagnostics: string[];
  locks: Omit<LockPlan, "edits">;
  sourceMaps?: Partial<Record<Language, CopiedSpan[]>>;
  assertions?: { line: number; column: number; siteId: string }[];
}

export function span(node: SyntaxNode): Span { return { start: node.startIndex, end: node.endIndex }; }
export function siteId(language: Language, kind: string, start: number): string { return `g-${language === "rust" ? "r" : "c"}-${kind}-${start}`; }
