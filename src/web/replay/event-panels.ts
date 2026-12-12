// Renders the recorded timeline and event list for the current replay
// Shares matching events between counts, navigation and both panels

import { replay, visibleEvents, type ReplayFilter, type ReplayState } from "../../core/replay";
import type { Focus } from "../../core/replay/focus";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import { traceIndex, type TraceIndex } from "../../core/trace/indexing";
import { boundedText, element } from "../display";
import { action } from "../event-display";
import { matchingPrefixLength, RecordedFilters } from "../recorded/filters";
import { threadToken } from "../visual-encoding";
import { renderLanes } from "./events/lanes";
import { resetEventReveal, revealSelectedEvent } from "./events/scroll";
import { eventListKey, renderEventTable } from "./events/table";
import { resetTimelineReveal, revealTimelineSelection } from "./events/timeline-scroll";

interface EventActions {
  changed: () => void;
  nextMatching: () => void;
  threadChanged: (thread: string) => void;
  followResource: () => void;
  followInteraction: () => void;
  clear: () => void;
  resetWorkspace: () => void;
  fitTimeline: (height: number) => void;
  select: (event: TraceEvent) => void;
}

export class ReplayEventPanels {
  readonly timeline = element("section");
  readonly title = element("div");
  readonly lanes = element("div");
  readonly evidence = element("section");
  readonly head = element("div");
  readonly rows = element("div");
  readonly rangeStatus = element("p");
  private readonly thread = element("select");
  readonly filters: RecordedFilters;
  private readonly empty = element("p");
  private readonly emptyMessage = element("span");
  private readonly jump: HTMLButtonElement;
  private readonly rowCount = element("span");
  private readonly resource: HTMLButtonElement;
  private readonly interaction: HTMLButtonElement;
  private readonly clearFilter: HTMLButtonElement;
  private fullState: ReplayState | null = null;
  private matchingCache: { key: string; focus: Focus | null; events: TraceEvent[] } | null = null;

  constructor(private readonly actions: EventActions) {
    this.filters = new RecordedFilters(actions.changed, actions.nextMatching);
    this.empty.className = "recorded-empty";
    this.jump = action("", () => {
      actions.nextMatching();
      // The jump disappears as soon as its destination is shown
      this.rows.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    });
    this.empty.append(this.emptyMessage, this.jump);
    this.resource = action("Follow resource", actions.followResource);
    this.interaction = action("Follow interaction", actions.followInteraction);
    this.clearFilter = action("Clear filters", actions.clear);
    this.timeline.className = "timeline";
    this.timeline.setAttribute("aria-label", "Recorded thread lanes");
    this.title.className = "timeline-title";
    const fit = action("Fit lanes", () => actions.fitTimeline(Math.max(this.title.offsetHeight, this.lanes.scrollHeight) + 2));
    this.title.append(element("h2", "Recorded threads"), fit, element("span", "Cursor follows recorded events, not every instruction"));
    this.lanes.className = "thread-lanes";
    this.timeline.append(this.title, this.lanes);

    this.evidence.className = "recorded-evidence";
    this.head.className = "recorded-head";
    this.thread.setAttribute("aria-label", "Filter thread");
    this.thread.addEventListener("change", () => actions.threadChanged(this.thread.value));
    this.head.append(element("h2", "Events"), this.thread, this.resource, this.interaction,
      this.clearFilter, action("Reset workspace", actions.resetWorkspace), this.rowCount);
    this.rows.className = "recorded-rows";
    this.rows.setAttribute("role", "listbox");
    this.rows.setAttribute("aria-label", "Recorded events");
    this.rows.addEventListener("keydown", (event) => eventListKey(this.rows, event));
    this.rangeStatus.className = "range-status";
    this.rangeStatus.hidden = true;
    this.evidence.append(this.head, this.filters.host, this.rangeStatus, this.empty, this.rows);
  }

  attachFinding(lanes: HTMLElement, events: HTMLElement): void {
    // Finding panes are created after their shared replay elements
    this.timeline.append(lanes);
    this.evidence.append(events);
  }

  open(trace: ValidatedTrace, preview: boolean): void {
    // Identical filters must not reuse matches from the previous recording
    this.fullState = null;
    this.matchingCache = null;
    this.filters.setPreview(preview);
    this.filters.reset();
    this.thread.replaceChildren();
    const all = element("option", "All threads"); all.value = ""; this.thread.append(all);
    for (const thread of trace.bundle.threads) {
      const option = element("option", `${threadToken(trace, thread.id).label} · Thread ${boundedText(thread.nativeId, 25)}`);
      option.value = thread.id;
      this.thread.append(option);
    }
  }

  matching(index: TraceIndex, filter: ReplayFilter, focus: Focus | null): TraceEvent[] {
    const key = `${JSON.stringify(filter)}:${this.filters.version}`;
    if (this.matchingCache?.key === key && this.matchingCache.focus === focus) return this.matchingCache.events;
    // Whole-recording matches supply counts and destinations, never current resource values
    this.fullState ??= replay(index.trace, index.trace.orderedEvents.length);
    const events = this.filters.apply(visibleEvents(this.fullState, filter), index, focus);
    this.matchingCache = { key, focus, events };
    return events;
  }

  updateControls(state: ReplayState | null, filter: ReplayFilter): void {
    // The shared filter also covers lane clicks and returning from a finding
    this.thread.value = filter.threadId ?? "";
    this.thread.disabled = !state;
    if (!state) this.clearFilter.disabled = true;
  }

  render(state: ReplayState, selected: TraceEvent | undefined, selectedId: string | null, filter: ReplayFilter,
    focus: Focus | null, follow: boolean, findingActive: boolean): number | null {
    const index = traceIndex(state.trace);
    this.filters.update(index, state.cursor, focus);
    const range = filter.memorySpan;
    const generation = filter.allocationId;
    this.rangeStatus.hidden = findingActive || (!range && !generation);
    this.rangeStatus.textContent = generation ? `Following allocation generation ${generation}.`
      : range ? `Following byte range ${range.start}–${range.endExclusive}. Lifetimes may differ.` : "";
    this.clearFilter.disabled = Object.keys(filter).length === 0 && !this.filters.hasActive;
    const site = index.sitesById.get(selected?.siteId ?? "");
    this.resource.disabled = !selected || !(selected.resourceInstanceId || site?.resourceId);
    this.interaction.disabled = !state.evidenceQualified || !selected?.callId;
    const matching = this.matching(index, filter, focus);
    const visible = matching.slice(0, matchingPrefixLength(matching, index.eventPositions, state.cursor));
    renderLanes(this.lanes, state, visible, selectedId, this.actions.select, focus, follow, matching);
    renderEventTable(this.rows, this.rowCount, state.trace, visible, selectedId, this.actions.select, focus, matching.length, follow);
    const next = matching[visible.length];
    const position = next ? index.eventPositions.get(next.id)! : null;
    this.empty.hidden = visible.length > 0;
    if (!this.empty.hidden) {
      this.jump.hidden = position === null;
      if (position !== null) {
        this.jump.textContent = `Jump to event ${position}`;
        this.emptyMessage.textContent = state.cursor ? "The first match is ahead." : "Replay is at the start.";
      } else {
        this.emptyMessage.textContent = state.trace.orderedEvents.length
          ? "No events match these filters. Change the search or clear filters."
          : "This recording contains no events.";
      }
    }
    return position;
  }

  revealTimeline(trace: ValidatedTrace | null, selectedId: string | null, cursor: number, follow: boolean): void {
    const scroll = this.lanes.querySelector<HTMLElement>(".lane-axis-scroll");
    if (scroll && trace) {
      resetTimelineReveal(scroll);
      revealTimelineSelection(scroll, trace, selectedId, cursor, follow);
    }
  }

  revealEvents(trace: ValidatedTrace | null, selectedId: string | null, follow: boolean): void {
    // A reopened pane must reveal the selected row again
    resetEventReveal(this.rows);
    if (trace) revealSelectedEvent(this.rows, trace, selectedId, follow);
  }

  clear(): void {
    this.resource.disabled = this.interaction.disabled = true;
    this.lanes.replaceChildren();
    this.empty.hidden = true;
    this.rows.replaceChildren();
    this.rowCount.textContent = "";
  }
}
