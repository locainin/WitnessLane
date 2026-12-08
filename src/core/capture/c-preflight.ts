// Defines the portable, bounded C compiler preflight receipt
// Keeps the selected C unit tied to its original document

import { z } from "zod";
import { utf8ByteLength } from "../trace/primitives";
import { maskUnit } from "./units";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const symbol = z.string().max(512).regex(/^[A-Za-z_.$][A-Za-z0-9_.$]*$/);
const range = z.strictObject({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() });
const functionRange = range.extend({ symbol });
const filenameDigests = z.strictObject({ originalSha256: digest, logicalSha256: digest });
export const FilenameComparisonSchema = filenameDigests.extend({ version: z.literal(1), adapted: filenameDigests.optional() });
export const CPreflightSchema = z.strictObject({
  version: z.literal(1), sourceSha256: digest, compilerSha256: digest, invocationSha256: digest,
  dependenciesSha256: digest, baselineSha256: digest, sourceRange: range,
  nakedSymbols: z.array(symbol).max(8192), protectedFunctions: z.array(functionRange).max(8192),
  filenameComparison: FilenameComparisonSchema.optional(),
}).superRefine((receipt, context) => {
  const symbols = new Set(receipt.nakedSymbols);
  const protectedSymbols = new Set(receipt.protectedFunctions.map((item) => item.symbol));
  if ((receipt.filenameComparison && (receipt.filenameComparison.originalSha256 !== receipt.baselineSha256 ||
        (receipt.filenameComparison.adapted && receipt.filenameComparison.originalSha256 !== receipt.filenameComparison.logicalSha256))) ||
      receipt.sourceRange.end <= receipt.sourceRange.start || symbols.size !== receipt.nakedSymbols.length ||
      receipt.nakedSymbols.some((name, index) => index > 0 && name <= receipt.nakedSymbols[index - 1]!) ||
      protectedSymbols.size !== receipt.protectedFunctions.length || receipt.protectedFunctions.some((item, index) =>
        (index > 0 && item.start < receipt.protectedFunctions[index - 1]!.end) ||
        !symbols.has(item.symbol) || item.start < receipt.sourceRange.start || item.end > receipt.sourceRange.end || item.end <= item.start) ||
      utf8ByteLength(JSON.stringify(receipt)) > 64 * 1024) {
    context.addIssue({ code: "custom", message: "Invalid C semantic preflight receipt" });
  }
});
export type CPreflight = z.infer<typeof CPreflightSchema>;

export function cPreflightSourceMatches(receipt: CPreflight, original: string,
  source: { text: string; sha256: string }): boolean {
  const { start, end } = receipt.sourceRange;
  return start < end && end <= original.length && source.sha256 === receipt.sourceSha256 && source.text === maskUnit(original, { start, end });
}
