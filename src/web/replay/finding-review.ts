// Owns finding navigation and the review results for one recording
// Keeps the selected finding stable when delayed review changes the order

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
  private pending = false;

  constructor(private readonly actions: FindingReviewActions) {
    this.automatic = new AutomaticReview(actions.openSite);
  }

  prepare(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined, checks: readonly RetainedFailedCheck[] | undefined): void {
    this.evidence = evidence;
    this.checks = checks;
    this.raceStorage = undefined;
    this.targets = recordedTargets(trace, recordedFindings(trace, evidence, checks));
    const firstReport = this.targets.findIndex((finding) => finding.kind === "report" && finding.index === 0);
    this.active = firstReport < 0 ? null : firstReport;
  }

  start(companion: CompanionRecording | undefined, provenance: "imported" | "captured"): void {
    const trace = this.actions.trace();
    if (!trace) return;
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
    this.targets = recordedTargets(trace, findings);
    // A report without a cycle selects its first cycle after review
    const reportIndex = previous?.kind === "report" ? previous.index : previous === undefined ? selectedIndex : null;
    const active = previous ? this.targets.findIndex((item) => sameFinding(item, previous)) : reportIndex !== null
      ? this.targets.findIndex((item) => item.kind === "report" && item.index === reportIndex) : -1;
    this.active = active < 0 ? null : active;
  }

  private updateList(trace: ValidatedTrace): void {
    this.automatic.setFindings(this.targets.map((item) => {
      const title = () => item.kind === "native" && item.finding.checkId === "data-race"
        ? raceFindingListTitle(trace, this.evidence, item.finding, this.raceStorage ??= qualifiedStaticStorage(trace, this.evidence))
        : item.kind === "native" ? `${item.finding.title}${item.qualification ? " · process-unproved" : ""}`
        : item.kind === "report" ? (this.evidence?.reports[item.index]?.kind === "data-race"
          ? item.qualification ? "External data race report · process-unproved" : "Reported data race"
          : item.qualification ? "Wait cycle diagnostic · process-unproved" : "Observed wait cycle")
        : item.kind === "retained" ? item.qualification ? "Recorded failed check · process-unproved" : "Retained failed check"
        : item.qualification ? `Recorded failed check · process-unproved · Event ${item.position}` : `Failed check · Event ${item.position}`;
      const companion = item.kind === "report" && this.evidence?.reports[item.index]?.kind === "data-race";
      const identity = item.kind === "report" ? [item.kind, item.index, item.cycleIndex ?? 0]
        : item.kind === "retained" ? [item.kind, item.index]
        : item.kind === "event" ? [item.kind, item.position] : [item.kind, item.finding.checkId, item.finding.id];
      return { key: JSON.stringify(identity), title, companion, open: () => {
        if (this.actions.trace() !== trace) return;
        const index = this.targets.indexOf(item);
        if (index >= 0) this.actions.open(index, item);
      } };
    }));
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
