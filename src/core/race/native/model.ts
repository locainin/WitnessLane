// Defines the qualified evidence consumed by the native race reference engine
// Storage IDs identify full allocation lifetimes shared by every overlapping alias
// Coverage requires all relevant threads, accesses, and synchronization to be known
// Synchronization edges and atomic read-from facts require direct evidence

import { z } from "zod";
import { MAX_TRACE_EVENTS } from "../../recording/input";
import { u64DecimalSchema } from "../../trace/primitives";

const id = z.string().min(1).max(128).refine((value) => value !== "initial");
const decimal = u64DecimalSchema;
const head = { id, thread: id, sequence: decimal };
const eventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...head, kind: z.literal("thread-start") }),
  z.strictObject({ ...head, kind: z.literal("thread-end") }),
  z.strictObject({ ...head, kind: z.literal("thread-create"), target: id, success: z.boolean() }),
  z.strictObject({ ...head, kind: z.literal("thread-join"), target: id, success: z.boolean() }),
  z.strictObject({ ...head, kind: z.literal("mutex-acquire"), mutex: id, predecessor: id.nullable(), success: z.boolean() }),
  z.strictObject({ ...head, kind: z.literal("mutex-release"), mutex: id, token: id, success: z.boolean() }),
  z.strictObject({ ...head, kind: z.literal("barrier-arrive"), barrier: id, generation: decimal,
    participants: z.number().int().min(2).max(64) }),
  z.strictObject({ ...head, kind: z.literal("barrier-leave"), barrier: id, generation: decimal, success: z.boolean() }),
  z.strictObject({ ...head, kind: z.literal("access"), address: decimal, width: z.number().int().min(1).max(4096),
    storage: id.nullable(), mode: z.enum(["read", "write", "read-write"]), atomicity: z.enum(["atomic", "non-atomic", "unknown"]),
    order: z.enum(["relaxed", "acquire", "release", "acq-rel", "seq-cst", "consume", "unknown"]).nullable(),
    readFrom: z.union([id, z.literal("initial")]).nullable(), site: id }),
]);

export const nativeRaceInputSchema = z.strictObject({ runId: id, processInstance: id, rootThread: id,
  coverage: z.strictObject({ memory: z.boolean(), synchronization: z.boolean(), storage: z.boolean(),
    threads: z.boolean(), atomics: z.boolean() }), events: z.array(eventSchema).max(MAX_TRACE_EVENTS) });

export type NativeRaceInput = z.infer<typeof nativeRaceInputSchema>;
export type NativeRaceEvent = z.infer<typeof eventSchema>;
export type NativeAccess = Extract<NativeRaceEvent, { kind: "access" }>;

export interface NativeRaceFinding {
  readonly engine: "witnesslane-native-reference";
  readonly runId: string;
  readonly processInstance: string;
  readonly firstEventId: string;
  readonly secondEventId: string;
  readonly storage: string;
  readonly overlapStart: string;
  readonly overlapEnd: string;
  readonly firstSite: string;
  readonly secondSite: string;
}

export type NativeRaceResult = { readonly evaluatedPairs: number } & (
  | { readonly status: "findings"; readonly findings: readonly NativeRaceFinding[]; readonly reason: null }
  | { readonly status: "no-witness"; readonly findings: readonly []; readonly reason: null }
  | { readonly status: "incomplete"; readonly findings: readonly NativeRaceFinding[]; readonly reason: string }
  | { readonly status: "invalid"; readonly findings: readonly []; readonly reason: string });
