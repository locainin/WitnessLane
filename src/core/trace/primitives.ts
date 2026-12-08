// Core error, canonical JSON serialization, schema, and digest primitives for traces

import { z } from "zod";

export class TraceError extends Error {
  override name = "TraceError";
}

// Decimal text keeps 64-bit native values exact above the JavaScript integer limit
export const u64DecimalPattern = /^(?:0|[1-9][0-9]{0,19})$/;
export const u64DecimalSchema = z.string().refine((value) =>
  u64DecimalPattern.test(value) && (value.length < 20 || value <= "18446744073709551615"));
export const positiveU64DecimalSchema = u64DecimalSchema.refine((value) => value !== "0");

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

// Sorting object keys keeps evidence identities independent of insertion order
export function canonicalJson(item: unknown): string {
  function canonical(value: unknown): string | undefined {
    if (Array.isArray(value)) return `[${Array.from(value, (child) => canonical(child) ?? "null").join(",")}]`;
    if (value !== null && typeof value === "object") {
      const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      return `{${entries.flatMap(([key, child]) => {
        const encoded = canonical(child);
        return encoded === undefined ? [] : [`${JSON.stringify(key)}:${encoded}`];
      }).join(",")}}`;
    }
    return JSON.stringify(value);
  }
  const encoded = canonical(item);
  if (encoded === undefined) throw new TypeError("Cannot canonicalize an absent JSON value");
  return encoded;
}

export async function sha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", utf8Encoder.encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
