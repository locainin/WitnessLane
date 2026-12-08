// Defines capture settings and resource metadata
// Validates deadline, archive and observation focus bounds
// Keeps recorded resource values tied to the capture

import { z } from "zod";
import { maxBuildEvidenceBytes, maxBuildEvidenceEntries } from "./build-evidence";

const maxCaptureDeadlineMs = 60_000;
export const maxCaptureArchiveBytes = 256 * 1024 * 1024;

export const ObservationProfileSchema = z.enum(["observe", "observe-tsan"]);
export type ObservationProfile = z.infer<typeof ObservationProfileSchema>;

const sourceLines = z.array(z.number().int().min(1).max(2000)).min(1).max(128)
  .refine((lines) => new Set(lines).size === lines.length)
  .transform((lines) => lines.sort((a, b) => a - b));
const focus = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("atomic") }),
  z.strictObject({ kind: z.literal("source-lines"), lines: sourceLines }),
]);

const sourceOffset = z.number().int().min(0).max(65_536);
const propertyBinding = z.strictObject({
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  start: sourceOffset,
  end: sourceOffset,
}).refine(({ start, end }) => start < end);
type PropertyBinding = z.infer<typeof propertyBinding>;

export function selectedPropertySpan(text: string, binding: PropertyBinding): { start: number; end: number } {
  let { start, end } = binding;
  while (start < end && /\s/.test(text[start]!)) start++;
  while (start < end && /\s/.test(text[end - 1]!)) end--;
  if (start < end && text[end - 1] === ";") {
    end--;
    while (start < end && /\s/.test(text[end - 1]!)) end--;
  }
  return { start, end };
}

export function propertyMatchesSource(binding: PropertyBinding, source: { sha256: string; text: string }): boolean {
  if (binding.sourceHash !== source.sha256 || binding.end > source.text.length) return false;
  const { start, end } = selectedPropertySpan(source.text, binding);
  return start < end;
}

export const CaptureOptionsSchema = z.strictObject({
  profile: ObservationProfileSchema.optional(),
  deadlineMs: z.number().int().min(1000).max(maxCaptureDeadlineMs).optional(),
  archiveBytes: z.number().int().min(0).max(maxCaptureArchiveBytes).optional(),
  focus: focus.optional(),
});
export type CaptureOptions = z.infer<typeof CaptureOptionsSchema>;

// Historical capture metadata remains valid on import
export const RecordedCaptureOptionsSchema = CaptureOptionsSchema.extend({ property: propertyBinding.optional() });
export type RecordedCaptureOptions = z.infer<typeof RecordedCaptureOptionsSchema>;

export function captureOptionsKey(options?: CaptureOptions): string {
  return JSON.stringify(CaptureOptionsSchema.parse(options ?? {}));
}

const bytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const CaptureResourcesSchema = z.strictObject({
  memoryAvailableBytes: bytes.nullable(),
  storageAvailableBytes: bytes.nullable(),
  archiveBudgetBytes: z.number().int().min(0).max(maxCaptureArchiveBytes),
  archive: z.strictObject({ bytes: z.number().int().min(0).max(maxCaptureArchiveBytes),
    truncated: z.boolean(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  buildEvidenceBudgetBytes: z.number().int().min(1).max(maxBuildEvidenceBytes).optional(),
  buildEvidence: z.strictObject({ bytes: z.number().int().min(0).max(maxBuildEvidenceBytes),
    entries: z.number().int().min(0).max(maxBuildEvidenceEntries), truncated: z.boolean(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), manifest: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).optional(),
}).refine((resources) => (resources.archive === undefined || resources.archive.bytes <= resources.archiveBudgetBytes) &&
  (resources.buildEvidence === undefined || (resources.buildEvidenceBudgetBytes !== undefined &&
    resources.buildEvidence.bytes <= resources.buildEvidenceBudgetBytes && (resources.buildEvidence.truncated || resources.buildEvidence.manifest !== null))));
export type CaptureResources = z.infer<typeof CaptureResourcesSchema>;
