// Snapshots and restores replay workspace state when entering or leaving a finding workspace

import type { ReplayFilter } from "../../core/replay";
import type { Focus } from "../../core/replay/focus";
import type { DetectorReports } from "../finding/detector/report";
import type { CanvasLayout, InteractionCanvas } from "../interaction/canvas";
import type { RecordedFilter } from "../recorded/filters";
import type { WorkspaceLayout } from "../workspace/layout";
import type { CompactReplayViews, CompactView } from "./controls";
import type { ReplayEventPanels } from "./event-panels";
import { restoreLaneWindow, snapshotLaneWindow } from "./events/lanes";
import type { FindingPresentation } from "./finding-presentation";
import type { FindingReview } from "./finding-review";
import type { FindingWorkspace } from "./finding-workspace";
import type { ReplayCamera, ReplayGraph } from "./graph";
import type { ReplayInspector } from "./inspector";
import type { LoopControls } from "./loop-controls";

interface ReplayCursorState {
  readonly cursor: number;
  readonly event: string | null;
  readonly site: string | null;
  readonly focus: Focus | null;
  readonly filter: ReplayFilter;
}

interface ReplayReturnSnapshot extends ReplayCursorState {
  readonly recordedFilter: RecordedFilter;
  readonly thread: string;
  readonly layout: ReturnType<WorkspaceLayout["snapshot"]>;
  readonly canvas: CanvasLayout;
  readonly compact: CompactView;
  readonly laneWindow: ReturnType<typeof snapshotLaneWindow>;
  readonly inspector: ReturnType<ReplayInspector["snapshot"]>;
  readonly trigger: HTMLElement | null;
  readonly camera: ReplayCamera;
}

interface WorkspaceSessionViews {
  readonly layout: WorkspaceLayout;
  readonly flow: InteractionCanvas;
  readonly compact: CompactReplayViews;
  readonly events: ReplayEventPanels;
  readonly inspector: ReplayInspector;
  readonly graph: ReplayGraph;
  readonly reports: DetectorReports;
  readonly investigation: FindingWorkspace;
  readonly presentation: FindingPresentation;
  readonly review: FindingReview;
  readonly loop: LoopControls;
  readonly scrub: HTMLInputElement;
}

interface WorkspaceSessionActions {
  readonly readState: () => ReplayCursorState;
  readonly restoreState: (state: ReplayCursorState) => void;
  readonly pauseForFinding: () => void;
  readonly revealSelected: () => void;
  readonly render: () => void;
}

export class FindingWorkspaceSession {
  private prior: ReplayReturnSnapshot | null = null;

  constructor(
    private readonly views: WorkspaceSessionViews,
    private readonly actions: WorkspaceSessionActions,
  ) {}

  get active(): boolean {
    return this.prior !== null;
  }

  enter(): void {
    if (!this.prior) {
      const state = this.actions.readState();
      const active = document.activeElement;
      this.prior = {
        ...state,
        filter: { ...state.filter },
        recordedFilter: this.views.events.filters.selection,
        thread: this.views.events.thread.value,
        layout: this.views.layout.snapshot(),
        canvas: this.views.flow.view,
        compact: this.views.compact.view,
        laneWindow: snapshotLaneWindow(this.views.events.lanes),
        inspector: this.views.inspector.snapshot(),
        trigger: active instanceof HTMLElement ? active : null,
        camera: this.views.graph.view?.snapshotCamera() ?? null,
      };
      this.views.inspector.selected.prepend(this.views.reports.scene);
      this.views.investigation.open();
    } else {
      this.views.investigation.showFinding();
    }
    this.actions.revealSelected();
  }

  leave(restore: boolean): void {
    const prior = this.prior;
    if (!prior) return;
    // End the presentation before restoring anything that can trigger a replay render
    this.prior = null;
    this.views.investigation.close();
    this.views.presentation.clear();
    this.views.reports.clearFocusSource();
    this.views.inspector.review.prepend(this.views.reports.scene);
    this.views.flow.showEvent();
    this.views.flow.showLayout(prior.canvas);
    this.views.layout.present("replay-timeline", false);
    this.views.layout.present("replay-events", false);
    this.views.layout.restore(prior.layout);
    if (!restore) {
      this.views.graph.view?.restoreCamera(prior.camera);
      return;
    }
    this.actions.pauseForFinding();
    this.views.review.active = null;
    this.views.scrub.value = String(prior.cursor);
    this.actions.restoreState({
      cursor: prior.cursor,
      event: prior.event,
      site: prior.site,
      focus: prior.focus,
      filter: prior.filter,
    });
    this.views.events.filters.restore(prior.recordedFilter);
    this.views.events.thread.value = prior.thread;
    this.views.compact.restore(prior.compact);
    this.views.loop.refresh();
    restoreLaneWindow(this.views.events.lanes, prior.laneWindow);
    this.actions.render();
    this.views.inspector.restore(prior.inspector);
    this.views.graph.view?.restoreCamera(prior.camera);
    const trigger = prior.trigger;
    (trigger?.isConnected && trigger.getClientRects().length ? trigger : this.views.review.first)
      .focus({ preventScroll: true });
  }
}
