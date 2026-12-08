// Selects the validator for each supported recording version
// Parses bounded input before dispatching by schema version
// Returns validated recording types for replay

import { z } from "zod";
import { TraceError, validateTraceValue, type ValidatedTrace } from "../trace";
import { utf8ByteLength } from "../trace/primitives";
import { MAX_RECORDING_BYTES, duplicateObjectKeys, readRecordingJson, type RecordingProvenance } from "./input";
import { validateCompanionDocument, type CompanionRecording } from "./companion";
import { validateNativeTraceValue, type ValidatedNativeTrace } from "./native";
import { isNativeRecordingVersion } from "./version";

export type { RecordingProvenance };

const evidenceEnvelope = z.strictObject({
  schemaVersion: z.literal(3),
  evidence: z.strictObject({ kind: z.literal("timeline"), data: z.unknown() }),
});

export type ValidatedRecording = Readonly<
  | { kind: "timeline"; trace: ValidatedTrace }
  | { kind: "native"; trace: ValidatedNativeTrace; companion?: CompanionRecording }
>;

async function decodeRecording(input: unknown, provenance: RecordingProvenance, legacy: boolean): Promise<ValidatedRecording> {
  if (input !== null && typeof input === "object" && "recordingFormat" in input) {
    return Object.freeze({ kind: "native", ...await validateCompanionDocument(input, provenance) });
  }
  if (input === null || typeof input !== "object" || Array.isArray(input) || !("schemaVersion" in input)) throw new TraceError("Recording has no supported version");
  if (input.schemaVersion === 1) {
    if (!legacy) throw new TraceError("Legacy recording format. Convert it with bun scripts/convert-recording.ts INPUT OUTPUT.");
    const trace = await validateTraceValue(input);
    if (trace.bundle.events.some((event) => event.kind === "provenance")) throw new TraceError("Provenance observations require recording version 4");
    return Object.freeze({ kind: "timeline", trace });
  }
  if (input.schemaVersion === 3) {
    if ("evidence" in input) {
      const wrapper = evidenceEnvelope.safeParse(input);
      if (!wrapper.success) throw new TraceError("Recording does not match the evidence envelope");
      const trace = await validateTraceValue(wrapper.data.evidence.data);
      if (trace.bundle.events.some((event) => event.kind === "provenance")) throw new TraceError("Provenance observations require recording version 4");
      return Object.freeze({ kind: "timeline", trace });
    }
    return Object.freeze({ kind: "native", trace: await validateNativeTraceValue(input, provenance) });
  }
  if (isNativeRecordingVersion(input.schemaVersion)) return Object.freeze({ kind: "native", trace: await validateNativeTraceValue(input, provenance) });
  throw new TraceError("Recording has no supported version");
}

// Portable companions contain two individually bounded recordings
function parseRecording(text: string): unknown {
  const maximum = MAX_RECORDING_BYTES * 2 + 256 * 1024 + 128;
  if (text.length > maximum) throw new TraceError("Recording exceeds the storage limit");
  const size = utf8ByteLength(text);
  if (size <= MAX_RECORDING_BYTES) return readRecordingJson(text, (message) => { throw new TraceError(message); });
  if (size > maximum) throw new TraceError("Recording exceeds the storage limit");
  let input: unknown;
  try { input = JSON.parse(text) as unknown; }
  catch { throw new TraceError("Recording exceeds 8 MiB"); }
  if (duplicateObjectKeys(text)) throw new TraceError("Recording has duplicate JSON keys");
  if (input === null || typeof input !== "object" || !("recordingFormat" in input)) throw new TraceError("Recording exceeds 8 MiB");
  return input;
}

// The converter validates historical bytes before producing a current envelope
export async function validateRecording(text: string, provenance: RecordingProvenance = "imported"): Promise<ValidatedRecording> {
  return decodeRecording(parseRecording(text), provenance, true);
}

// Consumers select available evidence without relying on the serialized format
export type Recording = Readonly<{
  kind: "timeline";
  runId: string;
  timeline: ValidatedTrace;
  native: ValidatedNativeTrace | null;
  companion?: CompanionRecording;
}>;

export function canonicalRecording(recording: ValidatedRecording): Recording {
  const runId = recording.trace.bundle.runId;
  const native = recording.kind === "native" ? recording.trace : null;
  return Object.freeze({ kind: "timeline", runId, timeline: recording.trace, native,
    ...(recording.kind === "native" && recording.companion ? { companion: recording.companion } : {}) });
}

export async function readRecording(text: string, provenance: RecordingProvenance = "imported"): Promise<Recording> {
  const input = parseRecording(text);
  return readRecordingValue(input, provenance);
}

export async function readRecordingValue(input: unknown, provenance: RecordingProvenance = "imported"): Promise<Recording> {
  return canonicalRecording(await decodeRecording(input, provenance, false));
}

export function recordingEvidence(recording: Recording): ValidatedTrace {
  return recording.timeline;
}
