// Single exhaustive finding presenter shared by navigation and cursor-matched replay scenes
// Every FindingTarget variant is dispatched through assertNever and reopens by target identity

import { assertNever } from "../../core/assert-never";
import type { NativeFinding } from "../../core/review/check-registry";
import type { ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import type { NativeWaitCycle } from "../../core/wait/native/analysis";
import type { DetectorReports } from "../finding/detector/report";
import type { FindingTarget, JournalFindingContext } from "../finding/position";
import type { InteractionCanvas } from "../interaction/canvas";
import type { Picture } from "../interaction/picture";
import type { FindingPresentation } from "./finding-presentation";
import type { FindingReview } from "./finding-review";
import type { FindingWorkspace } from "./finding-workspace";
import type { ReplayInspector } from "./inspector";
import type { LoopControls } from "./loop-controls";

export interface FindingDispatchContext {
  readonly container: HTMLElement;
  readonly flow: InteractionCanvas;
  readonly review: FindingReview;
  readonly presentation: FindingPresentation;
  readonly workspace: FindingWorkspace;
  readonly reports: DetectorReports;
  readonly inspector: ReplayInspector;
  readonly loop: LoopControls;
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
  readonly ensureJournalContexts: (trace: ValidatedTrace) => ReadonlyMap<string, JournalFindingContext>;
  readonly reactivateTarget: (trace: ValidatedTrace, finding: FindingTarget) => void;
  readonly frame: () => void;
}

function presentNative(
  index: number,
  target: Extract<FindingTarget, { kind: "native" }>,
  trace: ValidatedTrace,
  ctx: FindingDispatchContext,
  mode: "navigate" | "scene",
  jumpToFirst: boolean,
): void {
  const { flow, review, presentation } = ctx;
  const reopen = () => ctx.reactivateTarget(trace, target);
  if (mode === "navigate") flow.showEvent();
  else ctx.reports.scene.hidden = true;

  if (target.finding.checkId === "data-race") {
    if (mode === "navigate" && target.position !== undefined) ctx.seekFinding(target.position);
    if (mode === "scene" || review.active !== index || !flow.showingFindingContent) {
      ctx.presentRace(trace, target.finding, reopen);
    }
    return;
  }

  if (target.finding.detail?.kind === "wait-cycle") {
    const cycle = target.finding.detail.cycle;
    if (mode === "navigate") {
      // Jumping to a stopped deadlock moves the replay slider to the final retained event
      if (jumpToFirst) ctx.seek(trace.orderedEvents.length);
      const sites = traceIndex(trace).sitesById;
      const firstRequest = cycle.edges[0]?.requestSite;
      const site = firstRequest && sites.has(firstRequest) ? firstRequest : target.finding.siteIds?.find((id) => sites.has(id));
      if (site) ctx.selectSite(site);
      ctx.presentWaitCycle(trace, target.finding, cycle, reopen, (edgeIndex) => presentation.selectWaitStep(edgeIndex));
      presentation.showWaitCycle(trace, target.finding.id, cycle);
      presentation.showContext(jumpToFirst
        ? trace.orderedEvents.length
          ? `Replay context: Event ${ctx.cursor()} is the last retained replay event. The snapshot is separate and has no verified replay position.`
          : "No replay events were retained. The snapshot has its own evidence steps."
        : `The snapshot has its own evidence steps. Replay stays at Event ${ctx.cursor()}.`);
      if (site) ctx.revealSource();
    } else {
      ctx.presentWaitCycle(trace, target.finding, cycle, reopen);
    }
    return;
  }

  if (target.finding.detail?.kind === "mutex") {
    const detail = target.finding.detail;
    if (mode === "navigate") {
      // Journal order supplies nearby context, not an exact replay position
      const context = ctx.ensureJournalContexts(trace).get(target.finding.id);
      if (context) ctx.seek(context.position);
      const sites = traceIndex(trace).sitesById;
      const site = sites.has(detail.operationSite) ? detail.operationSite : target.finding.siteIds?.find((id) => sites.has(id));
      if (site) ctx.selectSite(site);
      ctx.presentMutexMisuse(trace, target.finding, detail, reopen);
      presentation.showContext(context
        ? `Replay context: Event ${context.position} is the ${context.relation === "after" ? "first" : "last"} retained event on Thread ${context.tid} ${context.relation} the journal record. The selected journal operation is separate.`
        : `The journal operation has no verified replay position. Replay stays at Event ${ctx.cursor()}.`);
      presentation.showJournal(trace, target.finding);
      // Pane expansion can move the selected source below the inspector viewport
      if (site) ctx.revealSource();
    } else {
      ctx.presentMutexMisuse(trace, target.finding, detail, reopen);
    }
    return;
  }

  const scene = ctx.nativePicture(trace, target.finding);
  if (mode === "scene") {
    if (scene) flow.report(scene, reopen);
    return;
  }
  if (scene?.replayPosition) {
    ctx.seekFinding(scene.replayPosition.cursor);
    flow.report(scene, reopen);
  } else {
    const sites = traceIndex(trace).sitesById;
    const site = target.finding.siteIds?.find((id) => sites.has(id));
    if (site) ctx.selectSite(site);
    flow.report(scene ?? {
      title: `${target.finding.title}${target.qualification ? " · process-unproved" : ""}`,
      lanes: [], object: "Recorded evidence", value: "",
      note: "No supporting timeline event is available for this finding.", finding: true,
    }, reopen);
    if (site) ctx.revealSource();
  }
}

export function presentFinding(
  index: number,
  finding: FindingTarget,
  ctx: FindingDispatchContext,
  mode: "navigate" | "scene",
  jumpToFirst = false,
): void {
  const trace = ctx.trace();
  if (mode === "scene") {
    if (finding.kind === "native" && trace) {
      ctx.review.active = index;
      presentNative(index, finding, trace, ctx, "scene", false);
      ctx.review.refresh();
    }
    return;
  }

  const { container, flow, review, presentation, workspace, reports, inspector, loop } = ctx;
  if (finding.kind === "companion-report") {
    ctx.pause();
    presentation.clear();
    reports.scene.hidden = true;
    review.active = index;
    ctx.revealCompanionReport(finding.reportIndex);
    review.refresh();
    return;
  }

  ctx.begin();
  container.toggleAttribute("data-finding-report", finding.kind === "report");
  ctx.pause();
  presentation.clear();
  if (finding.kind !== "report") reports.scene.hidden = true;

  switch (finding.kind) {
    case "report": {
      // A qualified wait snapshot has its own steps, separate from replay events
      const snapshotTrace = jumpToFirst && finding.cycleIndex !== undefined ? trace : null;
      if (snapshotTrace) ctx.seek(snapshotTrace.orderedEvents.length);
      reports.showReport(finding.index, finding.cycleIndex, "focus", snapshotTrace !== null);
      if (snapshotTrace && presentation.hasSnapshot) {
        presentation.showContext(snapshotTrace.orderedEvents.length
          ? `Replay context: Event ${ctx.cursor()} is the last retained replay event. The snapshot is separate and has no verified replay position.`
          : "No replay events were retained. The snapshot has its own evidence steps.");
      }
      break;
    }
    case "event":
      flow.showEvent();
      ctx.seekFinding(finding.position);
      break;
    case "retained":
      if (trace) {
        inspector.show("review");
        reports.showRetainedCheck(finding.index, () => ctx.reactivateTarget(trace, finding));
      }
      break;
    case "native":
      if (trace) presentNative(index, finding, trace, ctx, "navigate", jumpToFirst);
      break;
    default:
      assertNever(finding, "FindingTarget");
  }

  review.active = index;
  if (!presentation.active) workspace.open();
  workspace.showReportAction(finding.kind === "report");
  ctx.frame();
  if (finding.kind !== "report") loop.selectFinding();
  review.refresh();
}
