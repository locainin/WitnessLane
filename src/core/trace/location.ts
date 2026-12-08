// Maps source offsets, lines and compiler byte columns
// Handles Unicode while locating the authored text
// Provides shared location lookup for trace validation

export function lineOffsets(text: string): number[] {
  const starts = [0];
  for (let offset = 0; offset < text.length; offset++) if (text.charCodeAt(offset) === 10) starts.push(offset + 1);
  return starts;
}

export function lineAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (starts[middle]! <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

// Compiler columns count UTF-8 bytes, while the viewer selects UTF-16 offsets
export function compilerLocations(text: string) {
  const starts = lineOffsets(text);
  const lines = new Map<number, Map<number, { start: number; end: number }>>();
  const encoder = new TextEncoder();
  function at(line: number, column: number): { start: number; end: number } | undefined {
    const start = starts[line - 1];
    if (start === undefined) return undefined;
    const next = starts[line];
    const end = next === undefined ? text.length : next - 1;
    if (column === 0) return { start, end };
    let positions = lines.get(line);
    if (!positions) {
      positions = new Map();
      let byteColumn = 1;
      for (let offset = start; offset < end;) {
        const code = text.codePointAt(offset)!;
        const character = String.fromCodePoint(code);
        const after = offset + character.length;
        positions.set(byteColumn, { start: offset, end: after });
        byteColumn += code < 128 ? 1 : encoder.encode(character).length;
        offset = after;
      }
      positions.set(byteColumn, { start: end, end });
      lines.set(line, positions);
    }
    return positions.get(column);
  }
  return { at, starts };
}
