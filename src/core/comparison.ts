// Defines factual scalar comparison observations
// Retains exact operands and checks their width and result
// Keeps comparison outcomes separate from application checks

import { z } from "zod";

export const ComparisonPredicateSchema = z.enum(["eq", "ne", "ult", "ule", "ugt", "uge", "slt", "sle", "sgt", "sge"]);
const decimal = z.string().regex(/^(?:0|[1-9][0-9]{0,19})$/);

export const ComparisonPayloadSchema = z.strictObject({ predicate: ComparisonPredicateSchema, left: decimal, right: decimal,
  widthBytes: z.literal([1, 2, 4, 8]), result: z.boolean() }).superRefine((comparison, context) => {
  const bits = comparison.widthBytes * 8;
  const left = BigInt(comparison.left);
  const right = BigInt(comparison.right);
  if (left >= 1n << BigInt(bits) || right >= 1n << BigInt(bits)) {
    context.addIssue({ code: "custom", message: "Comparison operand exceeds instruction width" });
    return;
  }
  const signed = comparison.predicate.startsWith("s");
  const first = signed ? BigInt.asIntN(bits, left) : left;
  const second = signed ? BigInt.asIntN(bits, right) : right;
  let result: boolean;
  switch (comparison.predicate) {
    case "eq": result = first === second; break;
    case "ne": result = first !== second; break;
    case "ult": case "slt": result = first < second; break;
    case "ule": case "sle": result = first <= second; break;
    case "ugt": case "sgt": result = first > second; break;
    case "uge": case "sge": result = first >= second; break;
  }
  if (comparison.result !== result) context.addIssue({ code: "custom", message: "Comparison result contradicts its operands" });
});
