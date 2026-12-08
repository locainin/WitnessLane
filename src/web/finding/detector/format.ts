// Formats detector threads, accesses and source frames
// Keeps detector thread colors separate from native threads
// Limits repeated frame details for compact presentation

import type { DetectorAccess, DetectorFrame } from "../../../core/recording/native";
import { boundedText, element } from "../../display";

// Detector thread IDs have their own namespace until a native mapping is recorded
export function detectorThreadColor(threadId: string | null): string {
  if (threadId === null) return "detector-thread-unknown";
  let hash = 0;
  for (const character of threadId) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0;
  return `detector-thread-${hash % 6}`;
}

export function detectorAccessLabels(item: DetectorAccess): { mode: string; thread: string; summary: string } {
  const mode = `${item.atomic ? "Atomic " : ""}${item.mode === "read" ? "Read" : "Write"}`;
  const thread = item.threadId === null ? "unknown detector thread" : `detector thread ${boundedText(item.threadId, 80)}`;
  return { mode, thread, summary: `${mode} · ${item.size} bytes · ${thread}` };
}

export function detectorFrameLabel(frame: DetectorFrame, full = false): string {
  const file = full ? frame.file : frame.file?.split(/[\\/]/).at(-1);
  const location = file ? `${boundedText(file, full ? 2048 : 100)}${frame.line === null ? "" : `:${frame.line}${frame.column === null ? "" : `:${frame.column}`}`}` : "source unavailable";
  return `${boundedText(frame.function ?? "Unknown function", full ? 512 : 100)} · ${location}`;
}

export function compactDetectorFrames(frames: readonly DetectorFrame[]): readonly DetectorFrame[] {
  const top = frames[0];
  if (!top) return [];
  // Keep the reported access visible when only a later caller has captured source
  const caller = frames.slice(1).find((frame) => frame.sourceId !== null && frame.range !== null);
  return caller ? [top, caller] : [top];
}

export function appendDetectorAccessSource(row: HTMLElement, access: DetectorAccess,
  sourceLink: (frame: DetectorFrame) => HTMLButtonElement): void {
  const frames = compactDetectorFrames(access.frames);
  const top = frames[0];
  const captured = frames.find((frame) => frame.sourceId !== null && frame.range !== null);
  if (top && top !== captured) row.append(element("p", `Reported access · ${detectorFrameLabel(top)}`));
  if (!captured) {
    row.append(element("p", "Application source unavailable"));
    return;
  }
  if (top !== captured) row.append(element("p", "Recorded caller source"));
  const link = sourceLink(captured);
  link.setAttribute("aria-label", "Show source · " + detectorAccessLabels(access).summary + " · " + link.textContent);
  row.append(link);
}
