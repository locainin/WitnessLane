// Defines the scalar event and recording schemas
// Validates captured values and builds the replay order
// Carries evidence-loss state into downstream views

import { z } from "zod";
import { CheckEncodingSchema, UnsupportedCheckSchema } from "./evidence/check-sites";
import { ComparisonPayloadSchema } from "./comparison";
import { ProvenanceWireAnchorSchema, ProvenanceWireRecordSchema } from "./recording/provenance";
import { HeapAccessSchema, HeapAllocateSchema, HeapFreeAttemptSchema, HeapFreeCompleteSchema } from "./heap/evidence";
import { MAX_TRACE_EVENTS, readRecordingJson } from "./recording/input";
import { freezeSnapshot } from "./trace/snapshot";
import { orderEvents } from "./trace/order";
import { validateContents } from "./trace/validation";
import { auditMatchesRun, CommandAuditSchema } from "./capture/command-audit";
import { COMPILER_PASS_BYTES } from "./source/input";
import { canonicalJson, TraceError, u64DecimalPattern, u64DecimalSchema } from "./trace/primitives";
export { canonicalJson, sha256, TraceError } from "./trace/primitives";

const id = z.string().min(1).max(128);
const label = z.string().max(512);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
// Decimal text keeps native values exact above the JavaScript integer limit
const integerPattern = /^(?:0|[1-9][0-9]{0,19}|-[1-9][0-9]{0,18})$/;
const decimal = u64DecimalSchema;
const integer = z.string().refine((value) => {
  if (!integerPattern.test(value)) return false;
  if (value.charCodeAt(0) === 45) return value.length < 20 || value <= "-9223372036854775808";
  return value.length < 20 || value <= "18446744073709551615";
});
const sourceRange = z.strictObject({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
const language = z.enum(["c", "rust"]);
// One run contains one supervised process and its recorded thread lifetimes
const eventKind = z.enum(["threadstart", "threadend", "scopeenter", "scopeexit", "scopeabort", "valueread", "valuewrite", "atomiccompareexchange", "atomicrmw", "atomicfence", "comparison", "callsite", "heapallocate", "heapfreeattempt", "heapfreecomplete", "heapaccess", "pointervalue", "barrierinit", "barrierarrive", "barrierleave", "barrierdestroy", "check", "joincomplete", "captureend", "status", "provenance"]);
export const CompareExchangePayloadSchema = z.strictObject({
  operation: z.literal("compare-exchange"),
  expectedBefore: decimal,
  observedOld: decimal,
  desired: decimal,
  success: z.boolean(),
  weak: z.boolean(),
  successOrder: z.enum(["relaxed", "acquire", "release", "acq-rel", "seq-cst"]),
  failureOrder: z.enum(["relaxed", "acquire", "seq-cst"]),
});
export const AtomicRmwPayloadSchema = z.strictObject({
  operation: z.enum(["exchange", "fetch-add", "fetch-or"]),
  operand: decimal,
  result: decimal,
  order: z.enum(["relaxed", "acquire", "release", "acq-rel", "seq-cst"]),
});
export const BarrierObservationSchema = z.strictObject({
  address: decimal,
  participants: decimal.refine((value) => u64DecimalPattern.test(value) && (value.length < 10 || (value.length === 10 && value <= "4294967295"))).nullable(),
  status: integer.refine((value) => integerPattern.test(value) && BigInt(value) >= -2147483648n && BigInt(value) <= 2147483647n).nullable(),
  lifetime: decimal.refine((value) => value !== "0").optional(),
  ordinal: decimal.refine((value) => value !== "0").optional(),
}).refine((value) => value.lifetime === undefined || value.ordinal !== undefined);
const memoryAccess = z.strictObject({
  address: decimal,
  widthBytes: z.literal([1, 2, 4, 8]),
  phase: z.literal("after"),
  atomicity: z.enum(["atomic", "non-atomic", "unknown"]).optional(),
  order: z.enum(["relaxed", "consume", "acquire", "release", "acq-rel", "seq-cst"]).optional(),
});
const memoryCoverage = z.strictObject({
  status: z.enum(["enabled", "unsupported", "disabled", "incomplete"]),
  instrumentedSites: z.number().int().min(0).max(4096),
  droppedEvents: z.number().int().nonnegative().optional(),
});
const eventSchema = z.strictObject({
  id,
  runId: id,
  threadId: id,
  sequence: decimal,
  timestampNs: decimal,
  siteId: id.nullable(),
  callId: id.nullable(),
  scopeContext: z.strictObject({ state: z.literal("unknown"), rawScope: decimal, rawParent: decimal }).optional(),
  resourceInstanceId: id.nullable(),
  joinedThreadId: id.nullable(),
  kind: eventKind,
  value: integer.nullable(),
  memory: memoryAccess.optional(),
  atomic: CompareExchangePayloadSchema.optional(),
  rmw: AtomicRmwPayloadSchema.optional(),
  fenceOrder: z.enum(["acquire", "release", "acq-rel", "seq-cst"]).optional(),
  comparison: ComparisonPayloadSchema.optional(),
  moduleLoad: z.discriminatedUnion("phase", [
    z.strictObject({ phase: z.literal("attempt"), namespace: integer.refine((value) => integerPattern.test(value) &&
      BigInt(value) <= 9223372036854775807n).optional() }),
    z.strictObject({ phase: z.literal("result"), succeeded: z.boolean() }),
  ]).optional(),
  indirectCall: z.strictObject({ target: decimal }).optional(),
  heap: z.union([HeapAllocateSchema, HeapFreeAttemptSchema, HeapFreeCompleteSchema, HeapAccessSchema]).optional(),
  provenance: ProvenanceWireRecordSchema.optional(),
  provenanceAnchor: ProvenanceWireAnchorSchema.optional(),
  barrier: BarrierObservationSchema.optional(),
  expected: integer.nullable(),
  passed: z.boolean().nullable(),
  status: label.nullable(),
});
const traceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  origin: z.enum(["native-recording", "test-fixture"]),
  runId: id,
  process: z.strictObject({ id, nativeId: decimal }),
  recorder: z.strictObject({ name: id, version: id }),
  toolchain: label,
  instrumentation: z.strictObject({ name: id, version: id, siteMapHash: hash }),
  commandAudit: CommandAuditSchema.optional(),
  coverage: z.strictObject({ eventKinds: z.array(eventKind).max(eventKind.options.length), notes: label,
    memory: memoryCoverage.optional(), sequenceOrigin: z.literal(1).optional() }),
  sources: z.array(z.strictObject({ id, text: z.string().max(COMPILER_PASS_BYTES), sha256: hash })).min(1).max(32),
  siteMap: z.array(z.strictObject({ id, sourceId: id, range: sourceRange, original: z.strictObject({ sourceId: id, range: sourceRange }).nullable(),
    language, label, callableId: id.nullable(), resourceId: id.nullable(), checkKind: z.enum(["predicate", "equality"]).optional(),
    checkEncoding: CheckEncodingSchema.optional(), checkUnsupported: UnsupportedCheckSchema.optional() })).max(4096),
  callables: z.array(z.strictObject({ id, name: label, language, sourceId: id, range: sourceRange })).max(4096),
  resources: z.array(z.strictObject({ id, name: label, sourceId: id, range: sourceRange })).max(4096),
  threads: z.array(z.strictObject({ id, nativeId: decimal })).max(4096),
  resourceInstances: z.array(z.strictObject({ id, resourceId: id, address: decimal.nullable() })).max(16384),
  calls: z.array(z.strictObject({ id, callableId: id, threadId: id, parentId: id.nullable(),
    parentKnown: z.literal(false).optional() }).refine((call) => call.parentKnown !== false || call.parentId === null)).max(50000),
  events: z.array(eventSchema).max(MAX_TRACE_EVENTS),
  relations: z.array(z.strictObject({ beforeId: id, afterId: id, kind: z.enum(["barrier", "join", "order"]) })).max(100000),
  // An imported supervisor claim remains separate from target status events
  supervisor: z.strictObject({ termination: z.enum(["exited", "signaled", "timeout", "unknown"]), code: decimal.nullable(), completeness: z.enum(["complete", "incomplete"]), reason: label.nullable() }),
}).refine(auditMatchesRun);

export type TraceBundle = z.infer<typeof traceSchema>;
export type TraceEvent = z.infer<typeof eventSchema>;
const validatedTrace = Symbol("validated trace");
export interface ValidatedTrace {
  readonly [validatedTrace]: true;
  readonly bundle: TraceBundle;
  readonly orderedEvents: readonly TraceEvent[];
  readonly hasRepresentedEvidenceLoss: boolean;
  readonly binarySha256?: string;
}

export function canonicalSiteMap(value: TraceBundle["siteMap"]): string {
  return canonicalJson(value);
}

export async function validateTrace(text: string): Promise<ValidatedTrace> {
  return validateTraceValue(readRecordingJson(text, (message) => { throw new TraceError(message); }));
}

// The version dispatcher supplies the same bounded, already decoded input
export async function validateTraceValue(input: unknown, eventChannelTruncated = false,
  compilerSources?: Readonly<{ passSha256: string; bridgeSha256: string }>): Promise<ValidatedTrace> {
  const parsed = traceSchema.safeParse(input);
  if (!parsed.success) throw new TraceError("Recording does not match schema version 1");
  const bundle = parsed.data;
  await validateContents(bundle, compilerSources);
  const orderedEvents = orderEvents(bundle);
  // The verified snapshot and its event order stay fixed for the entire replay
  freezeSnapshot(bundle);
  Object.freeze(orderedEvents);
  return Object.freeze({ [validatedTrace]: true as const, bundle, orderedEvents,
    hasRepresentedEvidenceLoss: representsEvidenceLoss(bundle, orderedEvents, eventChannelTruncated) });
}

function representsEvidenceLoss(bundle: TraceBundle, orderedEvents: readonly TraceEvent[], truncated: boolean): boolean {
  const { memory, sequenceOrigin } = bundle.coverage;
  if (truncated || bundle.supervisor.completeness === "incomplete" ||
      memory?.status === "incomplete" || (memory?.droppedEvents ?? 0) > 0) return true;
  const previous = new Map<string, bigint>();
  for (const event of orderedEvents) {
    const sequence = BigInt(event.sequence);
    const before = previous.get(event.threadId);
    // A legacy recording may start at a different origin, while its interior gaps still show loss
    if (before !== undefined ? sequence !== before + 1n : sequenceOrigin === 1 && sequence !== 1n) return true;
    previous.set(event.threadId, sequence);
  }
  return false;
}
