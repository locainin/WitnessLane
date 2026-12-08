// Shares fixed playback cadence and compact navigation across replay formats

import { element } from "../display";
import { action, navigationMenu } from "../event-display";
import type { WorkspaceLayout } from "../workspace/layout";

export function replayCadence(change: () => void): { select: HTMLSelectElement; note: HTMLElement } {
  const select = element("select");
  const note = element("span", "Fixed event cadence. Original execution timing is not preserved.");
  note.id = "replay-cadence-note";
  note.className = "replay-cadence-note";
  select.setAttribute("aria-label", "Replay cadence");
  select.setAttribute("aria-describedby", note.id);
  select.title = note.textContent ?? "";
  for (const [milliseconds, rate] of [[1000, 1], [500, 2], [250, 4], [100, 10]] as const) {
    const option = element("option", `${rate} events/s`);
    option.value = String(milliseconds);
    select.append(option);
  }
  select.value = "500";
  select.addEventListener("change", change);
  return { select, note };
}

function placeReplayOptions(bar: HTMLElement, menu: HTMLDetailsElement, ...options: HTMLElement[]): () => void {
  const compact = matchMedia("(max-width: 640px)");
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

// Wires the shared scrub slider, cursor checkboxes, and compact navigation bar
export function populateReplayControls(options: {
  readonly bar: HTMLElement;
  readonly previous: HTMLButtonElement;
  readonly next: HTMLButtonElement;
  readonly play: HTMLButtonElement;
  readonly cadence: ReturnType<typeof replayCadence>;
  readonly firstFinding: HTMLButtonElement;
  readonly menuButtons: readonly HTMLButtonElement[];
  readonly scrub: HTMLInputElement;
  readonly position: HTMLElement;
  readonly follow: HTMLInputElement;
  readonly pauseAtFinding: HTMLInputElement;
  readonly loop: HTMLElement;
  readonly scheduleSeek: (position: number) => void;
  readonly flushSeek: () => void;
  readonly followChanged: () => void;
}): () => void {
  const { bar, previous, next, play, cadence, firstFinding, menuButtons, scrub, position, follow, pauseAtFinding, loop } = options;
  bar.className = "replay-controls";
  position.className = "replay-position";
  scrub.type = "range";
  scrub.min = "0";
  scrub.value = "0";
  scrub.setAttribute("aria-label", "Replay position");
  scrub.addEventListener("input", () => options.scheduleSeek(Number(scrub.value)));
  // A completed drag must commit the last scheduled position
  scrub.addEventListener("change", options.flushSeek);
  follow.type = "checkbox";
  follow.checked = true;
  follow.addEventListener("change", options.followChanged);
  const followLabel = element("label"); followLabel.append(follow, document.createTextNode(" Follow cursor"));
  pauseAtFinding.type = "checkbox";
  pauseAtFinding.checked = true;
  const pauseLabel = element("label"); pauseLabel.append(pauseAtFinding, document.createTextNode(" Pause at finding"));
  const { menu: navigation, dispose: disposeMenu } = navigationMenu(...menuButtons);
  bar.append(previous, next, play, cadence.select, cadence.note, firstFinding, navigation, scrub, position);
  const disposeOptions = placeReplayOptions(bar, navigation, followLabel, pauseLabel, loop);
  return () => { disposeOptions(); disposeMenu(); };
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
