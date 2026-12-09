// Describes retained diagnostic coverage without treating silence as correctness
// Keeps detector-channel loss separate from native event loss

import type { NativeRecordingBundle } from "../recording/native";
import type { ValidatedTrace } from "../trace";
import { evidenceAuthority } from "../authority";
import { incompleteTsanCoverage, splitTsanReports } from "../evidence/tsan-report";

function unretainedDiagnostics(streams: readonly string[], retainedReports: number): boolean {
  const frequencies = streams.map((text) => {
    const reports = splitTsanReports(text);
    const counts = new Map<string, number>();
    for (const report of reports) {
      const key = report.trimEnd();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const warnings = [...text.matchAll(/WARNING: ThreadSanitizer/g)].length;
    return { counts, dangling: warnings > reports.length };
  });
  if (frequencies.some(({ dangling }) => dangling)) return true;
  const reports = new Set(frequencies.flatMap(({ counts }) => [...counts.keys()]));
  let distinctOccurrences = 0;
  for (const report of reports) {
    distinctOccurrences += Math.max(...frequencies.map(({ counts }) => counts.get(report) ?? 0));
  }
  return distinctOccurrences > retainedReports;
}

export type DetectorStatus = "disabled" | "unavailable" | "runtime-failure" | "incomplete" | "reported" | "no-report";

export type DetectorObservation = Readonly<{
  channel: DetectorStatus;
  termination: NativeRecordingBundle["timeline"]["supervisor"]["termination"];
  truncated: boolean;
}>;

// Classifies channel contents after validation without granting evidence authority
export function detectorChannelStatus(recording: NativeRecordingBundle): DetectorStatus {
  if (recording.observationProfile === "observe") return "disabled";
  const channel = recording.rawChannels?.tsan ?? { text: recording.output.stderr, truncated: recording.output.truncated.stderr };
  const count = recording.reports.filter(({ kind }) => kind === "data-race").length;
  // Startup errors can precede creation of the separate log channel
  if (recording.output.stderr.includes("FATAL: ThreadSanitizer") || channel.text.includes("FATAL: ThreadSanitizer")) return "runtime-failure";
  const { termination, code } = recording.timeline.supervisor;
  const channelIncomplete = incompleteTsanCoverage(channel.text, channel.truncated, count)
    || unretainedDiagnostics([channel.text, recording.output.stderr], count);
  // Older recordings may not say whether the detector ran at all
  if (!recording.observationProfile && !recording.rawChannels?.tsan && count === 0 && code !== "66" && !channelIncomplete) return "unavailable";
  const successfulDetectorExit = code === "0" || (count > 0 && code === "66");
  if ((recording.observationProfile === "observe-tsan" && !recording.rawChannels?.tsan)
    || recording.output.truncated.stderr
    || termination !== "exited" || !successfulDetectorExit
    || channelIncomplete) return "incomplete";
  return count > 0 ? "reported" : "no-report";
}

// Preserve channel and termination facts even when process coverage is unproved
export function assessDetector(recording: NativeRecordingBundle, trace?: ValidatedTrace) {
  const channel = detectorChannelStatus(recording);
  const observation: DetectorObservation = Object.freeze({ channel, termination: recording.timeline.supervisor.termination,
    truncated: channel !== "disabled" && (recording.output.truncated.stderr || recording.rawChannels?.tsan?.truncated === true) });
  const process = trace ? evidenceAuthority(trace, recording).assessment : { status: "incomplete" as const, reasons: ["missing-recording" as const] };
  // Runtime failure remains a failure even when the execution's process coverage is unproved
  const status = channel !== "disabled" && channel !== "runtime-failure" && process.status === "incomplete" ? "incomplete" : channel;
  return { status, observation, process };
}

export function detectorStatus(recording: NativeRecordingBundle, trace?: ValidatedTrace): DetectorStatus {
  return assessDetector(recording, trace).status;
}

export function detectorCoverageIncomplete(recording: NativeRecordingBundle, trace?: ValidatedTrace): boolean {
  const status = detectorStatus(recording, trace);
  return status === "incomplete" || status === "runtime-failure";
}
