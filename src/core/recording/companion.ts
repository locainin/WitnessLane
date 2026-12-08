// Validates a detector capture kept apart from the native execution
// Preserves the separate run identity and its retained reports
// Keeps absent or unfinished companion work visible to the reader

import { z } from "zod";
import { TraceError } from "../trace";
import { utf8ByteLength } from "../trace/primitives";
import { validateNativeTraceValue, type ValidatedNativeTrace } from "./native";
import { assessDetector, type DetectorObservation } from "../coverage/detector";
import type { RecordingProvenance } from "./input";
import { targetEnvKey } from "../capture/target-env";
import { MAX_RECORDING_BYTES } from "./input";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const run = z.strictObject({ status: z.enum(["reported", "no-report", "incomplete", "runtime-failure"]), runId: uuid, recording: z.unknown() });
const missing = z.strictObject({ status: z.enum(["skipped", "unavailable"]),
  reason: z.string().min(1).max(512).refine((value) => utf8ByteLength(value) <= 512) });
const running = z.strictObject({ status: z.literal("running"), runId: uuid });
const companionSchema = z.union([run, missing, running]);
const documentSchema = z.strictObject({ recordingFormat: z.literal(1), primary: z.unknown(), companion: z.unknown() });

export type CompanionRecording = Readonly<
  | { status: "skipped" | "unavailable"; reason: string }
  | { status: "running"; runId: string }
  | { status: "reported" | "no-report" | "incomplete" | "runtime-failure"; runId: string; trace: ValidatedNativeTrace;
      detector: DetectorObservation }
>;

const unavailable: CompanionRecording = Object.freeze({ status: "unavailable", reason: "The separate companion recording could not be validated." });

function bounded(value: unknown): boolean {
  const text = JSON.stringify(value);
  return text !== undefined && utf8ByteLength(text) <= MAX_RECORDING_BYTES;
}

export async function validateCompanionDocument(input: unknown, provenance: RecordingProvenance): Promise<{
  trace: ValidatedNativeTrace; companion: CompanionRecording;
}> {
  const parsed = documentSchema.safeParse(input);
  if (!parsed.success) throw new TraceError("Invalid separate companion recording");
  if (!bounded(parsed.data.primary)) throw new TraceError("Recording exceeds 8 MiB");
  const trace = await validateNativeTraceValue(parsed.data.primary, provenance);
  if (trace.envelope.observationProfile !== "observe") throw new TraceError("Separate companion requires a native observer recording");
  const raw = companionSchema.safeParse(parsed.data.companion);
  if (!raw.success) return { trace, companion: unavailable };
  const companion = raw.data;
  if (!("runId" in companion)) return { trace, companion: Object.freeze(companion) };
  if (companion.runId === trace.bundle.runId) return { trace, companion: unavailable };
  if (!("recording" in companion)) return { trace, companion: Object.freeze(companion) };
  if (!bounded(companion.recording)) return { trace, companion: unavailable };
  let separate: ValidatedNativeTrace;
  try { separate = await validateNativeTraceValue(companion.recording, provenance); }
  catch (error) {
    if (error instanceof TraceError) return { trace, companion: unavailable };
    throw error;
  }
  if (separate.bundle.runId !== companion.runId || separate.envelope.observationProfile !== "observe-tsan") {
    return { trace, companion: unavailable };
  }
  // Different inputs do not establish a relationship between executions
  const original = trace.bundle.sources.find(({ id }) => id === "original");
  const otherOriginal = separate.bundle.sources.find(({ id }) => id === "original");
  const units = (item: ValidatedNativeTrace) => item.bundle.sources.filter(({ id }) => id === "c" || id === "rust")
    .map(({ id, sha256 }) => [id, sha256]).sort(([a], [b]) => a!.localeCompare(b!));
  const maps = (item: ValidatedNativeTrace) => [...(item.envelope.sourceMaps ?? [])]
    .sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  if (!original || !otherOriginal || original.sha256 !== otherOriginal.sha256 ||
      JSON.stringify(units(trace)) !== JSON.stringify(units(separate)) ||
      JSON.stringify(maps(trace)) !== JSON.stringify(maps(separate)) ||
      targetEnvKey(trace.envelope.targetEnv) !== targetEnvKey(separate.envelope.targetEnv)) {
    return { trace, companion: unavailable };
  }
  // The retained recording is authoritative; the sidecar label is only cached presentation state
  const { status, observation: detector } = assessDetector(separate.envelope, separate);
  if (status === "disabled" || status === "unavailable") return { trace, companion: unavailable };
  return { trace, companion: Object.freeze({ status, runId: companion.runId, trace: separate, detector }) };
}
