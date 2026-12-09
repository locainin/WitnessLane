// Routes review findings to their replay and evidence presentations
// Keeps journal context tied to the current recording and review results

import type { NativeWaitCycle } from "../../core/wait/native/analysis";
import type { NativeFinding } from "../../core/review/check-registry";
import type { ValidatedTrace } from "../../core/trace";
import { journalFindingContexts, sameFinding, type FindingTarget, type JournalFindingContext } from "../finding/position";
import type { DetectorReports } from "../finding/detector/report";
import type { InteractionCanvas } from "../interaction/canvas";
import type { Picture } from "../interaction/picture";
import { presentFinding, type FindingDispatchContext } from "./finding-dispatch";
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
    reopen: () => void, onSelectEdge?: (index: number) => void) => void;
  readonly presentMutexMisuse: (trace: ValidatedTrace, finding: NativeFinding,
    detail: Extract<NonNullable<NativeFinding["detail"]>, { readonly kind: "mutex" }>, reopen: () => void) => void;
  readonly nativePicture: (trace: ValidatedTrace, finding: NativeFinding) => Picture | null;
  readonly selectSite: (id: string) => void;
  readonly revealSource: () => void;
  readonly revealCompanionReport: (reportIndex: number) => void;
}

export class FindingNavigation {
  private journalContexts: ReadonlyMap<string, JournalFindingContext> | null = null;
  private readonly dispatchCtx: FindingDispatchContext;

  constructor(private readonly views: FindingNavigationViews, private readonly actions: FindingNavigationActions) {
    this.dispatchCtx = {
      container: views.container,
      flow: views.flow,
      review: views.review,
      presentation: views.presentation,
      workspace: views.workspace,
      reports: views.reports,
      inspector: views.inspector,
      loop: views.loop,
      trace: actions.trace,
      cursor: actions.cursor,
      begin: actions.begin,
      pause: actions.pause,
      seek: actions.seek,
      seekFinding: actions.seekFinding,
      presentRace: actions.presentRace,
      presentWaitCycle: actions.presentWaitCycle,
      presentMutexMisuse: actions.presentMutexMisuse,
      nativePicture: actions.nativePicture,
      selectSite: actions.selectSite,
      revealSource: actions.revealSource,
      revealCompanionReport: actions.revealCompanionReport,
      ensureJournalContexts: (trace) => this.ensureJournalContexts(trace),
      reactivateTarget: (trace, finding) => this.reactivateTarget(trace, finding),
      frame: () => this.frame(),
    };
  }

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

  presentMatched(matched: { readonly index: number; readonly target: Extract<FindingTarget, { kind: "native" }> }): void {
    presentFinding(matched.index, matched.target, this.dispatchCtx, "scene");
  }

  open(index: number, finding: FindingTarget, jumpToFirst = false): void {
    presentFinding(index, finding, this.dispatchCtx, "navigate", jumpToFirst);
  }
}
