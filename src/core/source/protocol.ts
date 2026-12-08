// Defines the shared inspection and source fact schemas
// Validates locations, languages and relationship fields
// Supplies types used by the parser and browser

import { z } from "zod";

// A single schema keeps server validation and browser types in step
const LanguageSchema = z.enum(["c", "rust"]);
export type Language = z.infer<typeof LanguageSchema>;

export const InspectRequestSchema = z.strictObject({ text: z.string() });
export { RunRequestSchema } from "../capture";
export type InspectRequest = z.infer<typeof InspectRequestSchema>;

// Offsets count UTF-16 units in canonical text; lines start at one
const RangeSchema = z.strictObject({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
export type SourceRange = z.infer<typeof RangeSchema>;

const FunctionSchema = z.strictObject({
  id: z.string(),
  language: LanguageSchema,
  name: z.string(),
  symbol: z.string().nullable(),
  kind: z.enum(["definition", "declaration", "closure"]),
  parentId: z.string().optional(),
  abi: z.string().nullable(),
  signature: z.string(),
  callbackParameters: z.array(z.string()),
  range: RangeSchema,
  conditional: z.boolean(),
});
export type FunctionFact = z.infer<typeof FunctionSchema>;

// Syntax inside a comment can be detected without becoming a build input
export const RegionSchema = z.strictObject({
  id: z.string(),
  language: z.enum(["c", "rust", "unresolved"]),
  context: z.enum(["source", "comment", "string", "code-block", "unresolved"]),
  status: z.enum(["resolved", "candidate", "unresolved"]),
  buildParticipation: z.enum(["source", "unconfirmed"]),
  range: RangeSchema,
  evidence: z.string(),
});
export type SourceRegion = z.infer<typeof RegionSchema>;

const RelationshipSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(["declares", "symbol-match", "direct-call", "callback-argument", "unresolved-indirect"]),
  status: z.enum(["source", "candidate", "unresolved"]),
  fromId: z.string(),
  toId: z.string().nullable(),
  callerId: z.string().nullable(),
  fromLanguage: LanguageSchema,
  toLanguage: LanguageSchema.nullable(),
  symbol: z.string(),
  range: RangeSchema,
  reason: z.string(),
  callForm: z.enum(["identifier", "qualified", "method", "pointer-expression", "macro"]).optional(),
  resolution: z.enum(["resolved", "candidate", "external", "unresolved"]).optional(),
  receiver: z.string().nullable().optional(),
  method: z.string().nullable().optional(),
  path: z.string().nullable().optional(),
  arguments: z.array(z.strictObject({
    kind: z.enum(["address", "value", "other"]),
    symbol: z.string().nullable(),
    range: RangeSchema,
  })).optional(),
});
export type SourceRelationship = z.infer<typeof RelationshipSchema>;

const ResourceSchema = z.strictObject({
  id: z.string(), language: LanguageSchema, name: z.string(),
  kind: z.enum(["scalar", "atomic", "mutex", "barrier", "pointer-parameter"]),
  declaredType: z.string(), storage: z.enum(["global", "static", "local", "parameter"]),
  ownerId: z.string().nullable(), range: RangeSchema, conditional: z.boolean(),
});
export type ResourceFact = z.infer<typeof ResourceSchema>;

const AccessSchema = z.strictObject({
  id: z.string(), language: LanguageSchema, resourceId: z.string(), callerId: z.string(),
  kind: z.enum(["read", "write", "read-write", "atomic-load", "atomic-store", "lock", "wait", "volatile-read", "volatile-write"]),
  range: RangeSchema, conditional: z.boolean(),
});
export type AccessFact = z.infer<typeof AccessSchema>;

const BindingSchema = z.strictObject({
  id: z.string(), callId: z.string(), argumentIndex: z.number().int().nonnegative(),
  resourceId: z.string(), parameterId: z.string(), range: RangeSchema, status: z.enum(["source", "candidate"]),
});
export type BindingFact = z.infer<typeof BindingSchema>;

const DetectionSchema = z.strictObject({
  status: z.enum(["resolved", "partial", "unresolved"]),
  languages: z.array(LanguageSchema),
  entryPoint: z.strictObject({
    kind: z.enum(["c", "rust", "none", "ambiguous", "unresolved"]),
    functionIds: z.array(z.string()),
    reason: z.string(),
  }),
  metrics: z.strictObject({
    attempts: z.number().int().nonnegative(),
    parsedBytes: z.number().int().nonnegative(),
  }),
});
const DiagnosticSchema = z.strictObject({
  language: z.enum(["c", "rust", "source"]),
  message: z.string(),
  range: RangeSchema.nullable(),
});
export type Diagnostic = z.infer<typeof DiagnosticSchema>;
export const FactsSchema = z.strictObject({
  regions: z.array(RegionSchema),
  detection: DetectionSchema,
  functions: z.array(FunctionSchema),
  relationships: z.array(RelationshipSchema),
  resources: z.array(ResourceSchema),
  accesses: z.array(AccessSchema),
  bindings: z.array(BindingSchema),
  diagnostics: z.array(DiagnosticSchema),
  limitations: z.array(z.string()),
});
export type SourceFacts = z.infer<typeof FactsSchema>;

export const InspectionSchema = FactsSchema.extend({
  id: z.string(),
  provenance: z.literal("source"),
  submittedText: z.string(),
  canonicalText: z.string(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type Inspection = z.infer<typeof InspectionSchema>;
export const ApiErrorSchema = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string(),
  regions: z.array(RegionSchema).max(24).optional(), allowNone: z.boolean().optional() }) });
