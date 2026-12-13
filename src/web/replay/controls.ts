// Keeps secondary controls and pane selection usable at narrow widths
import { element } from "../display";
import { action } from "../event-display";
import type { WorkspaceLayout } from "../workspace/layout";

export function placeReplayOptions(bar: HTMLElement, menu: HTMLDetailsElement, ...options: HTMLElement[]): () => void {
  const compact = matchMedia("(width < 1200px)");
  const panel = menu.querySelector<HTMLElement>(".replay-more-body")!;
  const toggle = menu.querySelector<HTMLElement>("summary")!;
  const group = element("div");
  group.className = "replay-secondary-options";
  group.append(...options);
  const place = (): void => {
    const focused = document.activeElement;
    const restoreFocus = focused instanceof HTMLElement && group.contains(focused);
    (compact.matches ? panel : bar).append(group);
    toggle.textContent = compact.matches ? "Replay options" : "More navigation";
    if (restoreFocus) (compact.matches && !menu.open ? toggle : focused).focus({ preventScroll: true });
  };
  compact.addEventListener("change", place);
  place();
  return () => compact.removeEventListener("change", place);
}

export type CompactView = "finding" | "map" | "events";

export class CompactReplayViews {
  readonly host = element("div");
  private readonly views = new Map<CompactView, HTMLButtonElement>();
  private readonly compact = matchMedia("(max-width: 640px)");
  private readonly presentEventPane = () => this.layout.present("replay-events", this.compact.matches && this.container.dataset["compactView"] === "events");

  constructor(private readonly container: HTMLElement, private readonly layout: WorkspaceLayout) {
    // The compact presentation owns no recording, cursor, or persisted pane settings
    this.host.className = "compact-replay";
    this.host.hidden = true;
    const group = element("div");
    group.className = "compact-replay-views";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Compact replay views");
    for (const [view, label] of [["finding", "Review"], ["map", "Functions"], ["events", "Events"]] as const) {
      const button = action(label, () => this.select(view));
      this.views.set(view, button);
      group.append(button);
    }
    this.host.append(group);
    this.compact.addEventListener("change", this.presentEventPane);
  }

  open(): void {
    this.host.hidden = false;
    this.select("finding", false);
  }

  revealFinding(): void {
    if (this.compact.matches && !this.host.hidden) this.select("finding");
  }

  get view(): CompactView {
    const view = this.container.dataset["compactView"];
    return view === "map" || view === "events" ? view : "finding";
  }

  restore(view: CompactView): void { this.select(view, false); }

  dispose(): void { this.compact.removeEventListener("change", this.presentEventPane); }

  private select(view: CompactView, expand = true): void {
    this.container.dataset["compactView"] = view;
    for (const [key, button] of this.views) button.setAttribute("aria-pressed", String(key === view));
    // Compact events are visible even when the desktop pane is saved as collapsed
    this.presentEventPane();
    if (expand && view === "finding") this.layout.reveal("replay-inspector");
  }
}
