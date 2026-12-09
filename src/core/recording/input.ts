// Reads imported recording JSON at a bounded size
// Rejects oversized or malformed input before validation
// Used by each supported recording version

export type RecordingProvenance = "imported" | "supervised";

export const MAX_RECORDING_BYTES = 8 * 1024 * 1024;
export const MAX_TRACE_EVENTS = 50_000;

// The caller parses the JSON first, so each quoted token is well formed
export function duplicateObjectKeys(text: string): boolean {
  const stack: (Set<string> | null)[] = [];
  const length = text.length;
  for (let index = 0; index < length; index++) {
    const code = text.charCodeAt(index);
    if (code === 123) stack.push(new Set()); // {
    else if (code === 91) stack.push(null); // [
    else if (code === 125 || code === 93) stack.pop(); // } or ]
    else if (code === 34) { // "
      const start = index;
      index++;
      let hasEscape = false;
      while (index < length) {
        const ch = text.charCodeAt(index);
        if (ch === 34) break;
        if (ch === 92) { hasEscape = true; index++; }
        index++;
      }
      let next = index + 1;
      while (next < length) {
        const ws = text.charCodeAt(next);
        if (ws !== 32 && ws !== 9 && ws !== 10 && ws !== 13) break;
        next++;
      }
      const keys = stack.at(-1);
      if (text.charCodeAt(next) === 58 && keys) { // :
        const key: string = hasEscape ? JSON.parse(text.slice(start, index + 1)) : text.slice(start + 1, index);
        if (keys.has(key)) return true;
        keys.add(key);
      }
    }
  }
  return false;
}

const sharedUtf8Encoder = new TextEncoder();

export function utf8Exceeds(text: string, limit: number): boolean {
  if (text.length > limit) return true;
  if (text.length * 3 <= limit) return false;
  return sharedUtf8Encoder.encode(text).length > limit;
}

// Keep duplicate fields from becoming evidence through last-value parsing
export function parseUnambiguousJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  if (duplicateObjectKeys(text)) throw new SyntaxError("JSON has duplicate keys");
  return value;
}

import { decodeRawRows } from "./raw-rows";

// Caches unambiguous NDJSON decoding per retained raw events channel object
export function decodeRawEventsChannel(channel: { readonly text: string }): readonly unknown[] | null {
  if (!channel.text) return null;
  const decoded = decodeRawRows(channel, "complete");
  return decoded.mode === "complete" ? decoded.rows : null;
}

export function readRecordingJson(text: string, reject: (message: string) => never): unknown {
  if (utf8Exceeds(text, MAX_RECORDING_BYTES)) return reject("Recording exceeds 8 MiB");
  let input: unknown;
  try { input = JSON.parse(text); }
  catch { return reject("Recording is not valid JSON"); }
  if (duplicateObjectKeys(text)) return reject("Recording has duplicate JSON keys");
  return input;
}
