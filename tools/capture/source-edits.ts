// Finds and applies source edits for specimen adapters
// Recognizes code boundaries while ignoring comments and quotes
// Reports unsupported edits when an anchor is ambiguous

export class UnsupportedCapture extends Error {
  constructor(message = "This source uses a build or probe form unsupported by the current capture adapter.") { super(message); }
}

type Mode = "code" | "line" | "block" | "double" | "single";
interface Step { mode: Mode; skip: number }

function enterCodeToken(current: string | undefined, next: string | undefined): Step | null {
  if (current === "/" && next === "/") return { mode: "line", skip: 1 };
  if (current === "/" && next === "*") return { mode: "block", skip: 1 };
  if (current === '"') return { mode: "double", skip: 0 };
  if (current === "'") return { mode: "single", skip: 0 };
  return null;
}

function leaveComment(mode: "line" | "block", current: string | undefined, next: string | undefined): Step | null {
  if (mode === "line" && current === "\n") return { mode: "code", skip: 0 };
  if (mode === "block" && current === "*" && next === "/") return { mode: "code", skip: 1 };
  return null;
}

function leaveQuote(mode: "double" | "single", current: string | undefined): Step | null {
  if (current === "\\") return { mode, skip: 1 };
  if ((mode === "double" && current === '"') || (mode === "single" && current === "'")) return { mode: "code", skip: 0 };
  return null;
}

function nextStep(mode: Mode, current: string | undefined, next: string | undefined): Step | null {
  if (mode === "code") return enterCodeToken(current, next);
  if (mode === "line" || mode === "block") return leaveComment(mode, current, next);
  return leaveQuote(mode, current);
}

// Anchors start in code, never in a string or an existing comment
export function codeMatches(source: string, before: string): number[] {
  let mode: Mode = "code";
  const matches: number[] = [];
  for (let index = 0; index < source.length; index++) {
    if (mode === "code" && source.startsWith(before, index)) matches.push(index);
    const step = nextStep(mode, source[index], source[index + 1]);
    if (step) { mode = step.mode; index += step.skip; }
  }
  return matches;
}

function commentMode(mode: Mode | undefined): boolean {
  return mode === "line" || mode === "block";
}

function blankComment(chars: string[], index: number, skip: number): void {
  for (let offset = 0; offset <= skip; offset++) {
    if (chars[index + offset] !== "\n") chars[index + offset] = " ";
  }
}

// C comments behave as whitespace, including between preprocessor tokens
export function maskCComments(source: string): string {
  const chars = source.split("");
  let mode: Mode = "code";
  for (let index = 0; index < source.length; index++) {
    const step = nextStep(mode, source[index], source[index + 1]);
    if (commentMode(mode) || commentMode(step?.mode)) blankComment(chars, index, step?.skip ?? 0);
    if (step) { mode = step.mode; index += step.skip; }
  }
  return chars.join("");
}
