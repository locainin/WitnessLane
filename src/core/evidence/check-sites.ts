// Names the reasons a recognized application check could not be instrumented
// Keeps diagnostics separate from evaluated predicates
// Shares check messages across source planning and recording presentation

import { z } from "zod";

export const UnsupportedCheckSchema = z.enum(["signature", "name", "macro", "macro-context", "binding", "probes-unavailable", "assertion-unavailable"]);
export type UnsupportedCheck = z.infer<typeof UnsupportedCheckSchema>;

export const CheckEncodingSchema = z.literal("int32");
export type CheckEncoding = z.infer<typeof CheckEncodingSchema>;

// Native check records carry unsigned bits so existing recorder frames remain compatible
export function decodeCheckOperand(value: string, encoding?: CheckEncoding): string | null {
  if (encoding === undefined) return value;
  const bits = BigInt(value);
  return bits >= 0n && bits <= 0xffffffffn ? BigInt.asIntN(32, bits).toString() : null;
}

export function isInt32CheckOperand(value: string | null): boolean {
  if (value === null) return false;
  const integer = BigInt(value);
  return integer >= -2147483648n && integer <= 2147483647n;
}

export const unsupportedCheckMessage: Record<UnsupportedCheck, string> = {
  signature: "CHECK_SIGNATURE_UNSUPPORTED · Use (name, predicate) or the C (name, observed, expected) form with int operands",
  name: "Named checks require a bounded string literal",
  macro: "Named C checks require a function rather than a macro",
  "macro-context": "Named checks inside opaque macro arguments cannot be observed",
  binding: "Named checks require a direct call to a supported check declaration",
  "probes-unavailable": "The capture build did not install this application check",
  "assertion-unavailable": "The compiler did not emit this assertion; it may be disabled or optimized away",
};
