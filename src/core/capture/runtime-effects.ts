// Defines a diagnostic inventory of calls in the measured runtime IR

import { z } from "zod";

export const auxiliaryFiles = {
  "barrier-probes": ["lock-barriers.c", "lock-barriers.ll", "lock-barriers.o"],
  "lock-probes": ["locks.c", "locks.ll", "locks.o"],
  "observer-bridge": ["observer-bridge.c", "observer-bridge.ll", "observer-bridge.o"],
  recorder: ["witness.c", "witness.ll", "recorder.o"],
  "recorder-events": ["witness-events.c", "witness-events.ll", "witness-events.o"],
  "rust-runtime": ["witness.rs", "witness_runtime.ll", "libwitness_runtime.rlib"],
  "thread-probes": ["lock-threads.c", "lock-threads.ll", "lock-threads.o"],
  transport: ["transport.c", "transport.ll", "transport.o"],
} as const;
export const AuxiliaryRoleSchema = z.enum(Object.keys(auxiliaryFiles) as (keyof typeof auxiliaryFiles)[]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const symbol = z.string().min(1).max(2048);
const argument = z.number().int().min(0).max(65535);
const functionReference = z.strictObject({ argument, target: symbol });
const signature = z.string().min(1).max(4096);
const callingConvention = z.number().int().min(0).max(65535);
const callback = z.strictObject({ argument, target: symbol.nullable(), signature: signature.nullable(),
  callingConvention: callingConvention.nullable() }).superRefine((item, context) => {
  if (item.target === null ? item.signature !== null || item.callingConvention !== null
    : item.signature === null || item.callingConvention === null) {
    context.addIssue({ code: "custom", message: "Invalid runtime callback ABI" });
  }
});
const blockIndex = z.number().int().min(0).max(524287);
const fn = z.strictObject({ name: symbol, declaration: z.boolean(), local: z.boolean(), personality: z.boolean(), noUnwind: z.boolean(),
  signature, callingConvention,
  blocks: z.array(z.strictObject({ index: blockIndex, successors: z.array(blockIndex).max(524288) })).max(524288) });
const call = z.strictObject({ caller: symbol, instructionIndex: z.number().int().min(0).max(524288),
  block: blockIndex,
  kind: z.enum(["direct", "indirect", "inline-asm"]), target: symbol.nullable(), declaration: z.boolean().nullable(),
  arguments: z.array(functionReference).max(65536), callbacks: z.array(callback).max(65536),
  signature, callingConvention, invoke: z.boolean(), noUnwind: z.boolean() }).superRefine((item, context) => {
  if ((item.kind === "direct") !== (item.target !== null && item.declaration !== null) ||
      (item.kind !== "direct" && (item.target !== null || item.declaration !== null))) {
    context.addIssue({ code: "custom", message: "Invalid runtime call target" });
  }
});
export const RuntimeIrEffectsSchema = z.strictObject({ version: z.literal(1), irSha256: digest, complete: z.literal(false),
  functions: z.array(fn).max(4096), calls: z.array(call).max(65536) });
const unit = RuntimeIrEffectsSchema.omit({ version: true, complete: true }).extend({ role: AuxiliaryRoleSchema,
  sourceSha256: digest, objectSha256: digest.nullable(), archiveSha256: digest.nullable() });
export const RuntimeEffectsSchema = z.strictObject({ version: z.literal(1), complete: z.literal(false),
  units: z.array(unit).min(1).max(8) }).superRefine((summary, context) => {
  for (const [index, item] of summary.units.entries()) {
    const functions = new Map(item.functions.map((entry) => [entry.name, entry]));
    if ((index > 0 && summary.units[index - 1]!.role >= item.role) || functions.size !== item.functions.length ||
        item.functions.some((entry) => entry.declaration !== (entry.blocks.length === 0) ||
          entry.blocks.some((block, ordinal) => block.index !== ordinal ||
            block.successors.some((successor) => successor >= entry.blocks.length))) ||
        item.calls.some((entry) => functions.get(entry.caller)?.declaration !== false ||
          entry.block >= (functions.get(entry.caller)?.blocks.length ?? 0))) {
      context.addIssue({ code: "custom", message: "Invalid runtime effect unit" });
    }
  }
});
export type RuntimeEffects = z.infer<typeof RuntimeEffectsSchema>;
