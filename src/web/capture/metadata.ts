// Formats capture settings and resource measurements
// Shows the retained archive budget and completeness
// Keeps raw archive details separate from replay data

import type { CaptureOptions, CaptureResources } from "../../core/capture/options";

function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${Number(value.toFixed(1))} ${units[unit]}`;
}

export function captureMetadata(options?: CaptureOptions, resources?: CaptureResources, separateCompanion = false): string {
  const lines: string[] = [];
  if (options) {
    const scope = options.focus?.kind === "atomic" ? "atomic operations"
      : options.focus?.kind === "source-lines" ? `lines ${options.focus.lines.join(", ")}` : "all supported operations";
    lines.push(`Capture settings · ${options.deadlineMs === undefined ? "default deadline" : `${options.deadlineMs / 1000} s`} · ${scope}`);
    if (options.profile) lines.push(`ThreadSanitizer in this execution · ${options.profile === "observe-tsan" ? "enabled" : "disabled"}`);
    if (options.archiveBytes) lines.push(`Requested raw archive · ${formatBytes(options.archiveBytes)}`);
  }
  if (separateCompanion) lines.push("Separate ThreadSanitizer run · see Automatic review");
  if (resources) {
    const memory = resources.memoryAvailableBytes === null ? "unknown" : formatBytes(resources.memoryAvailableBytes);
    const storage = resources.storageAvailableBytes === null ? "unknown" : formatBytes(resources.storageAvailableBytes);
    lines.push(`Available at capture · memory ${memory} · storage ${storage}`);
    lines.push(`Raw archive budget · ${formatBytes(resources.archiveBudgetBytes)}`);
    if (resources.archive) {
      lines.push(`Raw archive · ${formatBytes(resources.archive.bytes)} · ${resources.archive.truncated ? "truncated" : "all received bytes retained"}`);
      lines.push("Raw archive bytes are separate and not included in this recording.");
    }
  }
  return lines.join("\n");
}
