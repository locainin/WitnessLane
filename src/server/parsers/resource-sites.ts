// Collects resource sites from either supported language
// Runs the matching language-specific extraction logic
// Returns declarations and accesses for the shared source map

import type { Node as SyntaxNode } from "web-tree-sitter";
import type { AccessFact, FunctionFact, Language, ResourceFact } from "../../core/source/protocol";
import { collectCSites } from "./resource-c-sites";
import { collectRustSites } from "./resource-rust-sites";
import { ResourceScope } from "./resource-scope";

export function extractResourceSites(root: SyntaxNode, language: Language, functions: FunctionFact[]): {
  resources: ResourceFact[];
  accesses: AccessFact[];
  addressBindings: { argumentStart: number; resourceId: string }[];
  truncated: boolean;
} {
  const model = new ResourceScope(language, functions);
  if (language === "c") collectCSites(root, model);
  else collectRustSites(root, model);
  return { resources: model.resources, accesses: model.accesses, addressBindings: model.addressBindings, truncated: model.truncated };
}
