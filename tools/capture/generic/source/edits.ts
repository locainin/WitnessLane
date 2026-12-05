// Applies source edits and maps offsets between original, adapted, and compiled code

import { codeMatches, maskCComments } from "../../source-edits";

export interface Edit { start: number; end: number; text: string; order?: number; group?: string }
export interface Span { start: number; end: number }
export interface CopiedSpan { originalStart: number; generatedStart: number; length: number }
export interface EditedSource { text: string; copied: CopiedSpan[]; map(range: Span): Span }

function invalidEdit(edit: Edit, previousEnd: number, length: number): boolean {
  return !Number.isInteger(edit.start) || !Number.isInteger(edit.end) || edit.start < previousEnd || edit.end < edit.start || edit.end > length;
}

function checkedEdits(text: string, edits: readonly Edit[]): Edit[] {
  const ordered = [...edits].sort((a, b) => a.start - b.start || a.end - b.end || (a.order ?? 0) - (b.order ?? 0));
  let previousEnd = 0;
  for (const edit of ordered) {
    if (invalidEdit(edit, previousEnd, text.length)) {
      throw new Error("Invalid or overlapping source edits");
    }
    previousEnd = edit.end;
  }
  return ordered;
}

interface Cursor { position: number; length: number; next: number }
function insertAtBoundary(ordered: readonly Edit[], cursor: Cursor, output: string[]): void {
  while (ordered[cursor.next]?.start === cursor.position && ordered[cursor.next]?.end === cursor.position) {
    const inserted = ordered[cursor.next++]!.text;
    output.push(inserted);
    cursor.length += inserted.length;
  }
}

function advanceSource(source: string, ordered: readonly Edit[], cursor: Cursor, output: string[], copied: CopiedSpan[]): boolean {
  const replacement = ordered[cursor.next];
  if (replacement?.start === cursor.position) {
    output.push(replacement.text);
    cursor.length += replacement.text.length;
    cursor.position = replacement.end;
    cursor.next++;
    return true;
  }
  if (cursor.position === source.length) return false;
  const last = copied.at(-1);
  if (last && last.originalStart + last.length === cursor.position && last.generatedStart + last.length === cursor.length) {
    last.length++;
  } else {
    copied.push({ originalStart: cursor.position, generatedStart: cursor.length, length: 1 });
  }
  output.push(source.slice(cursor.position, cursor.position + 1));
  cursor.length++;
  cursor.position++;
  return true;
}

// Boundary maps preserve UTF-16 coordinates even when an edit adds or removes text
export function applyEdits(source: string, edits: readonly Edit[]): EditedSource {
  const ordered = checkedEdits(source, edits);
  const before = new Int32Array(source.length + 1).fill(-1);
  const after = new Int32Array(source.length + 1).fill(-1);
  const output: string[] = [];
  const copied: CopiedSpan[] = [];
  const cursor: Cursor = { position: 0, length: 0, next: 0 };
  for (;;) {
    before[cursor.position] = cursor.length;
    insertAtBoundary(ordered, cursor, output);
    after[cursor.position] = cursor.length;
    if (!advanceSource(source, ordered, cursor, output, copied)) break;
  }
  return {
    text: output.join(""),
    copied,
    map(range: Span): Span {
      const start = after[range.start];
      const end = range.start === range.end ? start : before[range.end];
      if (start === undefined || end === undefined || start < 0 || end < start) throw new Error("Source range crosses an edited boundary");
      return { start, end };
    },
  };
}

const maxSegments = 4096;

// A unit has the same offsets as the authored text, with other units masked
export function unchangedSourceMap(unit: string, authored: string, copied: readonly CopiedSpan[]): CopiedSpan[] | null {
  if (unit.length !== authored.length) return null;
  const result: CopiedSpan[] = [];
  for (const span of copied) {
    for (let offset = 0; offset < span.length; offset++) {
      const originalStart = span.originalStart + offset;
      if (unit[originalStart] !== authored[originalStart]) continue;
      const generatedStart = span.generatedStart + offset;
      const last = result.at(-1);
      if (last && last.originalStart + last.length === originalStart && last.generatedStart + last.length === generatedStart) {
        last.length++;
      } else {
        if (result.length === maxSegments) return null;
        result.push({ originalStart, generatedStart, length: 1 });
      }
    }
  }
  return result;
}

export function hasCLineRemap(text: string): boolean {
  const code = maskCComments(text);
  const hashes = new Set(codeMatches(code, "#"));
  let offset = 0;
  for (const line of code.split("\n")) {
    const directive = /^[ \t\v\f]*#[ \t\v\f]*(?:line(?:[ \t\v\f]|$)|[0-9])/.test(line);
    if (directive && hashes.has(offset + line.indexOf("#"))) return true;
    offset += line.length + 1;
  }
  return false;
}
