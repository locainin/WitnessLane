// Decodes raw NDJSON event channels through one cached, unambiguous parser
// Separates strict complete-channel decoding from explicit prefix-recovery decoding

import { parseUnambiguousJson } from "./input";

export type RawChannelSource = string | { readonly text: string; readonly truncated?: boolean };

export type DecodedRawRows =
  | { readonly mode: "complete"; readonly rows: readonly unknown[] }
  | { readonly mode: "prefix"; readonly rows: readonly unknown[]; readonly truncatedAt: number; readonly hasTrailingPartial: boolean }
  | { readonly mode: "error"; readonly line: number };

interface CachedPair {
  readonly text: string;
  complete?: DecodedRawRows;
  prefixTruncated?: DecodedRawRows;
  prefixUntruncated?: DecodedRawRows;
}

const channelCache = new WeakMap<{ readonly text: string }, CachedPair>();

function parseComplete(text: string): DecodedRawRows {
  if (!text) return { mode: "complete", rows: Object.freeze([]) };
  if (!text.endsWith("\n")) return { mode: "error", line: 0 };
  const lines = text.slice(0, -1).split("\n");
  const rows: unknown[] = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      rows.push(parseUnambiguousJson(lines[i]!));
    } catch {
      return { mode: "error", line: i };
    }
  }
  return { mode: "complete", rows };
}

function parsePrefix(text: string, truncated: boolean): DecodedRawRows {
  if (!text) {
    return truncated
      ? { mode: "prefix", rows: Object.freeze([]), truncatedAt: 0, hasTrailingPartial: false }
      : { mode: "complete", rows: Object.freeze([]) };
  }
  const lines = text.split("\n");
  const tail = lines.pop() ?? "";
  const hasTrailingPartial = tail.length > 0;
  const rows: unknown[] = [];
  let truncatedAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) {
      truncatedAt = i;
      break;
    }
    try {
      rows.push(parseUnambiguousJson(line));
    } catch {
      truncatedAt = i;
      break;
    }
  }
  if (truncatedAt >= 0) {
    return { mode: "prefix", rows, truncatedAt, hasTrailingPartial };
  }
  if (truncated || hasTrailingPartial) {
    return { mode: "prefix", rows, truncatedAt: rows.length, hasTrailingPartial };
  }
  return { mode: "complete", rows };
}

export function decodeRawRows(source: RawChannelSource, mode: "complete" | "prefix" | "skip-malformed" = "complete"): DecodedRawRows {
  const isObject = typeof source === "object" && source !== null;
  const text = isObject ? source.text : source;
  const truncated = isObject && source.truncated === true;
  if (mode === "skip-malformed") {
    const rows: unknown[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try { rows.push(parseUnambiguousJson(line)); }
      catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
    }
    return { mode: "prefix", rows, truncatedAt: rows.length, hasTrailingPartial: false };
  }
  if (isObject) {
    let entry = channelCache.get(source);
    if (!entry || entry.text !== text) {
      entry = { text };
      channelCache.set(source, entry);
    }
    if (mode === "complete") {
      entry.complete ??= parseComplete(text);
      return entry.complete;
    }
    if (truncated) {
      entry.prefixTruncated ??= parsePrefix(text, true);
      return entry.prefixTruncated;
    }
    entry.prefixUntruncated ??= parsePrefix(text, false);
    return entry.prefixUntruncated;
  }
  return mode === "complete" ? parseComplete(text) : parsePrefix(text, false);
}
