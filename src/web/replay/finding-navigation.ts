// Routes review findings to their replay and evidence presentations
// Keeps journal context tied to the current recording and review results

import type { NativeWaitCycle } from "../../core/wait/native/analysis";
import type { NativeFinding } from "../../core/review/check-registry";
import type { ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import { journalFindingContexts, sameFinding, type FindingTarget, type JournalFindingContext } from "../finding/position";
import type { DetectorReports } from "../finding/detector/report";
import type { InteractionCanvas } from "../interaction/canvas";
import type { Picture } from "../interaction/picture";
import type { FindingPresentation } from "./finding-presentation";
import type { FindingReview } from "./finding-review";
import type { FindingWorkspace } from "./finding-workspace";
import type { ReplayGraph } from "./graph";
import type { ReplayInspector } from "./inspector";
import type { LoopControls } from "./loop-controls";

interface FindingNavigationViews {
  readonly container: HTMLElement;
  readonly flow: InteractionCanvas;
  readonly review: FindingReview;
  readonly presentation: FindingPresentation;
  readonly workspace: FindingWorkspace;
  readonly reports: DetectorReports;
  readonly inspector: ReplayInspector;
  readonly loop: LoopControls;
  readonly graph: ReplayGraph;
}

interface FindingNavigationActions {
  readonly trace: () => ValidatedTrace | null;
  readonly cursor: () => number;
  readonly begin: () => void;
  readonly pause: () => void;
  readonly seek: (position: number) => void;
  readonly seekFinding: (position: number) => void;
  readonly presentRace: (trace: ValidatedTrace, finding: NativeFinding, reopen: () => void) => void;
  readonly presentWaitCycle: (trace: ValidatedTrace, finding: NativeFinding, cycle: NativeWaitCycle,
    reopen: () => void, onSelectEdge: (index: number) => void) => void;
  readonly presentMutexMisuse: (trace: ValidatedTrace, finding: NativeFinding,
    detail: Extract<NonNullable<NativeFinding["detail"]>, { readonly kind: "mutex" }>, reopen: () => void) => void;
  readonly nativePicture: (trace: ValidatedTrace, finding: NativeFinding) => Picture | null;
  readonly selectSite: (id: string) => void;
  readonly revealSource: () => void;
}

export class FindingNavigation {
  private journalContexts: ReadonlyMap<string, JournalFindingContext> | null = null;

  constructor(private readonly views: FindingNavigationViews, private readonly actions: FindingNavigationActions) {}

  clearJournalContexts(): void { this.journalContexts = null; }

  private ensureJournalContexts(trace: ValidatedTrace): ReadonlyMap<string, JournalFindingContext> {
    if (!this.journalContexts) {
      const { review } = this.views;
      this.journalContexts = journalFindingContexts(trace, review.evidence,
        review.targets.flatMap((item) => item.kind === "native" && item.finding.detail?.kind === "mutex" ? [item.finding] : []));
    }
    return this.journalContexts;
  }

  // Finds a native finding associated with this replay cursor for step-through and playback pause
  findingAtCursor(trace: ValidatedTrace, cursor: number): { readonly index: number; readonly target: Extract<FindingTarget, { kind: "native" }> } | undefined {
    const { targets } = this.views.review;
    for (const [index, target] of targets.entries()) {
      if (target.kind === "native" && target.position === cursor) return { index, target };
    }
    if (cursor <= 0) return undefined;
    const atEnd = cursor === trace.orderedEvents.length;
    let unpositionedMutex: { readonly index: number; readonly target: Extract<FindingTarget, { kind: "native" }> } | undefined;
    for (const [index, target] of targets.entries()) {
      if (target.kind !== "native") continue;
      const detail = target.finding.detail;
      if (detail?.kind === "mutex") {
        const context = this.ensureJournalContexts(trace).get(target.finding.id);
        if (context?.position === cursor) return { index, target };
        if (!context && atEnd && !unpositionedMutex) unpositionedMutex = { index, target };
      } else if (detail?.kind === "wait-cycle" && atEnd) {
        return { index, target };
      }
    }
    return unpositionedMutex;
  }

  reactivateReport(): void {
    const { container, reports, workspace } = this.views;
    this.actions.begin();
    container.setAttribute("data-finding-report", "");
    // The selected report owns its saved walkthrough step
    reports.reactivateFinding();
    workspace.showReportAction(true);
    this.frame();
  }

  frame(): void {
    const { review, presentation, graph } = this.views;
    const trace = this.actions.trace();
    const target = review.active === null ? undefined : review.targets[review.active];
    if (trace && target && graph.view) {
      presentation.frame(trace, target, graph.view, review.checks, review.evidence);
    }
  }

  private reactivateTarget(trace: ValidatedTrace, finding: FindingTarget): void {
    // Retired scene actions cannot open a finding in a replacement recording
    if (this.actions.trace() !== trace) return;
    const { review } = this.views;
    const current = review.targets.findIndex((item) => sameFinding(item, finding));
    if (current >= 0) this.open(current, review.targets[current]!);
  }

  open(index: number, finding: FindingTarget, jumpToFirst = false): void {
    const { container, flow, review, presentation, workspace, reports, inspector, loop } = this.views;
    this.actions.begin();
    container.toggleAttribute("data-finding-report", finding.kind === "report");
    this.actions.pause();
    presentation.clear();
    if (finding.kind !== "report") reports.scene.hidden = true;
    if (finding.kind === "report") {
      // A qualified wait snapshot has its own steps, separate from replay events
      const snapshotTrace = jumpToFirst && finding.cycleIndex !== undefined ? this.actions.trace() : null;
      if (snapshotTrace) this.actions.seek(snapshotTrace.orderedEvents.length);
      reports.showReport(finding.index, finding.cycleIndex, "focus", snapshotTrace !== null);
      if (snapshotTrace && presentation.hasSnapshot) {
        presentation.showContext(snapshotTrace.orderedEvents.length
          ? `Replay context: Event ${this.actions.cursor()} is the last retained replay event. The snapshot is separate and has no verified replay position.`
          : "No replay events were retained. The snapshot has its own evidence steps.");
      }
    }
    if (finding.kind === "event") {
      flow.showEvent();
      this.actions.seekFinding(finding.position);
    }
    const trace = this.actions.trace();
    if (finding.kind === "retained" && trace) {
      inspector.show("review");
      reports.showRetainedCheck(finding.index, () => this.reactivateTarget(trace, finding));
    }
    if (finding.kind === "native" && trace) {
      flow.showEvent();
      if (finding.finding.checkId === "data-race") {
        if (finding.position !== undefined) this.actions.seekFinding(finding.position);
        if (review.active !== index || !flow.showingFindingContent) {
          this.actions.presentRace(trace, finding.finding, () => this.reactivateTarget(trace, finding));
        }
      } else if (finding.finding.detail?.kind === "wait-cycle") {
        const cycle = finding.finding.detail.cycle;
        // Jumping to a stopped deadlock moves the replay slider to the final retained event
        if (jumpToFirst) this.actions.seek(trace.orderedEvents.length);
        const sites = traceIndex(trace).sitesById;
        const firstRequest = cycle.edges[0]?.requestSite;
        const site = firstRequest && sites.has(firstRequest) ? firstRequest : finding.finding.siteIds?.find((id) => sites.has(id));
        if (site) this.actions.selectSite(site);
        this.actions.presentWaitCycle(trace, finding.finding, cycle,
          () => this.reactivateTarget(trace, finding),
          (edgeIndex) => presentation.selectWaitStep(edgeIndex));
        presentation.showWaitCycle(trace, finding.finding.id, cycle);
        presentation.showContext(jumpToFirst
          ? trace.orderedEvents.length
            ? `Replay context: Event ${this.actions.cursor()} is the last retained replay event. The snapshot is separate and has no verified replay position.`
            : "No replay events were retained. The snapshot has its own evidence steps."
          : `The snapshot has its own evidence steps. Replay stays at Event ${this.actions.cursor()}.`);
        if (site) this.actions.revealSource();
      } else if (finding.finding.detail?.kind === "mutex") {
        const detail = finding.finding.detail;
        // Journal order supplies nearby context, not an exact replay position
        const context = this.ensureJournalContexts(trace).get(finding.finding.id);
        if (context) this.actions.seek(context.position);
        const sites = traceIndex(trace).sitesById;
        const site = sites.has(detail.operationSite) ? detail.operationSite : finding.finding.siteIds?.find((id) => sites.has(id));
        if (site) this.actions.selectSite(site);
        this.actions.presentMutexMisuse(trace, finding.finding, detail, () => this.reactivateTarget(trace, finding));
        presentation.showContext(context
          ? `Replay context: Event ${context.position} is the ${context.relation === "after" ? "first" : "last"} retained event on Thread ${context.tid} ${context.relation} the journal record. The selected journal operation is separate.`
          : `The journal operation has no verified replay position. Replay stays at Event ${this.actions.cursor()}.`);
        presentation.showJournal(trace, finding.finding);
        // Pane expansion can move the selected source below the inspector viewport
        if (site) this.actions.revealSource();
      } else {
        const scene = this.actions.nativePicture(trace, finding.finding);
        if (scene?.replayPosition) {
          this.actions.seekFinding(scene.replayPosition.cursor);
          flow.report(scene);
        } else {
          const sites = traceIndex(trace).sitesById;
          const site = finding.finding.siteIds?.find((id) => sites.has(id));
          if (site) this.actions.selectSite(site);
          flow.report(scene ?? { title: `${finding.finding.title}${finding.qualification ? " · process-unproved" : ""}`, lanes: [], object: "Recorded evidence", value: "",
            note: "No supporting timeline event is available for this finding.", finding: true }, () => this.reactivateTarget(trace, finding));
          if (site) this.actions.revealSource();
        }
      }
    }
    review.active = index;
    if (!presentation.active) workspace.open();
    workspace.showReportAction(finding.kind === "report");
    this.frame();
    if (finding.kind !== "report") loop.selectFinding();
    review.refresh();
  }
}
