// Owns finding navigation and the review results for one recording
// Keeps the selected finding stable when delayed review changes the order

import { assertNever } from "../../core/assert-never";
import type { RetainedFailedCheck } from "../../core/evidence/failed-checks";
import { qualifiedStaticStorage } from "../../core/race/recorded/storage";
import type { CompanionRecording } from "../../core/recording/companion";
import type { NativeRecordingBundle } from "../../core/recording/native";
import { recordedFindings, type TimelineReview } from "../../core/review/findings";
import type { ValidatedTrace } from "../../core/trace";
import { action as button } from "../event-display";
import { findingOrder, recordedTargets, sameFinding, type FindingTarget } from "../finding/position";
import { raceFindingListTitle } from "../finding/race/view";
import { AutomaticReview } from "../review/automatic-review";

interface FindingReviewActions {
  readonly trace: () => ValidatedTrace | null;
  readonly cursor: () => number;
  readonly flush: () => void;
  readonly open: (index: number, finding: FindingTarget, first?: boolean) => void;
  readonly openSite: (id: string) => void;
  readonly onResults: (analysis: "complete" | "unavailable") => void;
}

export class FindingReview {
  readonly automatic: AutomaticReview;
  readonly first = button("Jump to first finding", () => this.navigate(true));
  readonly previous = button("Previous finding", () => this.navigatePrevious());
  readonly next = button("Next finding", () => this.navigate(false));
  targets: FindingTarget[] = [];
  active: number | null = null;
  evidence: NativeRecordingBundle | undefined;
  checks: readonly RetainedFailedCheck[] | undefined;
  raceStorage: ReturnType<typeof qualifiedStaticStorage> | undefined;
  private companion: CompanionRecording | undefined;
  private pending = false;

  constructor(private readonly actions: FindingReviewActions) {
    this.automatic = new AutomaticReview(actions.openSite);
  }

  get primaryTargetCount(): number {
    return this.targets.filter((target) => target.kind !== "companion-report").length;
  }

  prepare(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined, checks: readonly RetainedFailedCheck[] | undefined,
    companion?: CompanionRecording): void {
    this.evidence = evidence;
    this.checks = checks;
    this.companion = companion;
    this.raceStorage = undefined;
    this.targets = recordedTargets(trace, recordedFindings(trace, evidence, checks), companion);
    const firstReport = this.targets.findIndex((finding) => finding.kind === "report" && finding.index === 0);
    this.active = firstReport < 0 ? null : firstReport;
  }

  start(companion: CompanionRecording | undefined, provenance: "imported" | "captured"): void {
    const trace = this.actions.trace();
    if (!trace) return;
    this.companion = companion;
    // Native diagnostics can change which finding comes first
    this.pending = true;
    this.automatic.open({ trace, evidence: this.evidence, checks: this.checks }, (result) => {
      if (this.actions.trace() !== trace) return;
      this.pending = false;
      this.applyFindings(trace, result?.findings ?? recordedFindings(trace, this.evidence, this.checks));
      this.actions.onResults(result ? "complete" : "unavailable");
      this.refresh();
      this.updateList(trace);
    }, companion, provenance);
    this.refresh();
    this.updateList(trace);
  }

  private applyFindings(trace: ValidatedTrace, findings: TimelineReview["findings"]): void {
    const selectedIndex = this.active;
    const previous = selectedIndex === null ? undefined : this.targets[selectedIndex];
    this.targets = recordedTargets(trace, findings, this.companion);
    // A report without a cycle selects its first cycle after review
    const reportIndex = previous?.kind === "report" ? previous.index : previous === undefined ? selectedIndex : null;
    const active = previous ? this.targets.findIndex((item) => sameFinding(item, previous)) : reportIndex !== null
      ? this.targets.findIndex((item) => item.kind === "report" && item.index === reportIndex) : -1;
    this.active = active < 0 ? null : active;
  }

  private reportTitle(index: number, qualification: "process-unproved" | undefined): string {
    const report = this.evidence?.reports[index];
    if (!report) return qualification ? "Detector report · process-unproved" : "Detector report";
    switch (report.kind) {
      case "data-race":
        return qualification ? "External data race report · process-unproved" : "Reported data race";
      case "active-wait-cycle":
        return qualification ? "Wait cycle diagnostic · process-unproved" : "Observed wait cycle";
      default:
        return assertNever(report, "DetectorReport");
    }
  }

  private describeTarget(trace: ValidatedTrace, item: FindingTarget): { readonly key: string; readonly title: () => string; readonly companion: boolean } | null {
    switch (item.kind) {
      case "companion-report":
        // Separate-run reports are rendered inside AutomaticReview's dedicated companion disclosure
        return null;
      case "native":
        return {
          key: JSON.stringify([item.kind, item.finding.checkId, item.finding.id]),
          title: () => item.finding.checkId === "data-race"
            ? raceFindingListTitle(trace, this.evidence, item.finding, this.raceStorage ??= qualifiedStaticStorage(trace, this.evidence))
            : `${item.finding.title}${item.qualification ? " · process-unproved" : ""}`,
          companion: false,
        };
      case "report":
        return {
          key: JSON.stringify([item.kind, item.index, item.cycleIndex ?? 0]),
          title: () => this.reportTitle(item.index, item.qualification),
          companion: this.evidence?.reports[item.index]?.kind === "data-race",
        };
      case "retained":
        return {
          key: JSON.stringify([item.kind, item.index]),
          title: () => item.qualification ? "Recorded failed check · process-unproved" : "Retained failed check",
          companion: false,
        };
      case "event":
        return {
          key: JSON.stringify([item.kind, item.position]),
          title: () => item.qualification ? `Recorded failed check · process-unproved · Event ${item.position}` : `Failed check · Event ${item.position}`,
          companion: false,
        };
      default:
        return assertNever(item, "FindingTarget");
    }
  }

  private updateList(trace: ValidatedTrace): void {
    const links = [];
    for (const item of this.targets) {
      const described = this.describeTarget(trace, item);
      if (!described) continue;
      links.push({
        ...described,
        open: () => {
          if (this.actions.trace() !== trace) return;
          const index = this.targets.indexOf(item);
          if (index >= 0) this.actions.open(index, item);
        },
      });
    }
    this.automatic.setFindings(links);
  }

  private nextIndex(): number {
    // Manual seek resumes discovery from the current replay position
    // A report has no event position but is reachable from the start
    const cursor = this.actions.cursor();
    return this.active === null
      ? this.targets.findIndex((finding) => (cursor === 0 && finding.kind === "report") || findingOrder(finding) > cursor)
      : this.active + 1;
  }

  private previousIndex(): number {
    return this.active === null
      ? this.targets.findLastIndex((finding) => findingOrder(finding) < this.actions.cursor())
      : this.active - 1;
  }

  refresh(): void {
    const next = this.nextIndex();
    this.first.disabled = this.pending || this.targets.length === 0;
    if (this.pending) {
      this.first.setAttribute("aria-description", "Review in progress");
      this.first.title = "Review in progress";
    } else {
      this.first.removeAttribute("aria-description");
      this.first.removeAttribute("title");
    }
    this.previous.disabled = this.previousIndex() < 0;
    this.next.disabled = next < 0 || next >= this.targets.length;
  }

  private navigatePrevious(): void {
    this.actions.flush();
    const index = this.previousIndex();
    const finding = this.targets[index];
    if (finding) this.actions.open(index, finding);
  }

  private navigate(first: boolean): void {
    this.actions.flush();
    const index = first ? 0 : this.nextIndex();
    const finding = this.targets[index];
    if (finding) this.actions.open(index, finding, first);
  }

  dispose(): void {
    this.automatic.dispose();
  }
}
