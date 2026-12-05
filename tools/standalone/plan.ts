// Creates a capture plan from one authored source document
// Finds supported language units and resolves selected regions
// Keeps source, input settings and run identities together

import { Parser } from "web-tree-sitter";
import { CapturePlanError, CapturePlanSchema, createCapturePlan, type SourceCapturePlan } from "../../src/core/capture";
import type { SourceFacts, SourceRegion } from "../../src/core/source/protocol";
import { canonicalize, SourceError } from "../../src/core/source/input";
import { sha256 } from "../../src/core/trace";
import { targetEnvHelp, TargetEnvSchema } from "../../src/core/capture/target-env";
import { CaptureOptionsSchema } from "../../src/core/capture/options";
import { parseSource } from "../../src/server/parsers";
import { ParseBudget, viewOf } from "../../src/server/parsers/detection";
import { loadLanguages } from "../../src/server/parsers/loader";

type Language = "c" | "rust";
export interface PlanRequest {
  source: string;
  runId: string;
  inspectionId: string;
  selection?: string;
  targetEnv?: unknown;
  captureOptions?: unknown;
}

export type PlanResult =
  | { ok: true; plan: SourceCapturePlan }
  | { ok: false; code: "REGION_SELECTION_REQUIRED"; message: string; regions: SourceRegion[]; allowNone: true }
  | { ok: false; code: string; message: string };

function failure(code: string, message: string): PlanResult {
  return { ok: false, code, message };
}

async function uncertainRegions(text: string, facts: SourceFacts, language: Language, deadline: number): Promise<SourceRegion[]> {
  const pending = facts.regions.filter((region) => region.language === "unresolved" && region.context === "comment");
  if (!pending.length) return [];
  const parser = new Parser();
  const budget = new ParseBudget(parser, await loadLanguages(), text, deadline);
  const candidates: SourceRegion[] = [];
  try {
    for (const region of pending) {
      const view = viewOf(text, region.range);
      const bytes = new TextEncoder().encode(view).length;
      if (facts.detection.metrics.attempts + budget.metrics.attempts >= 24 ||
          facts.detection.metrics.parsedBytes + budget.metrics.parsedBytes + bytes > 1024 * 1024) {
        throw new SourceError("INSPECTION_LIMIT", "Source-region detection reached its limit; reduce the input");
      }
      const parsed = budget.parse(language, view);
      if (!parsed || budget.limited) throw new SourceError("INSPECTION_LIMIT", "Source-region detection reached its limit; reduce the input");
      if (!parsed.parsed.functions.length && !parsed.strong.length) continue;
      candidates.push({ ...region, id: `region:${language}:${region.range.start}:${region.range.end}`,
        language, status: "candidate", evidence: "Foreign syntax has uncertain boundaries; select it before compiling" });
    }
    return candidates;
  } finally {
    parser.delete();
  }
}

export async function planSource(request: PlanRequest): Promise<PlanResult> {
  try {
    const targetEnv = TargetEnvSchema.safeParse(request.targetEnv === undefined ? [] : request.targetEnv);
    if (!targetEnv.success) return failure("INVALID_TARGET_ENV", targetEnvHelp);
    const options = CaptureOptionsSchema.safeParse(request.captureOptions === undefined ? {} : request.captureOptions);
    if (!options.success) return failure("INVALID_CAPTURE_OPTIONS", "Invalid capture deadline, archive quota, or focus.");
    const deadline = performance.now() + 2000;
    const canonicalText = canonicalize(request.source);
    if (performance.now() >= deadline) throw new SourceError("PARSE_TIMEOUT", "Parser deadline exceeded");
    if (canonicalText.includes("\r")) return failure("UNSUPPORTED_SOURCE", "Replace bare carriage returns with newlines");
    const facts = await parseSource(canonicalText, deadline);
    if (facts.limitations.some((item) => item.startsWith("Region, parser attempt,"))) {
      return failure("INSPECTION_LIMIT", "Source-region detection reached its limit; reduce the input");
    }
    const host = facts.detection.entryPoint.kind;
    if (host !== "c" && host !== "rust") {
      return failure("ENTRY_POINT_UNRESOLVED", "Source needs one identifiable C or Rust entry point");
    }
    const foreign: Language = host === "c" ? "rust" : "c";
    const uncertain = await uncertainRegions(canonicalText, facts, foreign, deadline);
    const inspection = { ...facts, id: request.inspectionId, provenance: "source" as const,
      submittedText: request.source, canonicalText, sourceHash: await sha256(canonicalText) };
    const plan = CapturePlanSchema.parse(createCapturePlan(inspection, request.runId, request.selection, uncertain, targetEnv.data,
      request.captureOptions === undefined ? undefined : options.data));
    if (performance.now() >= deadline) throw new SourceError("PARSE_TIMEOUT", "Parser deadline exceeded");
    return { ok: true, plan };
  } catch (error) {
    if (error instanceof SourceError) return failure(error.code, error.message);
    if (error instanceof CapturePlanError) {
      if (error.code === "REGION_SELECTION_REQUIRED" && error.regions) {
        return { ok: false, code: "REGION_SELECTION_REQUIRED", message: error.message, regions: error.regions, allowNone: true };
      }
      return failure(error.code, error.message);
    }
    return failure("INVALID_SOURCE", error instanceof Error ? error.message : "Could not plan source");
  }
}
