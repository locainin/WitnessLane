// Handles graph panning, zoom and card movement
// Tracks card positions and position locks for the view
// Keeps layout changes separate from recorded execution

import type { GraphProjection } from "../../core/graph";
import type { GraphCamera } from "./camera";
import type { GraphDrawing } from "./drawing";
import { layoutGraph, type GraphLayout, type Point } from "./layout";

export type GraphPositions = { positions: Map<string, Point>; locked: Set<string>; columns: number | null };
type Drag = { id: number; nodeId: string; head: SVGGElement; startX: number; startY: number;
  previousX: number; previousY: number; moved: boolean; touch: boolean; original: Point | undefined };
const DRAG_THRESHOLD = 4;
const MIN_POSITION = 24;

export class GraphInteractions {
  private drag: Drag | null = null;
  private suppressClick = false;

  constructor(private readonly projection: GraphProjection, private readonly layout: GraphLayout,
    private readonly graph: GraphDrawing, private readonly camera: GraphCamera, private readonly viewport: HTMLElement,
    private readonly state: GraphPositions, private readonly selectionChanged: () => void) {
    for (const id of state.locked) graph.setLocked(id, true);
    viewport.addEventListener("pointerdown", this.pointerDown);
    viewport.addEventListener("pointermove", this.pointerMove);
    viewport.addEventListener("pointerup", this.pointerEnd);
    viewport.addEventListener("pointercancel", this.pointerEnd);
    viewport.addEventListener("lostpointercapture", this.pointerEnd);
    viewport.addEventListener("touchmove", this.touchMove, { passive: false });
    viewport.addEventListener("keydown", this.keyDown);
    viewport.addEventListener("click", this.click, true);
  }

  private redraw(): void {
    // The layout is presentation only and never changes recorded events
    Object.assign(this.layout, layoutGraph(this.projection, this.state.positions, this.state.columns ?? undefined));
    this.camera.layoutChanged(); this.graph.updateLayout(); this.selectionChanged();
  }

  private move(id: string, dx: number, dy: number): void {
    const box = this.layout.nodes.find((node) => node.id === id);
    if (!box || this.state.locked.has(id)) return;
    this.camera.takeOwnership();
    this.state.positions.set(id, { x: Math.max(MIN_POSITION, box.x + dx), y: Math.max(MIN_POSITION, box.y + dy) });
    this.redraw();
  }

  toggleLock(id: string): void {
    if (this.state.locked.has(id)) this.state.locked.delete(id);
    else {
      const box = this.layout.nodes.find((node) => node.id === id);
      if (!box) return;
      this.state.positions.set(id, { x: box.x, y: box.y }); this.state.locked.add(id);
    }
    this.graph.setLocked(id, this.state.locked.has(id));
  }

  reset(): void {
    this.state.positions.clear();
    for (const id of this.state.locked) this.graph.setLocked(id, false);
    this.state.locked.clear(); this.redraw();
  }

  private point(x: number, y: number): Point | null {
    // Screen coordinates include browser zoom and the current SVG scale
    const matrix = this.graph.drawing.getScreenCTM();
    if (!matrix) return null;
    const point = new DOMPoint(x, y).matrixTransform(matrix.inverse());
    return { x: point.x, y: point.y };
  }

  private readonly pointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.drag || !(event.target instanceof Element)) return;
    const head = event.target.closest<SVGGElement>(".node-select");
    const id = head?.parentElement?.dataset["nodeId"];
    const box = this.layout.nodes.find((node) => node.id === id);
    const point = this.point(event.clientX, event.clientY);
    if (!head || !id || !box || !point || point.y < box.y || point.y > box.y + 35 || this.state.locked.has(id)) return;
    this.drag = { id: event.pointerId, nodeId: id, head, startX: event.clientX, startY: event.clientY,
      previousX: event.clientX, previousY: event.clientY, moved: false, touch: event.pointerType === "touch", original: this.state.positions.get(id) };
    head.setPointerCapture(event.pointerId);
  };

  private readonly pointerMove = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.id) return;
    // A short move remains a click so normal evidence selection still works
    const wasMoved = drag.moved;
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= DRAG_THRESHOLD) drag.moved = true;
    if (drag.moved) {
      const previous = this.point(wasMoved ? drag.previousX : drag.startX, wasMoved ? drag.previousY : drag.startY);
      const current = this.point(event.clientX, event.clientY);
      if (previous && current) this.move(drag.nodeId, current.x - previous.x, current.y - previous.y);
      event.preventDefault();
    }
    drag.previousX = event.clientX; drag.previousY = event.clientY;
  };

  private readonly pointerEnd = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.id) return;
    // A canceled drag restores the position that was visible at pointer down
    if (event.type !== "pointerup" && drag.moved) {
      if (drag.original) this.state.positions.set(drag.nodeId, drag.original); else this.state.positions.delete(drag.nodeId);
      this.redraw();
    }
    this.suppressClick = event.type === "pointerup" && drag.moved;
    if (this.suppressClick) setTimeout(() => { this.suppressClick = false; }, 0);
    this.drag = null;
    if (drag.head.hasPointerCapture(event.pointerId)) drag.head.releasePointerCapture(event.pointerId);
  };

  private readonly touchMove = (event: TouchEvent): void => {
    // Some SVG hit targets still cancel pointer capture when the page starts scrolling
    if (this.drag?.touch && event.target instanceof Element && event.target.closest(".node-select") === this.drag.head && event.cancelable) {
      event.preventDefault();
    }
  };

  private readonly keyDown = (event: KeyboardEvent): void => {
    if (!(event.target instanceof Element)) return;
    const head = event.target.closest<SVGGElement>(".node-select");
    const id = head?.parentElement?.dataset["nodeId"];
    if (!id || this.state.locked.has(id)) return;
    const distance = event.shiftKey ? 1 : 20;
    const directions: Record<string, Point> = { ArrowLeft: { x: -distance, y: 0 }, ArrowRight: { x: distance, y: 0 },
      ArrowUp: { x: 0, y: -distance }, ArrowDown: { x: 0, y: distance } };
    const delta = directions[event.key];
    if (!delta) return;
    event.preventDefault(); event.stopPropagation(); this.move(id, delta.x, delta.y);
  };

  private readonly click = (event: MouseEvent): void => {
    if (this.suppressClick) { this.suppressClick = false; event.preventDefault(); event.stopImmediatePropagation(); }
  };

  dispose(): void {
    this.viewport.removeEventListener("pointerdown", this.pointerDown); this.viewport.removeEventListener("pointermove", this.pointerMove);
    this.viewport.removeEventListener("pointerup", this.pointerEnd); this.viewport.removeEventListener("pointercancel", this.pointerEnd);
    this.viewport.removeEventListener("lostpointercapture", this.pointerEnd);
    this.viewport.removeEventListener("touchmove", this.touchMove);
    this.viewport.removeEventListener("keydown", this.keyDown); this.viewport.removeEventListener("click", this.click, true);
  }
}
