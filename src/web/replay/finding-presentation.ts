// Presents snapshot and journal evidence within the replay workspace
// Keeps pane actions tied to the trace and pane that created them

import { assertNever } from "../../core/assert-never";
import type { GraphSelection } from "../../core/graph";
import type { RetainedFailedCheck } from "../../core/evidence/failed-checks";
import type { NativeRecordingBundle } from "../../core/recording/native";
import type { NativeFinding } from "../../core/review/check-registry";
import type { ValidatedTrace } from "../../core/trace";
import type { NativeWaitCycle } from "../../core/wait/native/analysis";
import { element } from "../display";
import { mutexFindingPanes, snapshotFindingPanes, type FindingPanes } from "../finding/panes";
import type { FindingTarget } from "../finding/position";
import type { createGraphView } from "../graph/view";
import type { Picture, ReportStep } from "../interaction/picture";
import { siteAtOffset } from "../recorded/selection";
import type { WorkspaceLayout } from "../workspace/layout";
import { resetLaneWindow } from "./events/lanes";
import { resetEventReveal, revealRow } from "./events/scroll";
import { resetTimelineReveal } from "./events/timeline-scroll";
import type { FindingWorkspace } from "./finding-workspace";

type PaneElements = {
  timelineTitle: HTMLElement;
  replayLanes: HTMLElement;
  evidenceHead: HTMLElement;
  filters: HTMLElement;
  rows: HTMLElement;
  rangeStatus: HTMLElement;
  scrub: HTMLInputElement;
};

type PaneActions = {
  trace: () => ValidatedTrace | null;
  cursor: () => number;
  inWorkspace: () => boolean;
  selectSite: (site: string) => void;
  exit: () => void;
  selectWaitEdge: (reportId: string, cycle: NativeWaitCycle, index: number) => void;
  refreshGraph: (trace: ValidatedTrace) => void;
};

type PaneBuilder = (select: (site: string) => void, exit: () => void, current: () => boolean) => FindingPanes | null;
type FindingGraph = Pick<ReturnType<typeof createGraphView>, "select" | "frameSelection">;

export class FindingPresentation {
  readonly lanes = element("div");
  readonly events = element("div");
  readonly context = element("p");
  private panes: FindingPanes | null = null;
  private snapshot: { reportId: string; cycle: NativeWaitCycle } | null = null;

  constructor(private readonly elements: PaneElements, private readonly actions: PaneActions,
    private readonly layout: WorkspaceLayout, private readonly workspace: FindingWorkspace) {
    this.lanes.hidden = this.events.hidden = true;
    this.context.className = "finding-context-status";
    this.context.id = "finding-replay-context";
    this.context.setAttribute("role", "status");
    this.context.setAttribute("aria-label", "Finding replay context");
    this.context.hidden = true;
  }

  get active(): boolean { return this.panes !== null; }
  get hasSnapshot(): boolean { return this.snapshot !== null; }

  clear(): void {
    // Retire pane actions before removing their controls
    this.panes = null;
    this.snapshot = null;
    this.elements.rows.parentElement?.classList.remove("finding-panes-active");
    this.lanes.hidden = this.events.hidden = true;
    this.elements.timelineTitle.hidden = this.elements.replayLanes.hidden = this.elements.evidenceHead.hidden =
      this.elements.filters.hidden = this.elements.rows.hidden = false;
    this.lanes.replaceChildren();
    this.events.replaceChildren();
    this.context.hidden = true;
    this.context.textContent = "";
    this.elements.scrub.removeAttribute("aria-describedby");
  }

  showContext(message: string): void {
    this.context.textContent = message;
    this.context.hidden = false;
    this.elements.scrub.setAttribute("aria-describedby", this.context.id);
  }

  showJournal(trace: ValidatedTrace, finding: NativeFinding): void {
    this.show(trace, (select, exit) => mutexFindingPanes(trace, finding, select, exit));
  }

  showWaitCycle(trace: ValidatedTrace, id: string, cycle: NativeWaitCycle): void {
    this.snapshot = { reportId: id, cycle };
    this.show(trace, (select, exit, current) => snapshotFindingPanes(trace, cycle, select, exit, (index) => {
      if (!current() || this.snapshot?.reportId !== id || this.snapshot.cycle !== cycle) return;
      this.syncWaitStep(index);
      const edge = cycle.edges[index];
      if (edge) this.actions.selectSite(edge.requestSite);
      if (this.actions.inWorkspace()) this.actions.refreshGraph(trace);
    }));
    this.syncWaitStep(0);
  }

  selectWaitStep(index: number): void {
    if (!this.snapshot) return;
    this.syncWaitStep(index);
  }

  private syncWaitStep(step: number): { lane: HTMLElement | null; tab: HTMLElement | null } {
    const snapshotSlider = this.lanes.querySelector<HTMLInputElement>('[aria-label="Snapshot evidence step"]');
    if (snapshotSlider) snapshotSlider.value = String(step + 1);
    for (const item of this.lanes.querySelectorAll<HTMLElement>(".snapshot-lane[aria-current=step]")) item.removeAttribute("aria-current");
    for (const item of this.events.querySelectorAll<HTMLElement>(".snapshot-edge-tab[aria-current=step]")) item.removeAttribute("aria-current");
    const lane = this.lanes.querySelector<HTMLElement>(`.snapshot-lane[data-wait-index="${step}"]`);
    const tab = this.events.querySelector<HTMLElement>(`.snapshot-edge-tab[data-wait-index="${step}"]`);
    lane?.setAttribute("aria-current", "step");
    tab?.setAttribute("aria-current", "step");
    for (const detail of this.events.querySelectorAll<HTMLElement>(".snapshot-edge-detail")) {
      detail.hidden = detail.dataset["edgeDetail"] !== String(step);
    }
    return { lane, tab };
  }

  revealEvent(): void {
    // Clear old windows before presenting a selected event
    resetLaneWindow(this.elements.replayLanes);
    resetEventReveal(this.elements.rows);
    const scroll = this.elements.replayLanes.querySelector<HTMLElement>(".lane-axis-scroll");
    if (scroll) resetTimelineReveal(scroll);
    this.layout.reveal("replay-timeline");
    this.layout.reveal("replay-events");
  }

  private show(trace: ValidatedTrace, build: PaneBuilder, reveal = true): void {
    let panes: FindingPanes | null = null;
    // A new pane also retires actions from an earlier pane on the same trace
    const current = () => this.actions.trace() === trace && this.panes === panes && panes !== null;
    panes = build((site) => {
      if (current()) this.actions.selectSite(site);
    }, () => {
      if (current()) this.actions.exit();
    }, current);
    if (!panes) return;
    this.panes = panes;
    this.elements.rows.parentElement?.classList.add("finding-panes-active");
    this.elements.timelineTitle.hidden = this.elements.replayLanes.hidden = this.elements.evidenceHead.hidden =
      this.elements.filters.hidden = this.elements.rows.hidden = true;
    this.elements.rangeStatus.hidden = true;
    this.lanes.replaceChildren(panes.lanes);
    this.events.replaceChildren(panes.events);
    this.lanes.hidden = this.events.hidden = false;
    // An open finding workspace controls whether its evidence panes are expanded
    if (this.actions.inWorkspace()) {
      this.workspace.open(this.snapshot ? "Wait matrix" : "Journal evidence");
    } else if (reveal) {
      this.layout.reveal("replay-timeline");
      this.layout.reveal("replay-events");
      const operation = panes.events.querySelector<HTMLElement>('[aria-current="true"]');
      if (operation && this.events.parentElement) revealRow(this.events.parentElement, operation);
    }
  }

  updateSnapshotStep(step: ReportStep | Picture | null, initializing: boolean): void {
    const trace = this.actions.trace();
    if (!step || !("report" in step) || !step.cycle || !trace) return;
    const cycle = step.cycle;
    // Reuse panes while stepping through one snapshot
    if (this.snapshot?.reportId !== step.report.id || this.snapshot.cycle !== cycle) {
      this.showContext(`The snapshot has its own evidence steps. Replay stays at Event ${this.actions.cursor()}.`);
      this.snapshot = { reportId: step.report.id, cycle };
      this.show(trace, (select, exit, current) => snapshotFindingPanes(trace, cycle, select, exit, (index) => {
        if (current() && this.snapshot?.reportId === step.report.id && this.snapshot.cycle === cycle) {
          this.actions.selectWaitEdge(step.report.id, cycle, index);
        }
      }), !initializing);
    }
    // Snapshot steps do not change the replay cursor
    const { lane, tab } = this.syncWaitStep(step.step);
    if (!initializing && lane && this.lanes.parentElement) revealRow(this.lanes.parentElement, lane);
    if (tab?.parentElement) {
      const strip = tab.parentElement;
      const frame = strip.getBoundingClientRect();
      const selected = tab.getBoundingClientRect();
      if (selected.left < frame.left) strip.scrollLeft -= Math.ceil(frame.left - selected.left);
      else if (selected.right > frame.right) strip.scrollLeft += Math.ceil(selected.right - frame.right);
    }
    if (this.actions.inWorkspace()) this.actions.refreshGraph(trace);
  }

  snapshotSites(): GraphSelection[] {
    const cycle = this.snapshot?.cycle;
    if (!cycle) return [];
    // The final overview has no active edge, so retain every source site
    const slider = this.lanes.querySelector<HTMLInputElement>('[aria-label="Snapshot evidence step"]');
    const active = cycle.edges[Number(slider?.value ?? "1") - 1];
    const edges = active ? [active] : cycle.edges;
    return [...new Set(edges.flatMap((edge) => [edge.requestSite, edge.acquisitionSite]))].map((id) => ({ kind: "source", id }));
  }

  frame(trace: ValidatedTrace, target: FindingTarget, graph: FindingGraph,
    checks: readonly RetainedFailedCheck[] | undefined, evidence: NativeRecordingBundle | undefined): void {
    const sites = this.snapshotSites();
    switch (target.kind) {
      case "native":
        for (const id of target.finding.siteIds ?? []) sites.push({ kind: "source", id });
        break;
      case "retained": {
        const site = checks?.[target.index]?.site;
        if (site) sites.push({ kind: "source", id: site });
        break;
      }
      case "report":
        if (!sites.length) {
          const report = evidence?.reports[target.index];
          if (report?.kind === "data-race") for (const { frames } of report.accesses) {
            // A mapped frame supplies a source location, not an inferred replay event
            const frame = frames.find(({ sourceId, range }) => sourceId !== null && range !== null);
            if (!frame?.sourceId || !frame.range) continue;
            const site = siteAtOffset(trace, frame.sourceId, frame.range.start, frame.sourceId === "original");
            if (site) sites.push({ kind: "source", id: site.id });
          }
        }
        break;
      case "event":
      case "companion-report":
        break;
      default:
        assertNever(target, "FindingTarget");
    }
    if (sites.length) graph.select(sites[0]!, sites.slice(1));
    // A report without a verified association must not frame an unrelated cursor event
    if (sites.length || target.kind === "event" || target.kind === "native") graph.frameSelection();
  }
}
