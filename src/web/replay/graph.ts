// Owns the recorded graph and its projection for the current recording
// Keeps graph selection and motion in step with the replay cursor

import { projectObservedCalls, projectTraceGraph, type GraphProjection, type GraphSelection } from "../../core/graph";
import type { ReplayState } from "../../core/replay";
import type { Focus } from "../../core/replay/focus";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import { element } from "../display";
import { createGraphView } from "../graph/view";
import { recordedPath } from "../graph/recorded-path";
import type { InteractionCanvas } from "../interaction/canvas";
import { relatedEvidence } from "../recorded/selection";
import { threadToken } from "../visual-encoding";

type GraphView = ReturnType<typeof createGraphView>;
export type ReplayCamera = ReturnType<GraphView["snapshotCamera"]>;

interface GraphContext {
  readonly cursor: number;
  readonly selectedSite: string | null;
  readonly snapshotSites: GraphSelection[];
  readonly focus: Focus | null;
  readonly motionKey: number;
  readonly cadence: number | null;
  readonly seeking: boolean;
}

interface GraphActions {
  readonly select: (trace: ValidatedTrace, selection: GraphSelection) => void;
  readonly pin: (trace: ValidatedTrace, id: string) => void;
  readonly context: () => GraphContext;
}

const STAGE_SPLIT_KEY = "witnesslane.workspace.stage-split";
const DEFAULT_STAGE_SPLIT = 44;
const MIN_STAGE_SPLIT = 20;
const MAX_STAGE_SPLIT = 72;

function loadStageSplit(): number {
  try {
    const value = Number(localStorage.getItem(STAGE_SPLIT_KEY));
    if (Number.isFinite(value) && value >= MIN_STAGE_SPLIT && value <= MAX_STAGE_SPLIT) return value;
  } catch { /* ignore unavailable storage */ }
  return DEFAULT_STAGE_SPLIT;
}

function attachStageSplitter(stage: HTMLElement): HTMLElement {
  let pct = loadStageSplit();
  const splitter = element("div");
  splitter.className = "stage-splitter";
  splitter.tabIndex = 0;
  splitter.setAttribute("role", "separator");
  splitter.setAttribute("aria-label", "Resize functions and finding panels");
  splitter.setAttribute("aria-orientation", "vertical");
  splitter.setAttribute("aria-valuemin", String(MIN_STAGE_SPLIT));
  splitter.setAttribute("aria-valuemax", String(MAX_STAGE_SPLIT));
  splitter.title = "Drag to resize Functions and Finding panels; double-click to reset";

  const apply = (next: number, persist = false) => {
    pct = Math.max(MIN_STAGE_SPLIT, Math.min(MAX_STAGE_SPLIT, next));
    stage.style.setProperty("--stage-split", `${pct.toFixed(1)}%`);
    splitter.setAttribute("aria-valuenow", String(Math.round(pct)));
    splitter.setAttribute("aria-valuetext", `${Math.round(pct)}%`);
    if (persist) {
      try { localStorage.setItem(STAGE_SPLIT_KEY, String(pct)); } catch { /* ignore */ }
    }
  };
  apply(pct);

  let drag: { pointer: number; startX: number; startPct: number; width: number } | null = null;
  const finish = (save: boolean) => {
    if (!drag) return;
    if (splitter.hasPointerCapture(drag.pointer)) splitter.releasePointerCapture(drag.pointer);
    drag = null;
    splitter.removeAttribute("data-dragging");
    if (save) apply(pct, true);
  };

  splitter.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || drag) return;
    const width = stage.getBoundingClientRect().width;
    if (width <= 0) return;
    drag = { pointer: event.pointerId, startX: event.clientX, startPct: pct, width };
    splitter.setPointerCapture(event.pointerId);
    splitter.setAttribute("data-dragging", "");
    event.preventDefault();
  });
  splitter.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    const deltaPct = ((event.clientX - drag.startX) / drag.width) * 100;
    apply(drag.startPct + deltaPct);
  });
  splitter.addEventListener("pointerup", (event) => { if (drag?.pointer === event.pointerId) finish(true); });
  splitter.addEventListener("pointercancel", () => finish(false));
  splitter.addEventListener("lostpointercapture", () => finish(false));
  splitter.addEventListener("dblclick", () => apply(DEFAULT_STAGE_SPLIT, true));
  splitter.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") apply(pct - 4, true);
    else if (event.key === "ArrowRight") apply(pct + 4, true);
    else if (event.key === "Home") apply(DEFAULT_STAGE_SPLIT, true);
    else return;
    event.preventDefault();
  });
  return splitter;
}

export class ReplayGraph {
  readonly host = element("div");
  view: GraphView | null = null;
  private projection: GraphProjection | null = null;

  constructor(private readonly actions: GraphActions) {
    this.host.className = "recorded-graph";
  }

  open(trace: ValidatedTrace, flow: InteractionCanvas, history: Parameters<InteractionCanvas["install"]>[1]): void {
    this.projection = projectTraceGraph(trace, { mode: "all" });
    const index = traceIndex(trace);
    // Callable pins and resources with several instances need a choice first
    const choosePinIds = new Set([...trace.bundle.callables.map((callable) => callable.id),
      ...trace.bundle.resources.filter((resource) => (index.instancesByResource.get(resource.id)?.length ?? 0) > 1).map((resource) => resource.id)]);
    this.view = createGraphView(this.projection, (selection) => this.actions.select(trace, selection), true,
      (id) => this.actions.pin(trace, id), trace, undefined, true, choosePinIds);
    const stage = element("div");
    stage.className = "replay-stage";
    const splitter = attachStageSplitter(stage);
    stage.append(this.view.pane, splitter, flow.host);
    flow.toolbar.hidden = false;
    this.host.replaceChildren(stage);
    flow.install(this.view.pane, history);
  }

  render(state: ReplayState, selected: TraceEvent | undefined): void {
    if (!this.view || !this.projection) return;
    const { cursor, selectedSite, snapshotSites, focus, motionKey, cadence, seeking } = this.actions.context();
    const observed = state.evidenceQualified ? projectObservedCalls(state.trace, cursor, this.projection, selected?.callId ?? undefined) : null;
    this.view.setObservedCalls(observed?.calls ?? [], observed?.omittedCalls ?? 0, true);
    // Snapshot sites take priority over an unrelated replay event
    const sourceId = selectedSite ?? (snapshotSites.length ? null : selected?.siteId);
    this.view.select(sourceId ? { kind: "source", id: sourceId } : null,
      snapshotSites.length ? snapshotSites : state.evidenceQualified ? relatedEvidence(state.trace, selected) : []);
    // Only visible, observed parent links belong to the selected event's path
    const call = state.evidenceQualified && !snapshotSites.length && selected?.callId
      ? traceIndex(state.trace).callsById.get(selected.callId) : undefined;
    const path = call ? recordedPath(observed?.calls ?? [], call.id) : [];
    this.view.setReplayState({ trace: state.trace, focus, event: selected, motionKey, cadence, seeking });
    this.view.setExecutionPath(path, call && selected ? threadToken(state.trace, selected.threadId).label : null,
      call ? `trace-callable:${call.callableId}` : null);
  }

  dispose(): void {
    this.view?.dispose();
    this.view = null;
    this.projection = null;
  }
}
