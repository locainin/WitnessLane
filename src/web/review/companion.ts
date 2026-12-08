// Presents detector results from a separate execution
// Retains report text and run identity without joining native events
// Keeps skipped and incomplete captures explicit

import type { CompanionRecording } from "../../core/recording/companion";
import { processBoundaryCoverageGap } from "../../core/coverage/process-boundary";
import { detectorAccessLabels, detectorFrameLabel } from "../finding/detector/format";
import { element } from "../display";
import { detectorOutcomeLabel } from "./detector-outcome";

function companionLabel(companion: CompanionRecording, untrusted: boolean): string {
  if ("reason" in companion) {
    return `TSan separate run ${companion.status} · ${companion.reason}`;
  }
  if (companion.status === "running") return "TSan separate run · outcome not retained (run was in progress)";
  if (untrusted) {
    const count = companion.trace.reports.filter(({ kind }) => kind === "data-race").length;
    const outcome = detectorOutcomeLabel(companion.detector);
    return `TSan separate run · untrusted diagnostics · ${count} process-unproved race ${count === 1 ? "report" : "reports"}${outcome}`;
  }
  const count = companion.trace.reports.filter(({ kind }) => kind === "data-race").length;
  const outcome = detectorOutcomeLabel(companion.detector);
  return `TSan separate run · ${count} retained race ${count === 1 ? "report" : "reports"}${outcome}`;
}

export function companionView(companion: CompanionRecording): HTMLElement {
  const section = element("section");
  section.setAttribute("aria-label", "Separate ThreadSanitizer run");
  const untrusted = "trace" in companion && processBoundaryCoverageGap(companion.trace.envelope, companion.trace);
  const label = companionLabel(companion, untrusted);
  if (!("runId" in companion)) {
    section.append(element("p", label));
    return section;
  }
  const evidence = element("details");
  section.append(evidence);
  evidence.append(element("summary", label), element("p", `Run ${companion.runId} · separate execution`));
  if (!("trace" in companion)) return section;
  evidence.append(element("p", untrusted
    ? "Process coverage is unproved. These external diagnostics describe a separate execution; its events and addresses are not linked to the native run."
    : "These reports describe the separate execution. Its events and addresses are not linked to the native run."));
  const reports = companion.trace.reports.filter((report) => report.kind === "data-race");
  for (const [index, report] of reports.entries()) {
    const details = element("details");
    const accesses = report.accesses.map((access) => {
      const frame = access.frames[0];
      return frame ? `${detectorAccessLabels(access).mode} ${detectorFrameLabel(frame)}` : detectorAccessLabels(access).summary;
    });
    details.append(element("summary", [`ThreadSanitizer report ${index + 1}${untrusted ? " · process-unproved" : ""}`, accesses.join(" ↔ ")].filter(Boolean).join(" · ")),
      element("pre", report.raw));
    evidence.append(details);
  }
  const { output, rawChannels } = companion.trace.envelope;
  for (const [label, channel] of [
    ["Separate run stderr", { text: output.stderr, truncated: output.truncated.stderr }],
    ["Raw ThreadSanitizer output", rawChannels?.tsan],
  ] as const) {
    if (!channel || (!channel.text && !channel.truncated)) continue;
    const details = element("details");
    details.append(element("summary", label));
    if (channel.truncated) details.append(element("p", "Output was truncated."));
    if (channel.text) details.append(element("pre", channel.text));
    evidence.append(details);
  }
  if (untrusted) for (const report of companion.trace.diagnosticReports) {
    const details = element("details");
    details.append(element("summary", `Untrusted ${report.producer} report`), element("pre", report.text));
    evidence.append(details);
  }
  return section;
}
