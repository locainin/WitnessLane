// Converts older recordings into the current evidence envelope
// Preserves timelines and lock histories with their original payloads
// Validates before conversion and never derives missing observations

import { TraceError, type TraceBundle } from "../trace";
import { readRecordingJson } from "./input";
import { validateRecording } from "./index";

export function encodeTimeline(timeline: TraceBundle): string {
  const text = JSON.stringify({ schemaVersion: 3, evidence: { kind: "timeline", data: timeline } });
  readRecordingJson(text, (message) => { throw new TraceError(message); });
  return text;
}

export async function convertRecording(text: string): Promise<string> {
  const recording = await validateRecording(text);
  if (recording.kind === "native") return text;
  return encodeTimeline(recording.trace.bundle);
}
