// Checks and normalizes submitted source text
// Enforces input bounds and reports source errors
// Supplies a canonical revision for inspection and capture

import { utf8ByteLength } from "../trace/primitives";

export const SOURCE_BYTES = 64 * 1024;
export const COMPILER_SOURCE_BYTES = 192 * 1024;
// The pass snapshot also embeds the source of its compiler analysis headers
export const COMPILER_PASS_BYTES = 512 * 1024;
export const COMPILER_SOURCE_LINES = 32768;

export class SourceError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "SourceError";
  }
}

function validateCharacters(text: string): void {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit === 0) throw new SourceError("INVALID_SOURCE", "Source contains NUL");
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new SourceError("INVALID_SOURCE", "Source contains an unpaired surrogate");
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new SourceError("INVALID_SOURCE", "Source contains an unpaired surrogate");
    }
  }
}

export function canonicalize(text: string, maxBytes = SOURCE_BYTES, maxLines = 2000): string {
  validateCharacters(text);
  // Check submitted bytes before normalizing line endings
  if (utf8ByteLength(text) > maxBytes) {
    throw new SourceError("SOURCE_TOO_LARGE", `Source exceeds ${maxBytes / 1024} KiB`);
  }
  if (Number.isFinite(maxLines)) {
    // A final newline ends the last physical line rather than starting another
    const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    if (lines > maxLines) {
      throw new SourceError("TOO_MANY_LINES", `Source exceeds ${maxLines} lines`);
    }
  }
  return text.replace(/\r\n/g, "\n");
}
