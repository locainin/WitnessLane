// Assembles the graph drawing, camera and interactions
// Connects graph selection and pinning to workspace actions
// Updates the existing layout as replay state changes

import type { GraphEdge, GraphProjection, GraphSelection, GraphSelectionInput, ObservedCall } from "../../core/graph";
import { MAX_GRAPH_EDGES } from "../../core/graph/limits";
import { element } from "../display";
import { GraphCamera, type GraphCameraState } from "./camera";
import { GraphCallChooser } from "./call-chooser";
import { createGraphDrawing } from "./drawing";
import { GraphInteractions, type GraphPositions } from "./interactions";
import { icon } from "../icons";
import { fitGraphLayout, layoutGraph } from "./layout";
import { GraphMotion, type GraphReplayState } from "./motion";

type GraphKeyMode = "source" | "recorded";

function graphKey(mode: GraphKeyMode): HTMLElement {
  const key = element("div"); key.className = "graph-key";
  key.setAttribute("role", "group"); key.setAttribute("aria-label", "Graph line key");
  const entries = mode === "recorded" ? [["Source site", "key-source"], ["Recorded scope", "key-recorded"]]
    : [["Source", "key-source"], ["Candidate", "key-candidate"], ["Unresolved", "key-unresolved"]];
  for (const [label, classes] of entries) {
    const item = element("div"); item.className = "graph-key-item";
    const sample = element("i"); sample.className = `graph-key-line ${classes}`;
    sample.setAttribute("aria-hidden", "true");
    item.append(sample, document.createTextNode(label!)); key.append(item);
  }
  return key;
}

interface GraphView {
  pane: HTMLElement;
  select: (id: GraphSelectionInput | null, relatedIds?: readonly GraphSelectionInput[]) => void;
  frameSelection: () => void;
  snapshotCamera: () => GraphCameraState | null;
  restoreCamera: (state: GraphCameraState | null) => void;
  setPinned: (id: string | null) => void;
  hasEvidence: (id: string) => boolean;
  setObservedCalls: (calls: readonly ObservedCall[], omitted: number, deferSelection?: boolean) => void;
  setRecordedEdges: (edges: readonly GraphEdge[]) => void;
  setExecutionPath: (calls: readonly ObservedCall[], thread: string | null, current: string | null) => void;
  setLegend: (mode: GraphKeyMode) => void;
  setReplayState: (state: GraphReplayState) => void;
  cancelMotion: () => void;
  dispose: () => void;
}

// Draft cameras and immutable inspection layouts have separate lifetimes
const cameras = new WeakMap<object, GraphCameraState>();
const positions = new WeakMap<object, GraphPositions>();

function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function omittedCounts(entries: readonly (readonly [number, string])[]): string {
  const omitted = entries.filter(([count]) => count > 0).map(([count, noun]) => countOf(count, noun));
  return omitted.length ? ` · ${omitted.join(", ")} outside this view` : "";
}

function toolbar(camera: GraphCamera): HTMLElement {
  const result = element("div"); result.className = "graph-tools";
  const title = element("div");
  title.append(element("h2", "Relationship map"), camera.zoomLabel);
  result.append(title, camera.tools);
  const hint = element("span", "J/K · graph items"); hint.className = "graph-key-hint";
  title.append(hint);
  return result;
}

export function createGraphView(projection: GraphProjection, onSelect: (id: string) => void, recorded?: boolean,
  onPin?: (id: string) => void, identity?: object, layoutIdentity?: object): GraphView;
export function createGraphView(projection: GraphProjection, onSelect: (selection: GraphSelection) => void, recorded: boolean,
  onPin: ((id: string) => void) | undefined, identity: object, layoutIdentity: object | undefined, typed: true,
  choosePinIds?: ReadonlySet<string>): GraphView;
export function createGraphView(projection: GraphProjection, onSelect: ((id: string) => void) | ((selection: GraphSelection) => void),
  recorded = false, onPin?: (id: string) => void, identity: object = {}, layoutIdentity: object = identity, typed = false,
  choosePinIds?: ReadonlySet<string>): GraphView {
  const state = positions.get(layoutIdentity) ?? { positions: new Map(), locked: new Set(), columns: null };
  positions.set(layoutIdentity, state);
  const layout = layoutGraph(projection, state.positions, state.columns ?? undefined);
  let interactions: GraphInteractions;
  const selectEvidence = (selection: GraphSelection) => {
    if (typed) (onSelect as (value: GraphSelection) => void)(selection);
    else (onSelect as (value: string) => void)(selection.id);
  };
  const chooser = new GraphCallChooser(selectEvidence);
  const graph = createGraphDrawing(projection, layout, selectEvidence, onPin, (id) => interactions.toggleLock(id), (calls, trigger) => {
    if (calls.length === 1) selectEvidence({ kind: "event", id: calls[0]!.eventId });
    else chooser.open(calls, trigger);
  }, recorded ? "replay-" : typed ? "lock-replay-" : "", choosePinIds);
  const pane = element("section"); pane.className = "graph-pane"; pane.setAttribute("aria-label", "Relationship map");
  const viewport = element("div"); viewport.className = "graph-viewport"; viewport.tabIndex = 0;
  viewport.setAttribute("aria-label", "Map canvas. Drag the background to pan, use Control and wheel to zoom, or J and K to move between graph items.");
  viewport.title = "Drag the background to pan · Ctrl+wheel to zoom · J/K to navigate items";
  viewport.append(graph.drawing);
  const activity = element("div", "No event selected"); activity.className = "graph-activity";
  const count = element("p", `${countOf(projection.nodes.length, "node")} · ${countOf(projection.edges.length, "edge")} shown${
    omittedCounts([[projection.omittedNodes, "node"], [projection.omittedEdges, "edge"], [projection.omittedSites, "site"]])}`);
  count.className = "graph-count";
  let selected: GraphSelectionInput | null = null;
  let related: readonly GraphSelectionInput[] = [];
  let observed: readonly ObservedCall[] = [];
  const camera = new GraphCamera(projection, layout, graph.drawing, viewport, cameras.get(identity) ?? null, (width, height) => {
    if (state.positions.size) return;
    const fitted = fitGraphLayout(projection, width, height);
    if (fitted.columns === state.columns) return;
    state.columns = fitted.columns;
    Object.assign(layout, fitted.layout); graph.updateLayout(); camera.setSelection(selected, related);
  });
  const motion = new GraphMotion(projection, layout, graph, viewport, activity);
  let current: SVGElement | null = null;
  const controls = () => [...graph.drawing.querySelectorAll<SVGElement>("[tabindex]")];
  const syncControls = (focused: EventTarget | null = null) => {
    const items = controls();
    if (focused instanceof SVGElement && items.includes(focused)) current = focused;
    if (!current || !items.includes(current)) current = items[0] ?? null;
    for (const item of items) item.setAttribute("tabindex", item === current ? "0" : "-1");
  };
  const focusItem = (event: FocusEvent) => {
    syncControls(event.target);
    // Reveal the heading at manual zoom without moving a card under the pointer
    if (event.target instanceof SVGElement && event.target.matches(".node-select:not(:active)")) {
      event.target.querySelector(".node-heading")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };
  const navigate = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !["j", "k"].includes(event.key)) return;
    const items = controls();
    if (!items.length || (event.target !== viewport && !items.some((item) => item === event.target))) return;
    const index = items.findIndex((item) => item === event.target);
    const next = index < 0 ? (event.key === "j" ? 0 : items.length - 1)
      : (index + (event.key === "j" ? 1 : -1) + items.length) % items.length;
    event.preventDefault(); event.stopImmediatePropagation(); items[next]!.focus();
  };
  viewport.addEventListener("focusin", focusItem);
  viewport.addEventListener("keydown", navigate);
  syncControls();
  interactions = new GraphInteractions(projection, layout, graph, camera, viewport, state, () => camera.setSelection(selected, related));
  const reset = element("button"); reset.type = "button";
  reset.title = "Reset layout";
  reset.setAttribute("aria-label", reset.title);
  reset.append(icon("reset"));
  reset.addEventListener("click", () => interactions.reset()); camera.tools.append(reset);
  const footer = element("div"); footer.className = "graph-footer";
  if (recorded) footer.append(activity);
  footer.append(count);
  let legend = graphKey(recorded ? "recorded" : "source");
  const canvas = element("div"); canvas.className = "graph-canvas";
  canvas.append(legend, viewport);
  pane.append(toolbar(camera), canvas, footer, chooser.host);
  const setObservedCalls = (calls: readonly ObservedCall[], omitted: number, deferSelection = false) => {
    if (calls.length !== observed.length || calls.some((call, index) => call.callId !== observed[index]?.callId)) {
      chooser.close(); observed = calls;
      graph.setObservedCalls(calls, deferSelection);
      camera.setObservedCalls(calls);
      if (!deferSelection) camera.setSelection(selected, related);
      syncControls();
    }
    count.textContent = `${countOf(projection.nodes.length, "node")} · ${countOf(projection.edges.length, "source edge")} · ${countOf(calls.length, "recorded scope")}${
      omittedCounts([[projection.omittedNodes, "node"], [projection.omittedEdges, "edge"], [projection.omittedSites, "site"], [omitted, "recorded scope"]])}`;
  };
  const setRecordedEdges = (edges: readonly GraphEdge[]) => {
    const ids = new Set(layout.nodes.map((node) => node.id));
    const visible = edges.filter((edge) => ids.has(edge.from.nodeId) && ids.has(edge.to.nodeId)).slice(0, MAX_GRAPH_EDGES);
    graph.setRecordedEdges(visible); camera.setRecordedEdges(visible); camera.setSelection(selected, related); syncControls();
    count.textContent = `${countOf(projection.nodes.length, "node")} · ${countOf(visible.length, "recorded link")} shown${
      omittedCounts([[projection.omittedNodes, "node"], [edges.length - visible.length, "link"]])}`;
  };
  const dispose = () => {
    chooser.close();
    const saved = camera.snapshot(); if (saved) cameras.set(identity, saved);
    viewport.removeEventListener("focusin", focusItem); viewport.removeEventListener("keydown", navigate);
    interactions.dispose(); motion.dispose(); camera.dispose();
  };
  return { pane, select: (id, relatedIds = []) => { selected = id; related = relatedIds; graph.select(id, relatedIds); camera.setSelection(id, relatedIds); },
    frameSelection: () => camera.frameSelection(), snapshotCamera: () => camera.snapshot(), restoreCamera: (state) => camera.restore(state),
    hasEvidence: graph.hasEvidence, setObservedCalls, setRecordedEdges, setExecutionPath: graph.setExecutionPath, setPinned: graph.setPinned,
    setLegend: (mode) => { const next = graphKey(mode); legend.replaceWith(next); legend = next; },
    setReplayState: (state) => { chooser.setTrace(state.trace); motion.update(state); }, cancelMotion: motion.stop, dispose };
}
