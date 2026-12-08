// Opens current recordings and historical model attachments
// Checks byte limits before parsing either format
// Recovers original recording bytes without evaluating retired rules

import { z } from "zod";
import { utf8ByteLength } from "../trace/primitives";
import { readRecording, readRecordingValue, type Recording } from "./index";
import type { RecordingProvenance } from "./input";
import { duplicateObjectKeys, MAX_RECORDING_BYTES } from "./input";

export const maximumAnalysisBytes = MAX_RECORDING_BYTES * 2 + 256 * 1024 + 128;
const attachment = z.strictObject({ analysisFormat: z.literal(1), recording: z.string().max(MAX_RECORDING_BYTES),
  models: z.array(z.unknown()).max(64) });

export interface AnalysisDocument {
  readonly recording: Recording;
  readonly recordingText: string;
  readonly retiredModels: boolean;
}

export async function readAnalysisDocument(text: string, provenance: RecordingProvenance = "imported"): Promise<AnalysisDocument> {
  if (text.length > maximumAnalysisBytes) throw new Error("Analysis input exceeds the storage limit.");
  const size = utf8ByteLength(text);
  if (size > maximumAnalysisBytes) throw new Error("Analysis input exceeds the storage limit.");
  const oversizedRecording = size > MAX_RECORDING_BYTES;
  let input: unknown;
  try { input = JSON.parse(text) as unknown; }
  catch { throw new Error(oversizedRecording ? "Recording exceeds 8 MiB" : "Recording is not valid JSON"); }
  // Object parsing would otherwise erase ambiguous keys before recording validation
  if (duplicateObjectKeys(text)) throw new Error("Recording has duplicate JSON keys");
  const parsed = typeof input === "object" && input !== null && "analysisFormat" in input ? attachment.parse(input) : null;
  if (!parsed && oversizedRecording && !(typeof input === "object" && input !== null && "recordingFormat" in input)) {
    throw new Error("Recording exceeds 8 MiB");
  }
  const recordingText = parsed?.recording ?? text;
  const recording = parsed ? await readRecording(recordingText, provenance) : await readRecordingValue(input, provenance);
  return Object.freeze({ recording, recordingText, retiredModels: Boolean(parsed?.models.length) });
}
