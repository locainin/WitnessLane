// Labels the detector channel without granting process authority

import type { DetectorObservation, DetectorStatus } from "../../core/coverage/detector";

const labels: Record<DetectorStatus, string> = {
  disabled: "", unavailable: "", reported: "", "no-report": "no report captured",
  incomplete: "incomplete", "runtime-failure": "runtime failure",
};

export function detectorOutcomeLabel(observation: DetectorObservation | null): string {
  if (!observation) return "";
  const label = labels[observation.channel];
  if (!label) return "";
  return ` · detector channel · ${label}${observation.truncated ? " · output truncated" : ""}${observation.termination === "timeout" ? " · run timed out" : ""}`;
}
