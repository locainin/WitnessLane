// Renders report access evidence, stack frames and wait-cycle details

import { reviewWaitReportCycles } from "../../../core/mutex/native/custody";
import type { DetectorAccess, DetectorFrame, NativeRecordingBundle, RecordedSourceMap } from "../../../core/recording/native";
import { correlateReportedAccess } from "../../../core/replay/evidence-query";
import type { TraceEvent, ValidatedTrace } from "../../../core/trace";
import { boundedText, element } from "../../display";
import { action } from "../../event-display";
import { compactDetectorFrames, detectorAccessLabels, detectorFrameLabel } from "./format";

export function accessSummary(runId: string, item: DetectorAccess, trace: ValidatedTrace | null,
  sourceMaps: readonly RecordedSourceMap[] | undefined, selectEvent: (event: TraceEvent) => void): HTMLElement {
  const section = element("section");
  section.append(element("h3", detectorAccessLabels(item).summary));
  section.append(element("p", `Reported address ${item.address}`));
  if (item.nativeThreadId !== null) section.append(element("p", `Reported native thread ${boundedText(item.nativeThreadId, 80)}`));
  // A missing trace means native observations must stay unlinked
  if (trace) showAccessObservations(section, trace, runId, item, sourceMaps, selectEvent);
  return section;
}

function showAccessObservations(section: HTMLElement, trace: ValidatedTrace, runId: string, item: DetectorAccess,
  sourceMaps: readonly RecordedSourceMap[] | undefined, selectEvent: (event: TraceEvent) => void): void {
  const result = correlateReportedAccess(trace, runId, item, sourceMaps);
  if (result.kind === "unavailable") {
    section.append(element("p", `Native replay unavailable · ${result.reason}`));
    return;
  }
  if (result.kind === "no-match") {
    section.append(element("p", "No matching native observation in the recorded coverage."));
    return;
  }
  const details = element("details");
  // Keep the full count while limiting the visible candidates
  const shown = result.events.slice(0, 8);
  details.append(element("summary", `Native observation candidates · ${result.events.length}`),
    element("p", "The report does not identify the exact event occurrence."));
  const list = element("ul");
  for (const event of shown) {
    const row = element("li");
    row.append(action(`Show candidate · thread sequence ${event.sequence}`, () => selectEvent(event)));
    list.append(row);
  }
  details.append(list);
  if (shown.length < result.events.length) details.append(element("p", `Showing the first ${shown.length} candidates.`));
  section.append(details);
}

export function accessStack(item: DetectorAccess, frameLink: (frame: DetectorFrame) => HTMLButtonElement): HTMLElement {
  const section = element("section");
  const { mode, thread } = detectorAccessLabels(item);
  section.setAttribute("aria-label", `${mode} · ${thread} · stack frames`);
  section.append(element("h4", `${mode} · ${thread} · stack frames`));
  // The compact stack keeps the reported frame and any mapped caller
  const summary = compactDetectorFrames(item.frames);
  if (!summary.some((frame) => frame.sourceId !== null && frame.range !== null)) {
    section.append(element("p", "Application source unavailable."));
  }
  if (summary.length) {
    const frames = element("ul");
    for (const frame of summary) frames.append(frameRow(frame, frameLink));
    section.append(frames);
  }
  if (item.frames.length > summary.length) {
    const details = element("details");
    const frames = element("ol");
    for (const frame of item.frames) frames.append(frameRow(frame, frameLink, true));
    details.append(element("summary", `All ${item.frames.length} stack frames`), frames);
    section.append(details);
  }
  return section;
}

function frameRow(frame: DetectorFrame, frameLink: (frame: DetectorFrame) => HTMLButtonElement, full = false): HTMLLIElement {
  const row = element("li");
  row.append(element("span", detectorFrameLabel(frame, full)));
  if (frame.sourceId !== null && frame.range !== null) {
    row.append(frameLink(frame));
  }
  return row;
}

export function waitCycle(raw: string, cycleIndex: number, trace: ValidatedTrace | null,
  evidence: NativeRecordingBundle | undefined, siteLink: (id: string, label: string) => HTMLButtonElement | null): HTMLElement {
  const result = element("section");
  result.append(element("p", "A captured snapshot comes from the supervisor; lock records come from a channel the target can write and may forge. Imported evidence is not authenticated. This interpretation assumes relevant lock operations were intercepted and external processes did not change these locks. Unobserved operations may change it; the snapshot does not prove futex queue membership."));
  const cycles = trace && evidence ? reviewWaitReportCycles(trace, evidence, raw) : [];
  if (!cycles.length) result.append(element("p", "The retained report lacks qualified mutex ownership; the original report is preserved below."));
  if (cycles.length > 1) result.append(element("p", `Cycle ${cycleIndex + 1} of ${cycles.length}`));
  // Keep the selected cycle separate from the other reported cycles
  const cycle = cycles[cycleIndex];
  for (const edge of cycle?.edges ?? []) {
    const isJoin = edge.mode === "thread-join";
    const part = element("section");
    part.append(
      element("h3", isJoin
        ? `Thread ${edge.waiterTid} is blocked joining thread ${edge.ownerTid}`
        : `Thread ${edge.waiterTid} has a pending request on lock ${edge.lockId}`),
      element("p", isJoin
        ? `Joined thread: thread ${edge.ownerTid} · process ${edge.pid} · ${edge.mode}`
        : `Last recorded owner: thread ${edge.ownerTid} · process ${edge.pid} · ${edge.mode}`),
    );
    for (const [label, id] of (isJoin
      ? [["join", edge.requestSite], ["thread entry", edge.acquisitionSite]]
      : [["request", edge.requestSite], ["acquisition", edge.acquisitionSite]]) as readonly [string, string][]) {
      const link = siteLink(id, `Show ${label} source`);
      if (link) part.append(link);
    }
    result.append(part);
  }
  return result;
}
