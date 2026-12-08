// Selects C and Rust compilation units from an inspection
// Masks excluded text while keeping authored offsets stable
// Reports ambiguous or invalid source regions explicitly

import type { Inspection, SourceRegion } from "../source/protocol";

export type UnitRange = Readonly<{ start: number; end: number }>;
type Language = "c" | "rust";
export type CaptureUnits = Readonly<{
  host: Language;
  units: Readonly<Record<Language, string>>;
  unitRanges: Readonly<Record<Language, UnitRange | null>>;
}>;

export class CapturePlanError extends Error {
  constructor(message: string, readonly code = "UNSUPPORTED_SOURCE", readonly regions?: SourceRegion[]) {
    super(message);
  }
}

function entryHost(inspection: Inspection): Language {
  const host = inspection.detection.entryPoint.kind;
  if (host !== "c" && host !== "rust") throw new CapturePlanError("Capture needs one resolved C or Rust entry point.");
  return host;
}

function span(region: SourceRegion, text: string): UnitRange {
  const { start, end } = region.range;
  if (start < 0 || end <= start || end > text.length) throw new CapturePlanError("Source region has invalid boundaries.");
  return Object.freeze({ start, end });
}

// Keep canonical UTF-16 offsets and line breaks across compiler units
export function maskUnit(text: string, range: UnitRange): string {
  const masked = text.replace(/[^\n]/g, " ");
  return masked.slice(0, range.start) + text.slice(range.start, range.end) + masked.slice(range.end);
}

function regionDefinitions(inspection: Inspection, region: SourceRegion, language: Language): Set<string> {
  return new Set(inspection.functions.filter((item) => item.language === language && item.kind === "definition" &&
    item.range.start >= region.range.start && item.range.end <= region.range.end).map((item) => item.id));
}

function linked(inspection: Inspection, region: SourceRegion, host: Language, foreign: Language): boolean {
  const definitions = regionDefinitions(inspection, region, foreign);
  const declarations = new Set(inspection.functions.filter((item) => item.language === host && item.kind === "declaration").map((item) => item.id));
  return inspection.relationships.some((item) => item.kind === "symbol-match" && item.fromLanguage === host && item.toLanguage === foreign &&
    declarations.has(item.fromId) && item.toId !== null && definitions.has(item.toId));
}

function boundaryChoices(text: string, region: SourceRegion): SourceRegion[] {
  if (region.context !== "comment") return [region];
  const { start, end } = region.range;
  const firstEnd = text.indexOf("\n", start);
  const lastStart = text.lastIndexOf("\n", end - 1) + 1;
  if (firstEnd < start || firstEnd >= end || lastStart <= start) return [region];
  const looksLikeProse = (value: string) => value.trim() !== "" && /^[\p{L}\p{M}\p{N}_\s,.:!?-]+$/u.test(value);
  const trimmedStart = looksLikeProse(text.slice(start, firstEnd)) ? firstEnd + 1 : start;
  const trimmedEnd = looksLikeProse(text.slice(lastStart, end)) ? lastStart : end;
  if ((trimmedStart === start && trimmedEnd === end) || trimmedStart >= trimmedEnd) return [region];
  const range = { start: trimmedStart, end: trimmedEnd, startLine: text.slice(0, trimmedStart).split("\n").length,
    endLine: text.slice(0, trimmedEnd).split("\n").length };
  return [region, { ...region, id: `region:${region.language}:${range.start}:${range.end}`, range,
    evidence: "Proposed source excludes possible surrounding prose; confirm before compiling" }];
}

function foreignSource(inspection: Inspection, host: Language, selection?: string, extra: SourceRegion[] = []): SourceRegion | null {
  const language = host === "c" ? "rust" : "c";
  const candidates = [...inspection.regions.filter((item) => item.language === language &&
    (item.context === "comment" || item.context === "code-block" || item.context === "source")), ...extra];
  const choices = candidates.flatMap((region) => boundaryChoices(inspection.canonicalText, region));
  if (selection && selection !== "none" && !choices.some((region) => region.id === selection)) {
    throw new CapturePlanError("Selected region does not belong to this source revision.", "INVALID_SELECTION");
  }
  const singleUnlinked = candidates.length === 1 && !linked(inspection, candidates[0]!, host, language);
  if ((choices.length > 1 || extra.length > 0 || singleUnlinked) && !selection) {
    throw new CapturePlanError("Choose the foreign source region to compile.", "REGION_SELECTION_REQUIRED", choices);
  }
  if (selection === "none") return null;
  return selection ? choices.find((region) => region.id === selection) ?? null : choices[0] ?? null;
}

function hostSource(inspection: Inspection, host: Language): SourceRegion {
  const regions = inspection.regions.filter((item) => item.language === host && item.buildParticipation === "source" &&
    (item.context === "source" || item.context === "code-block"));
  if (regions.length !== 1) throw new CapturePlanError("Capture needs one unambiguous host source unit.");
  return regions[0]!;
}

export function changesCTokenBoundaries(source: string): boolean {
  return /\\[ \t\f\v]*\n|\?\?[=/'()!<>-]/.test(source);
}

export function sourceUnits(inspection: Inspection, selection?: string, extra: SourceRegion[] = []): CaptureUnits {
  // Compilers and parsers can disagree on where a bare carriage return ends a comment
  if (inspection.canonicalText.includes("\r")) throw new CapturePlanError("Capture needs line endings without a bare carriage return. Replace it with a newline.");
  const host = entryHost(inspection);
  const foreign = host === "c" ? "rust" : "c";
  const hostRange = span(hostSource(inspection, host), inspection.canonicalText);
  const foreignRegion = foreignSource(inspection, host, selection, extra);
  const foreignRange = foreignRegion ? span(foreignRegion, inspection.canonicalText) : null;
  const unitRanges = Object.freeze({ [host]: hostRange, [foreign]: foreignRange }) as Readonly<Record<Language, UnitRange | null>>;
  const units = Object.freeze({ [host]: maskUnit(inspection.canonicalText, hostRange),
    [foreign]: foreignRange ? maskUnit(inspection.canonicalText, foreignRange) : "" }) as Readonly<Record<Language, string>>;
  // C preprocessing can change token boundaries before the compiler sees them
  if (changesCTokenBoundaries(units.c)) {
    throw new CapturePlanError("Capture cannot map a C line splice or trigraph. Rewrite it without preprocessing-dependent token changes.");
  }
  return Object.freeze({ host, units, unitRanges });
}
