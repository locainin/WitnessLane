// Validates explicit environment inputs for the target
// Bounds entry count and value size and reserves recorder names
// Produces a stable key for capture identity checks

import { z } from "zod";
import { utf8ByteLength } from "../trace/primitives";

// Keep authored inputs outside the loader, sanitizer, and recorder namespaces
const name = z.string().regex(/^WL_(?!OBSERVER_)[A-Z][A-Z0-9_]{0,59}$/);
const value = z.string().max(512).refine((text) =>
  !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(text) && utf8ByteLength(text) <= 512);
const entry = z.tuple([name, value]).readonly();

export const TargetEnvSchema = z.array(entry).max(16)
  .refine((entries) => new Set(entries.map(([key]) => key)).size === entries.length)
  .transform((entries) => entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  .readonly();
export type TargetEnv = z.infer<typeof TargetEnvSchema>;

export const targetEnvHelp = "Enter up to 16 unique WL_NAME=value entries. WL_OBSERVER_ names are reserved. Each value can contain up to 512 UTF-8 bytes.";

export function targetEnvKey(entries?: TargetEnv): string {
  return JSON.stringify(entries ?? []);
}
