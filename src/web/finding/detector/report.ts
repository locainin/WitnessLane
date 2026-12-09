// Displays detector reports and their supporting evidence
// Links report selections to source and focused scenes
// Keeps reported findings distinct from recorded events

import type { CompanionRecording } from "../../../core/recording/companion";
import type { Picture, ReportStep } from "../../interaction/picture";
import type { RetainedFailedCheck } from "../../../core/evidence/failed-checks";
import type { TraceEvent, ValidatedTrace } from "../../../core/trace";
import { detectorCoverageIncomplete } from "../../../core/recording/native";
import type { DetectorReport, RecordedSourceMap, NativeRecordingBundle, RawCaptureChannels, RecordedOutput, ValidatedNativeTrace } from "../../../core/recording/native";
import type { NativeWaitCycle } from "../../../core/wait/native/analysis";
import { reviewWaitReportCycles, unqualifiedPthreadMutexes } from "../../../core/mutex/native/custody";
import { decodeNativeChannel } from "../../../core/journal/records";
import { nativeHistory } from "../../../core/journal/history";
import type { AddressSpan } from "../../../core/replay/evidence-query";
import { boundedText, element, language } from "../../display";
import { action } from "../../event-display";
import { accessStack, accessSummary, waitCycle } from "./report-evidence";
import { DetectorSourceNavigation } from "./report-source";
import { FindingScene } from "./scene";
import { nativeHistoryView } from "./history/view";
import { pendingLockScene } from "./history/pending-scene";
import { recordingCoverage } from "../../review/recording-coverage";
import { evidenceAuthority } from "../../../core/authority";

function hasOutput(output: RecordedOutput | undefined): output is RecordedOutput {
  return !!output && !!(output.stdout || output.stderr || output.truncated.stdout || output.truncated.stderr);
}

function programOutput(output: RecordedOutput, showOutcome: boolean): HTMLDetailsElement {
  const details = element("details");
  // A short result can be read beside the exit status without opening the raw journal
  details.open = showOutcome && output.stdout.length + output.stderr.length <= 320;
  details.append(element("summary", "Program output"));
  for (const name of ["stdout", "stderr"] as const) {
    if (!output[name] && !output.truncated[name]) continue;
    details.append(element("h3", `${name}${output.truncated[name] ? " · truncated" : ""}`), element("pre", output[name]));
  }
  return details;
}

function rawChannel(label: string, channel: RawCaptureChannels["events"]): HTMLDetailsElement {
  const details = element("details");
  const summary = `${label} · entire capture${channel.truncated ? " · partial" : ""}`;
  const pre = element("pre");
  // Large raw streams are rendered only after their disclosure is opened
  details.addEventListener("toggle", () => { if (details.open && !pre.textContent) pre.textContent = channel.text; });
  details.append(element("summary", summary), element("p", "Untrusted raw capture data; it is not a validated event timeline."), pre);
  return details;
}

// Detector reports describe the whole run, independently of the event cursor
export class DetectorReports {
  readonly host = element("section");
  readonly coverage = element("div");
  private readonly disclosure = element("details");
  private readonly retainedChecks = element("details");
  private retainedChecksList = new Map<number, { picture: Picture; heading: HTMLElement }>();
  private readonly content = element("div");
  private reports: readonly DetectorReport[] = [];
  private trace: ValidatedTrace | null = null;
  private evidence: NativeRecordingBundle | undefined;
  private sourceMaps: readonly RecordedSourceMap[] | undefined;
  private detectorChannel = false;
  private index = -1;
  private cycleIndex = 0;
  private readonly sourceNavigation: DetectorSourceNavigation;
  private readonly findingScene: FindingScene;
  private deadlineStatus: HTMLElement | null = null;
  private processUnproved = false;
  readonly scene: HTMLElement;

  constructor(matches: (range: AddressSpan) => boolean, follow: (range: AddressSpan) => void,
    private readonly present: (step: ReportStep | Picture | null, reopen?: () => void) => void, private readonly selectEvent: (event: TraceEvent) => void,
    private readonly prepareNavigation: () => void, private readonly reportSelected: (index: number, cycleIndex: number, context: boolean) => void,
    focusingFinding: () => boolean) {
    this.sourceNavigation = new DetectorSourceNavigation(() => ({ trace: this.trace, sourceMaps: this.sourceMaps }), this.host,
      prepareNavigation, focusingFinding, () => this.findingScene.evidencePane, (index, cycleIndex) => this.showReport(index, cycleIndex));
    this.findingScene = new FindingScene((index, cycleIndex) => this.showReport(index, cycleIndex),
      (index, frame, cycleIndex) => this.sourceNavigation.frameLink(frame, index, cycleIndex), matches, follow, (step) => {
        this.clearFocusSource();
        present(step);
      }, prepareNavigation);
    this.scene = this.findingScene.host;
    this.host.className = "pinned-subject detector-report";
    this.host.setAttribute("aria-label", "Detector reports");
    this.host.hidden = true;
    this.coverage.hidden = true;
    this.disclosure.addEventListener("toggle", () => {
      if (this.disclosure.open && !this.content.hasChildNodes()) this.showReport(Math.max(0, this.index), this.cycleIndex);
    });
  }

  set(trace: ValidatedTrace, evidence?: NativeRecordingBundle, checks: readonly RetainedFailedCheck[] = [], companion?: CompanionRecording) {
    const { bundle } = trace;
    const { reports: capturedReports = [], output, rawChannels: channels, sourceMaps } = evidence ?? {};
    const untrusted = !evidenceAuthority(trace, evidence).processComplete;
    this.processUnproved = untrusted;
    const bound = "envelope" in trace && (trace as ValidatedNativeTrace).envelope === evidence && evidence?.timeline === bundle;
    const reports = bound ? capturedReports : [];
    // Lock-order text describes past acquisitions rather than a current wait
    const detectorText = channels?.tsan?.text ?? (evidence?.observationProfile === "observe" ? "" : output?.stderr ?? "");
    const historicalAdvisory = !untrusted && /^WARNING: ThreadSanitizer: lock-order-inversion(?:\s|$)/m.test(detectorText);
    this.sourceNavigation.set(evidence?.compilerInventory);
    this.content.replaceChildren();
    this.reports = reports; this.trace = trace; this.index = reports.length ? 0 : -1; this.cycleIndex = 0;
    this.evidence = evidence;
    this.sourceMaps = sourceMaps;
    this.detectorChannel = !!channels?.tsan;
    const sites = new Set(bundle.siteMap.map((site) => site.id));
    const journal = !untrusted && channels ? decodeNativeChannel(channels.native, sites) : undefined;
    const unqualified = unqualifiedPthreadMutexes(journal?.records ?? [], evidence);
    const history = !untrusted && channels && !channels.native.truncated && channels.native.text
      ? nativeHistory(channels.native, sites, unqualified) : null;
    const context = history && nativeHistoryView(history, (id, label) => this.sourceNavigation.siteLink(id, label));
    // A deadline scene is journal context, not a supervisor wait report
    const fallback = !reports.length && evidence?.timeline.supervisor.termination === "timeout" && history?.pendingLocks.length
      ? pendingLockScene(history.pendingLocks, (id, label) => this.sourceNavigation.siteLink(id, label), () => {
        if (context) { context.open = true; context.scrollIntoView({ block: "nearest" }); }
      }, history.limited) : null;
    this.findingScene.set(reports, trace, fallback, this.detectorChannel, evidence, untrusted);
    this.host.replaceChildren();
    this.host.hidden = false;
    this.deadlineStatus = null;
    this.showRetainedChecks(bound ? checks : [], bundle);
    if (untrusted) this.host.append(element("p", evidence?.processBoundaryMarker?.observed
      ? "Process boundary observed; application evidence was withheld. Raw channels remain available for diagnosis."
      : "Process boundary coverage is unproved; retained results are diagnostics. Raw channels remain available for diagnosis."));
    if (reports.length) {
      this.disclosure.open = false;
      this.disclosure.replaceChildren(element("summary", `Detector reports · ${reports.length}`), this.content);
      this.host.append(this.disclosure);
    } else if (evidence) {
      this.host.append(element("p", untrusted ? "Detector results are withheld; raw diagnostics remain available."
        : evidence.observationProfile === "observe" ? companion ? "The separate ThreadSanitizer run status is shown in Automatic review." : "ThreadSanitizer disabled in this execution. Separate run status unavailable." : detectorCoverageIncomplete(evidence, trace)
        ? "No validated detector report. Detector coverage is incomplete."
        : historicalAdvisory ? "No validated race or wait report in this recording." : "No detector report in this recording."));
      if (channels?.tsan) {
        // These producer snapshots describe the capture build, not every module the target ran
        const languages = (["c", "rust"] as const)
          .filter((id) => bundle.sources.some((source) => source.id === id)).map(language);
        if (languages.length) this.host.append(element("p", `Recorded application sources · ${languages.join(" + ")}`));
        this.host.append(element("p", "ThreadSanitizer checks for data races in instrumented code. Runtime-built libraries may be outside coverage."));
      }
    }
    const { supervisor } = bundle;
    const showOutcome = !!evidence && !reports.length && !checks.length && supervisor.termination === "exited" && supervisor.code !== null
      && !bundle.events.some((event) => event.kind === "check");
    if (showOutcome) this.host.prepend(element("h2", `Program exited with status ${supervisor.code}`),
      element("p", untrusted ? "Application-check results are withheld. Exit status does not establish whether application invariants passed."
        : "No application-check result was recorded. Exit status does not establish whether application invariants passed."));
    if (supervisor.termination === "timeout") {
      const status = element("section");
      status.append(element("h2", "Capture ended at deadline"));
      this.deadlineStatus = status;
      this.host.prepend(status);
    }
    this.coverage.replaceChildren(recordingCoverage(trace, evidence, checks, (id, label, destination) => this.sourceNavigation.siteLink(id, label, destination), companion !== undefined));
    this.coverage.hidden = false;
    let detectorOutput = hasOutput(output) ? programOutput(output, showOutcome) : null;
    if (detectorOutput) this.host.append(detectorOutput);
    let channelGroup: HTMLDetailsElement | null = null;
    const diagnosticReports = untrusted && "diagnosticReports" in trace ? (trace as ValidatedNativeTrace).diagnosticReports : [];
    if (channels || diagnosticReports.length) {
      if (context) this.host.append(context);
      const raw = element("details");
      channelGroup = raw;
      raw.append(element("summary", "Recorded channels"));
      if (channels) raw.append(rawChannel("Raw event stream", channels.events),
        rawChannel("Raw lock observations", channels.native));
      if (channels?.failedChecks) raw.append(rawChannel("Raw failed checks", channels.failedChecks));
      for (const report of diagnosticReports) {
        raw.append(rawChannel(`Untrusted ${report.producer} report`, { text: report.text, truncated: false }));
      }
      if (channels?.tsan && (channels.tsan.text || channels.tsan.truncated)) {
        detectorOutput = rawChannel("Raw detector output", channels.tsan);
        raw.append(detectorOutput);
      }
      this.host.append(raw);
    }
    if (detectorOutput && historicalAdvisory) {
      const target = detectorOutput;
      const notice = element("p", "Historical lock-order advisory · Captured ThreadSanitizer-format text does not establish a current deadlock. ");
      notice.append(action("Show raw advisory", () => {
        if (channels?.tsan && channelGroup) channelGroup.open = true;
        target.open = true;
        target.scrollIntoView({ block: "nearest" });
      }));
      this.host.prepend(notice);
    }
    return evidence?.timeline.supervisor.termination === "timeout" && !reports.length ? history : null;

  }

  setFindingCount(count: number, analysis: "complete" | "unavailable" = "complete"): void {
    if (!this.deadlineStatus) return;
    if (analysis === "unavailable") {
      const known = count === 0 ? "No already-recorded navigation item is known."
        : `${count} already-recorded navigation ${count === 1 ? "item remains" : "items remain"} available.`;
      const unknown = this.processUnproved ? "The process-unproved diagnostic count is unknown"
        : "The native finding count is unknown";
      this.deadlineStatus.replaceChildren(element("h2", "Capture ended at deadline · Analysis unavailable"),
        element("p", `${known} ${unknown} because native analysis did not finish.`));
      return;
    }
    if (this.processUnproved) {
      this.deadlineStatus.replaceChildren(element("h2", "Capture ended at deadline · Findings withheld"),
        element("p", `${count} process-unproved ${count === 1 ? "diagnostic" : "diagnostics"} retained.`));
      return;
    }
    this.deadlineStatus.replaceChildren(element("h2", `Capture ended at deadline · ${count} ${count === 1 ? "finding" : "findings"} retained`));
    if (count === 0) this.deadlineStatus.append(element("p", "No finding was retained before the deadline. Replay shows partial observations."));
  }

  private showRetainedChecks(checks: readonly RetainedFailedCheck[], bundle: ValidatedTrace["bundle"]): void {
    this.retainedChecksList.clear();
    this.retainedChecks.replaceChildren();
    this.retainedChecks.open = false;
    if (!checks.length) return;
    const qualification = this.processUnproved ? " · process-unproved" : "";
    const title = element("summary", `Failed checks outside replay preview${qualification} · ${checks.length}`);
    this.retainedChecks.append(title, element("p", `These recorded checks have source and results. Their events are outside the replay preview${qualification}.`));
    this.retainedChecks.open = this.reports.length === 0;
    for (const [index, check] of checks.entries()) {
      const site = bundle.siteMap.find(({ id }) => id === check.site);
      const label = site?.label ?? check.site;
      const item = element("div");
      const result = site?.checkKind === "predicate" ? "Observed false · Expected true" : `Observed ${check.value} · Expected ${check.extra}`;
      const heading = element("h3", label);
      item.append(heading, element("p", result), element("p", `Thread ${check.tid} · Sequence ${check.seq}`));
      const source = site ? this.sourceNavigation.siteLink(check.site, "Open check source", item) : null;
      if (source) item.append(source);
      const picture: Picture = {
        title: `Recorded failed check${qualification}`,
        object: label,
        value: result,
        lanes: [{ thread: `Thread ${check.tid}`, source: `Recorded sequence ${check.seq}`,
          operations: ["Application check"], direction: "context", active: true,
          ...(source ? { select: () => source.click() } : {}) }],
        note: `Retained check outside the replay preview${qualification}`,
        finding: true, emphasis: true,
      };
      this.retainedChecksList.set(index, { picture, heading });
      this.retainedChecks.append(item);
    }
    this.host.append(this.retainedChecks);
  }

  showRetainedCheck(index: number, reopen: () => void): void {
    const entry = this.retainedChecksList.get(index);
    if (!entry) return;
    this.prepareNavigation();
    this.retainedChecks.open = true;
    this.present(entry.picture, reopen);
    entry.heading.tabIndex = -1;
    entry.heading.focus({ preventScroll: true });
    entry.heading.scrollIntoView({ block: "nearest" });
  }

  selectWaitEdge(reportId: string, cycle: NativeWaitCycle, index: number): void {
    this.findingScene.selectWaitEdge(reportId, cycle, index);
  }

  reactivateFinding(): void {
    if (!this.reports[this.index]) return;
    this.reportSelected(this.index, this.cycleIndex, false);
    this.findingScene.select(this.index, this.cycleIndex);
  }

  showRawReport(): void {
    this.showReport(this.index, this.cycleIndex);
    const raw = this.content.querySelector<HTMLDetailsElement>(".raw-finding-report");
    if (!raw) return;
    raw.open = true;
    const summary = raw.querySelector("summary");
    summary?.focus({ preventScroll: true });
    summary?.scrollIntoView({ block: "nearest" });
  }

  showReport(index: number, cycleIndex = 0, destination: "focus" | "context" = "context", restart = false): void {
    const report = this.reports[index];
    if (!report) return;
    this.prepareNavigation();
    this.index = index;
    this.cycleIndex = cycleIndex;
    this.reportSelected(index, cycleIndex, destination === "context");
    this.findingScene.select(index, cycleIndex, restart);
    this.sourceNavigation.clearSource();
    const qualified = report.kind === "active-wait-cycle" && this.trace && this.evidence
      ? reviewWaitReportCycles(this.trace, this.evidence, report.raw).length > 0 : false;
    const label = report.kind === "data-race" ? "Reported data race" : qualified
      ? this.processUnproved ? "Wait cycle diagnostic · process-unproved" : "Observed wait cycle" : "Historical wait report";
    const heading = element("h2", `${label} · ${index + 1} of ${this.reports.length}`);
    const note = element("p", this.processUnproved
      ? "Diagnostic · process-unproved. This report covers the whole capture; it is not a replay event."
      : "This report covers the whole capture; it is not a replay event.");
    this.content.replaceChildren(heading, note);
    if (report.kind === "data-race") {
      this.content.append(element("p", `Captured ThreadSanitizer-format diagnostic · Producer version claim: ${boundedText(report.producerVersion, 80)}`),
        element("p", this.detectorChannel
          ? "Detector output was captured separately from standard error. The target can write to the detector channel; the capture does not authenticate who wrote it."
          : "The target and runtime share standard error. The capture does not authenticate whether the target or runtime wrote it."));
      const configuration = element("details");
      const commands = this.trace?.bundle.commandAudit?.commands.filter(({ phase }) => phase === "build").map(({ argv }) => argv) ?? [];
      configuration.append(element("summary", "Recorded tool configuration"),
        element("p", `Capture profile · ${this.evidence?.observationProfile ?? "unavailable"}`),
        element("p", `Toolchain · ${this.trace?.bundle.toolchain ?? "unavailable"}`),
        element("p", "TSAN_OPTIONS · not recorded"));
      if (commands.length) configuration.append(element("p", "Recorded build commands · argument arrays"),
        element("pre", JSON.stringify(commands, null, 2)));
      else configuration.append(element("p", "Build commands · not recorded"));
      this.content.append(configuration);
    } else this.content.append(element("p", `${report.producer} · ${boundedText(report.producerVersion, 80)}`));
    if (report.kind === "data-race") {
      // Put both access summaries before either stack so they can be compared at a glance
      for (const item of report.accesses) this.content.append(accessSummary(report.runId, item,
        this.processUnproved ? null : this.trace, this.sourceMaps, (event) => this.selectEvent(event)));
      for (const item of report.accesses) this.content.append(accessStack(item, (frame) => this.sourceNavigation.frameLink(frame)));
    } else this.content.append(waitCycle(report.raw, cycleIndex, this.trace, this.evidence,
      (id, label) => this.sourceNavigation.siteLink(id, label, this.content)));
    this.sourceNavigation.mountReport(this.content);
    const raw = element("details"); raw.className = "raw-finding-report";
    raw.append(element("summary", "Raw detector report"), element("pre", report.raw));
    this.content.append(raw);
    this.disclosure.open = true;
    // Finding links open the walkthrough, while context and source links keep the full report destination
    if (destination === "focus") this.findingScene.revealHeading();
    else {
      heading.tabIndex = -1; heading.focus({ preventScroll: true });
      this.host.scrollIntoView({ block: "nearest" });
    }
  }

  clearFocusSource(): void {
    this.sourceNavigation.clearFocusSource();
  }

  dispose(): void {
    this.findingScene.dispose();
    this.sourceNavigation.set(undefined);
    this.reports = [];
    this.retainedChecksList.clear();
    this.trace = null;
    this.evidence = undefined;
    this.sourceMaps = undefined;
    this.deadlineStatus = null;
    this.content.replaceChildren();
    this.host.replaceChildren();
  }
}
