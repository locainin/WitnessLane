// Controls graph scale, position and fitting
// Keeps automatic framing separate from manual navigation
// Waits for usable pane dimensions before fitting

import type { GraphEdge, GraphProjection, GraphSelection,
  GraphSelectionInput, ObservedCall } from "../../core/graph";
import { icon } from "../icons";
import { element } from "../display";
import { GRAPH_FIT_PADDING, observedRoute, routeRecordedEdges, type GraphLayout } from "./layout";

type Bounds = { x: number; y: number; width: number; height: number };
export type GraphCameraState = { scale: number; centerX: number; centerY: number; automatic: boolean };
type Pan = { id: number; x: number; y: number; left: number; top: number; moved: boolean; space: boolean };
const DRAG_THRESHOLD = 4;
// Card body text is 13px at full scale
const READABLE_SCALE = 12 / 13;

export class GraphCamera {
  readonly tools = element("div");
  readonly zoomLabel = element("span");
  private readonly canvas = element("div");
  private readonly observer: ResizeObserver;
  private readonly selectionButton: HTMLButtonElement;
  private scale = 1;
  private pending: "graph" | "selection" | "frame" | null = null;
  private automatic = true;
  private restorePending: boolean;
  private saved: GraphCameraState | null;
  private selected: Bounds | null = null;
  private selectionAnchor: Bounds | null = null;
  private frameRequest: number | null = null;
  private recordedEdges: readonly GraphEdge[] = [];
  private observedByEventId = new Map<string, ObservedCall[]>();
  private pan: Pan | null = null;
  private space = false;
  private suppressClick = false;
  private viewportWidth = 0;
  private viewportHeight = 0;

  constructor(private readonly projection: GraphProjection, private readonly layout: GraphLayout,
    private readonly drawing: SVGSVGElement, private readonly viewport: HTMLElement, saved: GraphCameraState | null = null,
    private readonly reflow?: (width: number, height: number) => void) {
    this.saved = saved; this.automatic = saved?.automatic ?? true;
    this.restorePending = !!saved && !this.automatic;
    if (this.restorePending && saved) this.scale = saved.scale;
    this.tools.className = "camera-tools";
    this.zoomLabel.className = "graph-scale";
    this.zoomLabel.setAttribute("role", "group");
    this.zoomLabel.setAttribute("aria-label", "Current zoom");
    this.addButton("−", "Zoom out", () => this.zoom(1 / 1.2));
    this.addButton("+", "Zoom in", () => this.zoom(1.2));
    this.addButton("", "Fit graph", () => this.fit("graph")).append(icon("fit"));
    this.selectionButton = this.addButton("Fit selection", "Fit selection", () => this.fit("selection"));
    this.selectionButton.disabled = true;
    this.addButton("100%", "100%", () => this.setScale(1));
    // Extra canvas on every side allows panning even when the graph fits
    this.canvas.style.position = "relative";
    this.drawing.style.position = "absolute";
    this.canvas.append(this.drawing); this.viewport.replaceChildren(this.canvas);
    this.resize();
    // A hidden view waits until it has dimensions before its first framing
    this.observer = new ResizeObserver(() => this.resized());
    this.observer.observe(viewport);
    viewport.addEventListener("pointerdown", this.pointerDown);
    viewport.addEventListener("pointermove", this.pointerMove);
    viewport.addEventListener("pointerup", this.pointerEnd);
    viewport.addEventListener("pointercancel", this.pointerEnd);
    viewport.addEventListener("lostpointercapture", this.pointerEnd);
    viewport.addEventListener("click", this.click, true);
    viewport.addEventListener("wheel", this.wheel, { passive: false });
    viewport.addEventListener("scroll", this.remember);
    document.addEventListener("keydown", this.keyDown, true);
    document.addEventListener("keyup", this.keyUp);
    document.addEventListener("visibilitychange", this.visibility);
    window.addEventListener("blur", this.blur);
    viewport.addEventListener("blur", this.blur);
  }

  private addButton(label: string, name: string, action: () => void): HTMLButtonElement {
    const button = element("button", label); button.type = "button";
    button.title = name === "100%" ? "Reset zoom to 100%" : name;
    button.setAttribute("aria-label", name); button.addEventListener("click", action);
    this.tools.append(button);
    return button;
  }

  private resize(): void {
    // Automatic framing and manual zoom share the same drawing scale
    this.zoomLabel.textContent = `${Math.round(this.scale * 100)}%`;
    // Switch the labels without moving the cards or recomputing their routes
    this.drawing.setAttribute("data-detail", this.scale < .55 ? "overview" : this.scale < .85 ? "compact" : "full");
    const width = this.layout.width * this.scale, height = this.layout.height * this.scale;
    this.viewportWidth = this.viewport.clientWidth; this.viewportHeight = this.viewport.clientHeight;
    const padX = this.viewportWidth / 2, padY = this.viewportHeight / 2;
    this.drawing.setAttribute("viewBox", `0 0 ${this.layout.width} ${this.layout.height}`);
    this.drawing.setAttribute("width", String(width)); this.drawing.setAttribute("height", String(height));
    this.drawing.style.left = `${padX}px`; this.drawing.style.top = `${padY}px`;
    this.canvas.style.width = `${width + 2 * padX}px`; this.canvas.style.height = `${height + 2 * padY}px`;
  }

  private resized(): void {
    if (this.viewport.clientWidth <= 2 * GRAPH_FIT_PADDING || this.viewport.clientHeight <= 2 * GRAPH_FIT_PADDING) return;
    if (this.automatic) this.reflow?.(this.viewport.clientWidth, this.viewport.clientHeight);
    // Equal padding on each side keeps the same graph point at the center
    this.resize();
    if (this.restorePending && this.saved) {
      this.restorePending = false;
      if (this.automatic) this.fit("graph", true);
      else this.viewport.scrollTo(this.saved.centerX * this.scale, this.saved.centerY * this.scale);
    } else if (this.pending) this.fit(this.pending);
    else if (this.automatic) this.fit("graph", true);
    else if (this.saved) {
      // Browser scroll limits can move a manually framed view during resize
      this.viewport.scrollTo(this.saved.centerX * this.scale, this.saved.centerY * this.scale);
    }
  }

  private setScale(scale: number, x = this.viewport.clientWidth / 2, y = this.viewport.clientHeight / 2): void {
    if (!this.viewport.clientWidth || !this.viewport.clientHeight) return;
    const padX = this.viewport.clientWidth / 2, padY = this.viewport.clientHeight / 2;
    // Keep the graph point under the pointer fixed as the scale changes
    const graphX = (this.viewport.scrollLeft + x - padX) / this.scale;
    const graphY = (this.viewport.scrollTop + y - padY) / this.scale;
    this.takeOwnership(); this.pending = null; this.restorePending = false; this.scale = scale; this.resize();
    this.viewport.scrollTo(padX + graphX * scale - x, padY + graphY * scale - y);
    this.remember();
  }

  private zoom(factor: number, x?: number, y?: number): void {
    this.setScale(Math.max(Math.min(.01, this.scale), Math.min(Math.max(8, this.scale), this.scale * factor)), x, y);
  }

  private fit(kind: "graph" | "selection" | "frame", automatic = false): void {
    let bounds = kind === "graph" ? { x: 0, y: 0, width: this.layout.width, height: this.layout.height } : this.selected;
    if (!bounds) {
      if (kind === "frame") {
        this.pending = null;
        if (this.automatic) this.fit("graph", true);
      }
      return;
    }
    if (this.viewport.clientWidth <= 2 * GRAPH_FIT_PADDING || this.viewport.clientHeight <= 2 * GRAPH_FIT_PADDING) {
      if (!automatic && kind !== "frame") { this.takeOwnership(); this.restorePending = false; }
      this.pending = kind; return;
    }
    if (!automatic) { this.takeOwnership(); this.restorePending = false; }
    this.pending = null; this.restorePending = false;
    this.scale = Math.min(Math.max(1, this.viewport.clientWidth - 2 * GRAPH_FIT_PADDING) / bounds.width,
      Math.max(1, this.viewport.clientHeight - 2 * GRAPH_FIT_PADDING) / bounds.height);
    if (kind === "frame") {
      this.scale = Math.max(READABLE_SCALE, Math.min(1, this.scale));
      const anchor = this.selectionAnchor ?? bounds;
      const width = Math.min(bounds.width, (this.viewport.clientWidth - 2 * GRAPH_FIT_PADDING) / this.scale);
      const height = Math.min(bounds.height, (this.viewport.clientHeight - 2 * GRAPH_FIT_PADDING) / this.scale);
      // Keep a selected heading visible when the full route cannot fit at a readable scale
      const start = (min: number, size: number, anchorMin: number, anchorSize: number, visible: number) =>
        Math.max(min, Math.min(min + size - visible, anchorMin + Math.min(anchorSize, visible) / 2 - visible / 2));
      bounds = { x: start(bounds.x, bounds.width, anchor.x, anchor.width, width),
        y: start(bounds.y, bounds.height, anchor.y, anchor.height, height), width, height };
    } else if (automatic) this.scale = Math.min(1, this.scale);
    this.resize();
    this.viewport.scrollTo((bounds.x + bounds.width / 2) * this.scale, (bounds.y + bounds.height / 2) * this.scale);
    this.remember();
  }

  setSelection(id: GraphSelectionInput | null, related: readonly GraphSelectionInput[] = []): void {
    const anyIds = new Set<string>();
    const typed = new Set<string>();
    const eventIds = new Set<string>();
    const add = (selection: GraphSelectionInput | null) => {
      if (typeof selection === "string") {
        anyIds.add(selection);
        eventIds.add(selection);
      } else if (selection !== null) {
        typed.add(`${selection.kind}:${selection.id}`);
        if (selection.kind === "event") eventIds.add(selection.id);
      }
    };
    add(id);
    for (const item of related) add(item);
    const matches = (target: GraphSelection) => anyIds.has(target.id) || typed.has(`${target.kind}:${target.id}`);
    const sourceMatches = (value: string) => anyIds.has(value) || typed.has(`source:${value}`);
    const nodeIds = new Set(this.projection.nodes.filter((node) => (node.selection && matches(node.selection)) ||
      node.evidence.some((item) => sourceMatches(item.id)) ||
      node.rows.some((row) => row.evidence.some((item) => sourceMatches(item.id)))).map((node) => node.id));
    const edgeIds = new Set<string>();
    let edgeAnchor: string | undefined;
    for (const edge of [...this.projection.edges, ...this.recordedEdges]) if ((edge.selection && matches(edge.selection)) ||
      edge.evidence.some((item) => sourceMatches(item.id))) {
      nodeIds.add(edge.from.nodeId); nodeIds.add(edge.to.nodeId); edgeIds.add(edge.id);
      edgeAnchor ??= edge.from.nodeId;
    }
    const calls: ObservedCall[] = [];
    for (const eventId of eventIds) {
      const matched = this.observedByEventId.get(eventId);
      if (matched) calls.push(...matched);
    }
    for (const call of calls) { nodeIds.add(call.fromNodeId); nodeIds.add(call.toNodeId); }
    const boxes = this.layout.nodes.filter((box) => nodeIds.has(box.id));
    // Start with the recorded caller when the whole selection cannot fit
    const anchorId = calls[0]?.fromNodeId ?? edgeAnchor;
    this.selectionAnchor = boxes.find((box) => box.id === anchorId) ?? boxes[0] ?? null;
    const points = [...this.layout.edges, ...routeRecordedEdges(this.recordedEdges, this.layout)]
      .filter((edge) => edgeIds.has(edge.id)).flatMap((edge) => edge.points);
    const locations = new Map(this.layout.nodes.map((box) => [box.id, box]));
    for (const call of calls) {
      const route = observedRoute(call, locations);
      if (route) points.push(...route.points, route.label);
    }
    if (boxes.length) {
      const x = Math.min(...boxes.map((box) => box.x), ...points.map((point) => point.x));
      const y = Math.min(...boxes.map((box) => box.y), ...points.map((point) => point.y));
      this.selected = { x, y, width: Math.max(...boxes.map((box) => box.x + box.width), ...points.map((point) => point.x)) - x,
        height: Math.max(...boxes.map((box) => box.y + box.height), ...points.map((point) => point.y)) - y };
    } else this.selected = null;
    this.selectionButton.disabled = !this.selected;
  }

  setRecordedEdges(edges: readonly GraphEdge[]): void { this.recordedEdges = edges; }
  setObservedCalls(calls: readonly ObservedCall[]): void {
    this.observedByEventId.clear();
    for (const call of calls) {
      const list = this.observedByEventId.get(call.eventId);
      if (list) list.push(call);
      else this.observedByEventId.set(call.eventId, [call]);
    }
  }
  private retryAfterReveal(): void {
    if (this.frameRequest !== null) return;
    // A hide and reveal in one paint can be combined by ResizeObserver
    this.frameRequest = window.requestAnimationFrame(() => {
      this.frameRequest = null;
      if (this.pending === "frame" || this.restorePending) this.resized();
    });
  }

  frameSelection(): void {
    if (!this.selected) return;
    if (this.viewport.clientWidth > 2 * GRAPH_FIT_PADDING && this.viewport.clientHeight > 2 * GRAPH_FIT_PADDING && this.automatic) {
      this.reflow?.(this.viewport.clientWidth, this.viewport.clientHeight);
    }
    this.restorePending = false;
    this.fit("frame");
    if (this.pending === "frame") this.retryAfterReveal();
  }
  layoutChanged(): void { this.resize(); }
  takeOwnership(): void { this.automatic = false; }

  private readonly pointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.pan) return;
    if (!this.space && event.target !== this.viewport && event.target !== this.canvas && event.target !== this.drawing) return;
    // Capture keeps the drag active after the pointer leaves the canvas
    this.pending = null; this.restorePending = false;
    this.pan = { id: event.pointerId, x: event.clientX, y: event.clientY, left: this.viewport.scrollLeft,
      top: this.viewport.scrollTop, moved: false, space: this.space };
    this.viewport.setPointerCapture(event.pointerId);
    event.preventDefault(); event.stopImmediatePropagation();
  };

  private readonly pointerMove = (event: PointerEvent): void => {
    const pan = this.pan;
    if (!pan || pan.id !== event.pointerId) return;
    const dx = event.clientX - pan.x, dy = event.clientY - pan.y;
    if (Math.hypot(dx, dy) >= DRAG_THRESHOLD) pan.moved = true;
    if (pan.moved) {
      this.takeOwnership(); this.viewport.scrollTo(pan.left - dx, pan.top - dy);
      // Save the drag before a resize can clamp the browser scroll position
      this.remember();
    }
  };

  private readonly pointerEnd = (event: PointerEvent): void => {
    if (!this.pan || this.pan.id !== event.pointerId) return;
    this.suppressClick = event.type === "pointerup" && (this.pan.moved || this.pan.space);
    if (this.suppressClick) setTimeout(() => { this.suppressClick = false; }, 0);
    this.pan = null;
    if (this.viewport.hasPointerCapture(event.pointerId)) this.viewport.releasePointerCapture(event.pointerId);
  };

  private readonly click = (event: MouseEvent): void => {
    if (this.suppressClick) { this.suppressClick = false; event.preventDefault(); event.stopImmediatePropagation(); }
  };

  private readonly wheel = (event: WheelEvent): void => {
    if (!event.ctrlKey) { this.takeOwnership(); return; }
    event.preventDefault();
    const rect = this.viewport.getBoundingClientRect();
    const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport.clientHeight : 1;
    this.zoom(Math.exp(-event.deltaY * units * .002), event.clientX - rect.left, event.clientY - rect.top);
  };

  private readonly keyDown = (event: KeyboardEvent): void => {
    if (event.target === this.viewport && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.code)) this.takeOwnership();
    if (event.code !== "Space" || event.target !== this.viewport) return;
    this.space = true;
    event.preventDefault();
  };
  private readonly keyUp = (event: KeyboardEvent): void => { if (event.code === "Space") this.space = false; };
  private readonly blur = (): void => { this.space = false; };
  private readonly visibility = (): void => { if (document.hidden) this.space = false; };

  private readonly remember = (): void => {
    if (!this.restorePending && this.viewportWidth && this.viewportHeight &&
        this.viewport.clientWidth === this.viewportWidth && this.viewport.clientHeight === this.viewportHeight) {
      this.saved = { scale: this.scale, centerX: this.viewport.scrollLeft / this.scale, centerY: this.viewport.scrollTop / this.scale, automatic: this.automatic };
    }
  };

  snapshot(): GraphCameraState | null {
    if (!this.pending) this.remember();
    return this.saved;
  }

  restore(state: GraphCameraState | null): void {
    if (!state) return;
    // Keep automatic fitting and manual framing distinct after returning to replay
    this.automatic = state.automatic; this.saved = { ...state }; this.scale = state.scale;
    this.pending = null; this.restorePending = true; this.resized();
    if (this.restorePending) this.retryAfterReveal();
  }

  dispose(): void {
    if (this.frameRequest !== null) window.cancelAnimationFrame(this.frameRequest);
    this.observer.disconnect();
    this.viewport.removeEventListener("pointerdown", this.pointerDown); this.viewport.removeEventListener("pointermove", this.pointerMove);
    this.viewport.removeEventListener("pointerup", this.pointerEnd); this.viewport.removeEventListener("pointercancel", this.pointerEnd);
    this.viewport.removeEventListener("lostpointercapture", this.pointerEnd);
    this.viewport.removeEventListener("click", this.click, true); this.viewport.removeEventListener("wheel", this.wheel);
    this.viewport.removeEventListener("scroll", this.remember);
    document.removeEventListener("keydown", this.keyDown, true); document.removeEventListener("keyup", this.keyUp);
    document.removeEventListener("visibilitychange", this.visibility); window.removeEventListener("blur", this.blur);
    this.viewport.removeEventListener("blur", this.blur);
  }
}
