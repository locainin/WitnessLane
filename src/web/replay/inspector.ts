// Organizes selected evidence and recording review into accessible tabs
// Keeps each panel's scroll position while switching between them

import { element } from "../display";

export type InspectorView = "selected" | "review";

export interface InspectorSnapshot {
  readonly view: InspectorView;
  readonly positions: Readonly<Record<InspectorView, number>>;
}

let inspectorCount = 0;

export class ReplayInspector {
  readonly host = element("aside");
  readonly selected = element("section");
  readonly review = element("section");
  private readonly tabs: Record<InspectorView, HTMLButtonElement> = {
    selected: element("button", "Selected"),
    review: element("button", "Review"),
  };
  private readonly positions: Record<InspectorView, number> = { selected: 0, review: 0 };
  private current: InspectorView = "review";
  private scrollObserver: ResizeObserver | null = null;

  constructor() {
    this.host.className = "inspector replay-inspector";
    const tablist = element("div");
    tablist.className = "replay-inspector-tabs";
    tablist.setAttribute("role", "tablist");
    tablist.setAttribute("aria-label", "Inspector views");
    const prefix = `replay-inspector-${++inspectorCount}`;

    for (const view of ["selected", "review"] as const) {
      const tab = this.tabs[view];
      const panel = this[view];
      tab.type = "button";
      tab.id = `${prefix}-${view}-tab`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", `${prefix}-${view}-panel`);
      tab.setAttribute("aria-selected", String(view === this.current));
      tab.tabIndex = view === this.current ? 0 : -1;
      tab.addEventListener("click", () => this.show(view));
      tab.addEventListener("keydown", (event) => this.keyDown(event, view));
      panel.id = `${prefix}-${view}-panel`;
      panel.className = "replay-inspector-panel";
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tab.id);
      panel.tabIndex = 0;
      panel.hidden = view !== this.current;
      panel.addEventListener("scroll", () => {
        if (!this.scrollObserver && panel.getClientRects().length) this.positions[view] = panel.scrollTop;
      });
      tablist.append(tab);
    }
    this.host.append(tablist, this.selected, this.review);
  }

  get view(): InspectorView {
    return this.current;
  }

  snapshot(): InspectorSnapshot {
    const panel = this[this.current];
    if (!this.scrollObserver && panel.getClientRects().length) this.positions[this.current] = panel.scrollTop;
    return { view: this.current, positions: { ...this.positions } };
  }

  restore(snapshot: InspectorSnapshot): void {
    this.show(snapshot.view);
    this.positions.selected = snapshot.positions.selected;
    this.positions.review = snapshot.positions.review;
    this.restoreVisiblePosition();
  }

  dispose(): void {
    this.scrollObserver?.disconnect();
    this.scrollObserver = null;
  }

  show(view: InspectorView): void {
    if (view === this.current) return;
    const previous = this.current;
    const active = document.activeElement;
    // A focused control cannot stay in a panel that becomes hidden
    const moveFocus = this[previous].contains(active) || this.tabs[previous] === active;
    // Hidden workspaces report zero even when the panel was scrolled
    if (!this.scrollObserver && this[previous].getClientRects().length) this.positions[previous] = this[previous].scrollTop;
    this[previous].hidden = true;
    this.tabs[previous].setAttribute("aria-selected", "false");
    this.tabs[previous].tabIndex = -1;
    this.current = view;
    this[view].hidden = false;
    this.tabs[view].setAttribute("aria-selected", "true");
    this.tabs[view].tabIndex = 0;
    this[view].scrollTop = this.positions[view];
    if (moveFocus) this.tabs[view].focus({ preventScroll: true });
  }

  reset(): void {
    this.positions.selected = 0;
    this.positions.review = 0;
    this[this.current].scrollTop = 0;
    this.show("review");
    this.restoreVisiblePosition();
  }

  private restoreVisiblePosition(): void {
    const panel = this[this.current];
    if (panel.getClientRects().length) {
      panel.scrollTop = this.positions[this.current];
      this.dispose();
      return;
    }
    // A collapsed workspace needs its scroll restored after it becomes visible
    if (!this.scrollObserver) {
      this.scrollObserver = new ResizeObserver(() => this.restoreVisiblePosition());
      this.scrollObserver.observe(this.host);
    }
  }

  private keyDown(event: KeyboardEvent, view: InspectorView): void {
    const next = event.key === "Home" ? "selected" : event.key === "End" ? "review"
      : event.key === "ArrowLeft" || event.key === "ArrowRight" ? view === "selected" ? "review" : "selected" : null;
    if (!next) return;
    event.preventDefault();
    this.show(next);
    // Focus stays on the chosen tab without shifting the surrounding page
    this.tabs[next].focus({ preventScroll: true });
  }
}
