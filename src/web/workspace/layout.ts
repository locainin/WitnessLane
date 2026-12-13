// Manages resizable workspace panes and splitters
// Stores pane sizes and handles pointer and keyboard changes
// Keeps drag ownership and cancellation consistent

import { element } from "../display";

type SplitOptions = {
  key: string; label: string; orientation: "vertical" | "horizontal";
  initial: number; min: number; max: number; initiallyCollapsed?: boolean; onExpand?: () => void;
};
type PaneSize = { size: number; expanded: number };
type Drag = PaneSize & { pointer: number; coordinate: number; extent: number };

export function paneSizeAfterMove(start: number, delta: number, extent: number, min: number, max: number): number {
  if (extent <= 0) return start;
  return Math.max(min, Math.min(max, start - delta / extent * 100));
}

function sizeRecord(value: unknown): value is PaneSize {
  return !!value && typeof value === "object" && "size" in value && "expanded" in value &&
    typeof value.size === "number" && typeof value.expanded === "number" &&
    Number.isFinite(value.size) && Number.isFinite(value.expanded);
}

function withinBounds(value: number, options: SplitOptions): boolean { return value >= options.min && value <= options.max; }

function validSavedSize(value: unknown, options: SplitOptions): value is PaneSize {
  if (!sizeRecord(value)) return false;
  return (value.size === 0 || withinBounds(value.size, options)) && withinBounds(value.expanded, options);
}

function savedSize(key: string, options: SplitOptions): PaneSize | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (validSavedSize(raw, options)) return { size: raw.size, expanded: raw.expanded };
  } catch {
    // An unavailable or stale preference falls back to the default
  }
  return null;
}

class PaneSplitter {
  private readonly splitter = element("div");
  private readonly toggleButton = element("button");
  private readonly storageKey: string;
  private size: number;
  private expanded: number;
  private presented = false;
  private drag: Drag | null = null;

  constructor(container: HTMLElement, private readonly first: HTMLElement, private readonly pane: HTMLElement, private readonly options: SplitOptions) {
    this.storageKey = `witnesslane.workspace.${options.key}`;
    const saved = savedSize(this.storageKey, options);
    this.size = saved?.size ?? (options.initiallyCollapsed ? 0 : options.initial);
    this.expanded = saved?.expanded ?? options.initial;
    if (options.key === "replay-timeline") pane.toggleAttribute("data-auto-lanes", !saved);
    this.splitter.className = `workspace-splitter ${options.orientation}`;
    this.splitter.tabIndex = 0;
    this.splitter.setAttribute("role", "separator");
    this.splitter.setAttribute("aria-label", options.label);
    this.splitter.setAttribute("aria-orientation", options.orientation);
    this.splitter.setAttribute("aria-valuemin", "0");
    this.splitter.setAttribute("aria-valuemax", String(options.max));
    this.splitter.title = `Resize ${options.label}; Enter or double-click shows or hides`;
    pane.id = `workspace-${options.key}`;
    this.splitter.setAttribute("aria-controls", pane.id);
    this.toggleButton.type = "button";
    this.toggleButton.setAttribute("aria-controls", pane.id);
    this.toggleButton.addEventListener("click", () => this.toggle());
    if (options.key === "replay-events") {
      // Resizing and opening the pane have separate pointer and keyboard targets
      const handle = element("div");
      handle.className = "events-pane-handle";
      handle.append(this.splitter, this.toggleButton);
      container.insertBefore(handle, pane);
    } else {
      // Compact layouts hide splitters, but their panes still need a local recovery control
      this.toggleButton.className = "workspace-pane-toggle";
      container.insertBefore(this.splitter, pane);
      container.insertBefore(this.toggleButton, pane);
    }
    this.splitter.addEventListener("keydown", (event) => this.keyDown(event));
    this.splitter.addEventListener("dblclick", () => this.toggle());
    this.splitter.addEventListener("pointerdown", (event) => this.pointerDown(event));
    this.splitter.addEventListener("pointermove", (event) => this.pointerMove(event));
    this.splitter.addEventListener("pointerup", (event) => this.pointerUp(event));
    this.splitter.addEventListener("pointercancel", (event) => this.pointerCancel(event));
    this.splitter.addEventListener("lostpointercapture", (event) => this.pointerCancel(event));
    this.render();
  }

  private render(): void {
    this.pane.hidden = this.size === 0 && !this.presented;
    this.first.style.flex = `${this.size === 0 ? 100 : 100 - this.size} 1 0`;
    this.pane.style.flex = `${this.size} 1 0`;
    this.splitter.setAttribute("aria-valuenow", String(Math.round(this.size)));
    this.splitter.setAttribute("aria-valuetext", this.size === 0 ? "Collapsed" : `${Math.round(this.size)}%`);
    this.toggleButton.textContent = `${this.size ? "Hide" : "Show"} ${this.options.label.toLowerCase()}`;
    this.toggleButton.setAttribute("aria-expanded", String(this.size !== 0));
  }

  private save(): void {
    try { localStorage.setItem(this.storageKey, JSON.stringify({ size: this.size, expanded: this.expanded })); } catch {
      // Resizing stays available when storage is disabled
    }
  }

  private set(value: number): void {
    this.pane.removeAttribute("data-auto-lanes");
    const wasCollapsed = this.size === 0;
    this.size = value === 0 ? 0 : Math.max(this.options.min, Math.min(this.options.max, value));
    if (this.size) this.expanded = this.size;
    this.render();
    if (wasCollapsed && this.size) this.options.onExpand?.();
  }

  private toggle(): void { this.endDrag(false); this.set(this.size ? 0 : this.expanded); this.save(); }

  private keyboardSize(key: string): number | null {
    const smaller = this.options.orientation === "vertical" ? "ArrowRight" : "ArrowDown";
    const larger = this.options.orientation === "vertical" ? "ArrowLeft" : "ArrowUp";
    if (key === "Home") return 0;
    if (key === "End") return this.options.max;
    if (key === larger) return this.size ? this.size + 5 : this.options.min;
    if (key === smaller && this.size) return this.size - 5;
    return null;
  }

  private keyDown(event: KeyboardEvent): void {
    if (event.key === "Enter") this.toggle();
    else {
      const value = this.keyboardSize(event.key);
      if (value === null) return;
      this.endDrag(false);
      this.set(value); this.save();
    }
    event.preventDefault();
  }

  private coordinate(event: PointerEvent): number { return this.options.orientation === "vertical" ? event.clientX : event.clientY; }

  private extent(): number {
    const first = this.first.getBoundingClientRect();
    const pane = this.pane.getBoundingClientRect();
    return this.options.orientation === "vertical" ? first.width + pane.width : first.height + pane.height;
  }

  private pointerDown(event: PointerEvent): void {
    if (event.button !== 0 || this.drag) return;
    this.drag = { pointer: event.pointerId, coordinate: this.coordinate(event), size: this.size, expanded: this.expanded, extent: this.extent() };
    this.splitter.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  private pointerMove(event: PointerEvent): void {
    if (!this.drag || this.drag.pointer !== event.pointerId) return;
    this.set(paneSizeAfterMove(this.drag.size, this.coordinate(event) - this.drag.coordinate, this.drag.extent, this.options.min, this.options.max));
  }

  private pointerUp(event: PointerEvent): void {
    if (this.drag?.pointer === event.pointerId) { this.endDrag(false); this.save(); }
  }

  private pointerCancel(event: PointerEvent): void {
    if (this.drag?.pointer !== event.pointerId) return;
    this.endDrag(true);
  }

  private endDrag(restore: boolean): void {
    const prior = this.drag;
    if (!prior) return;
    this.drag = null;
    if (restore) { this.set(prior.size); this.expanded = prior.expanded; }
    if (this.splitter.hasPointerCapture(prior.pointer)) this.splitter.releasePointerCapture(prior.pointer);
  }

  reveal(): void { if (this.size === 0) this.set(this.expanded); }

  snapshot(): PaneSize { return { size: this.size, expanded: this.expanded }; }

  restore(state: PaneSize): void {
    this.endDrag(false);
    this.size = state.size;
    this.expanded = state.expanded;
    this.render();
  }

  present(visible: boolean): void {
    if (this.presented === visible) return;
    const wasHidden = this.pane.hidden;
    this.presented = visible;
    this.render();
    if (wasHidden && !this.pane.hidden) this.options.onExpand?.();
  }

  fit(pixels: number): void {
    if (!Number.isFinite(pixels) || pixels <= 0) return;
    const extent = this.extent();
    if (extent <= 0) return;
    this.endDrag(false);
    this.set(pixels / extent * 100); this.save();
  }

  reset(): void {
    this.endDrag(false);
    this.expanded = this.options.initial; this.set(this.options.initiallyCollapsed ? 0 : this.options.initial);
    if (this.options.key === "replay-timeline") this.pane.setAttribute("data-auto-lanes", "");
    try { localStorage.removeItem(this.storageKey); } catch {
      // The in-memory layout still returns to its default
    }
  }
}

export class WorkspaceLayout {
  private readonly splitters = new Map<string, PaneSplitter>();
  split(container: HTMLElement, first: HTMLElement, pane: HTMLElement, options: SplitOptions): void {
    this.splitters.set(options.key, new PaneSplitter(container, first, pane, options));
  }
  reveal(key: string): void { this.splitters.get(key)?.reveal(); }
  snapshot(): ReadonlyMap<string, PaneSize> { return new Map([...this.splitters].map(([key, pane]) => [key, pane.snapshot()])); }
  restore(snapshot: ReadonlyMap<string, PaneSize>): void { for (const [key, state] of snapshot) this.splitters.get(key)?.restore(state); }
  present(key: string, visible: boolean): void { this.splitters.get(key)?.present(visible); }
  fit(key: string, pixels: number): void { this.splitters.get(key)?.fit(pixels); }
  reset(): void { for (const splitter of this.splitters.values()) splitter.reset(); }
}
