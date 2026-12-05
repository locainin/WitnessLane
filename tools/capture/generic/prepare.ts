// Prepares generic source probes for a capture plan
// Returns a detector-only form when source probes are unavailable
// Keeps the reason for missing instrumentation with the result

import { truncateText } from "../../../src/core/text";
import { instrumentGeneric } from "./instrument";
import type { CPreflight } from "../../../src/core/capture/c-preflight";
import type { GenericInput, GenericResult } from "./model";
import { applyEdits } from "./source/edits";
import { unchangedSourceMap } from "./source/edits";

export function sanitizerOnly(input: GenericInput, reason: string,
  attempted: GenericResult["metadata"]["siteMap"] = []): GenericResult {
  const sourceMaps: NonNullable<GenericResult["sourceMaps"]> = {};
  for (const language of ["c", "rust"] as const) {
    const unit = input.units[language];
    const map = unchangedSourceMap(unit, input.canonicalText, applyEdits(unit, []).copied);
    if (map) sourceMaps[language] = map;
  }
  const siteMap = attempted.flatMap((site): GenericResult["metadata"]["siteMap"] => {
    if ((!site.checkKind && !site.checkUnsupported) || !site.original) return [];
    return [{ id: site.id, label: site.label, language: site.language, ...site.original, original: site.original,
      callableId: null, resourceId: null, checkUnsupported: site.checkUnsupported ?? "probes-unavailable" }];
  });
  return { source: { c: input.units.c, rust: input.units.rust, original: input.canonicalText },
    metadata: { siteMap, callables: [], resources: [] }, capabilities: [], diagnostics: [reason],
    sourceMaps,
    locks: { sites: [], limitations: [], coverage: "partial", coverageAssumptions: ["No source-operation probes were installed"] } };
}

export async function prepareGeneric(input: GenericInput, mode: "full" | "compiler" = "full",
  cPreflight?: CPreflight): Promise<{ adapted: GenericResult; probeDiagnostic: string | null }> {
  try { return { adapted: await instrumentGeneric(input, mode, cPreflight), probeDiagnostic: null }; }
  catch (error) {
    // Probe support never selects a different specimen or executes on the host
    const detail = error instanceof Error ? error.message : "Source probe preparation failed";
    const reason = `Source probes unavailable: ${truncateText(detail.replace(/[\u0000-\u001f\u007f]/g, " "), 320)}`;
    return { adapted: sanitizerOnly(input, reason), probeDiagnostic: reason };
  }
}
