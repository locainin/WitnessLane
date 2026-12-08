// Parses the capture settings entered in the browser
// Validates deadline, archive quota and observation focus
// Produces the shared capture options for a new job

import { CaptureOptionsSchema, type CaptureOptions } from "../../core/capture/options";

interface CaptureSettingsInput {
  deadline: string;
  archive: string;
  focus: string;
  lines: string;
  tsan?: boolean;
}

export type CaptureSettingsField = "deadline" | "archive" | "focus" | "lines";

export class CaptureSettingsError extends Error {
  constructor(readonly field: CaptureSettingsField, message: string) { super(message); }
}

function wholeNumber(value: string, field: "deadline" | "archive"): number | undefined {
  const text = value.trim();
  if (!text) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new CaptureSettingsError(field, "Enter a whole number.");
  const number = Number(text);
  if (!Number.isSafeInteger(number)) throw new CaptureSettingsError(field, "Enter a smaller number.");
  return number;
}

export function parseCaptureSettings(input: CaptureSettingsInput): CaptureOptions {
  const deadline = wholeNumber(input.deadline, "deadline");
  const archive = wholeNumber(input.archive, "archive");
  let focus: CaptureOptions["focus"];
  if (input.focus === "atomic") focus = { kind: "atomic" };
  else if (input.focus === "source-lines") {
    const text = input.lines.trim();
    if (!/^\d+(?:[\s,]+\d+)*$/.test(text)) throw new CaptureSettingsError("lines", "Enter source line numbers separated by commas or spaces.");
    focus = { kind: "source-lines", lines: text.split(/[\s,]+/).map(Number) };
  } else if (input.focus !== "all") throw new CaptureSettingsError("focus", "Choose a supported observation focus.");
  const parsed = CaptureOptionsSchema.safeParse({
    ...(input.tsan ? { profile: "observe-tsan" } : {}),
    ...(deadline === undefined ? {} : { deadlineMs: deadline * 1000 }),
    ...(!archive ? {} : { archiveBytes: archive * 1024 * 1024 }),
    ...(focus === undefined ? {} : { focus }),
  });
  if (!parsed.success) {
    // Match each schema issue to the field that supplied its value
    const field = parsed.error.issues[0]?.path[0];
    if (field === "deadlineMs") throw new CaptureSettingsError("deadline", "Use a deadline from 1 to 60 seconds.");
    if (field === "archiveBytes") throw new CaptureSettingsError("archive", "Use an archive limit from 0 to 256 MiB.");
    throw new CaptureSettingsError("lines", "Enter up to 128 unique source lines from 1 to 2000.");
  }
  return parsed.data;
}
