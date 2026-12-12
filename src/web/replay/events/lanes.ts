// Renders recorded threads on a shared event index
// Positions visible events in their current timeline window
// Keeps lane selection linked to the replay cursor

import { matchesFocus, type Focus } from "../../../core/replay/focus";
import type { ReplayState, ReplayThread } from "../../../core/replay";
import { traceIndex, type TraceIndex } from "../../../core/trace/indexing";
import type { TraceEvent, ValidatedTrace } from "../../../core/trace";
import { boundedText, element } from "../../display";
import { matchingPrefixLength } from "../../recorded/filters";
import { icon } from "../../icons";
import { action } from "../../event-display";
import { nearestMatchingWindowStart, previousWindowStart, windowJumpTarget } from "./window";
import { eventPresentation, markIcon } from "./mark";
import { revealTimelineSelection } from "./timeline-scroll";
import { EVENT_WINDOW_SIZE, MAX_VISIBLE_THREADS, eventWindow, laneColumn, threadToken } from "../../visual-encoding";

type WindowState = { trace: ValidatedTrace; start: number; cursor: number; follow: boolean };
const windows = new WeakMap<HTMLElement, WindowState>();

export function resetLaneWindow(container: HTMLElement): void { windows.delete(container); }

export function snapshotLaneWindow(container: HTMLElement): WindowState | undefined { return windows.get(container); }

export function restoreLaneWindow(container: HTMLElement, state: WindowState | undefined): void {
  if (state) windows.set(container, state);
  else resetLaneWindow(container);
}

type LaneInput = {
  container: HTMLElement;
  state: ReplayState;
  visible: readonly TraceEvent[];
  matching: readonly TraceEvent[];
  selectedId: string | null;
  select: (event: TraceEvent) => void;
  focus: Focus | null;
  follow: boolean;
  thread: string | undefined;
  threadChanged: (thread: string) => void;
  fitTimeline: (height: number) => void;
};

type LaneContext = LaneInput & { index: TraceIndex; events: TraceEvent[]; start: number; end: number };

function laneContext(index: TraceIndex, thread: ReplayThread): string {
  // Bound the displayed stack so a deep recording stays responsive during playback
  const omitted = Math.max(0, thread.context.length - 3);
  const names = thread.context.slice(-3).map((id) => {
    const call = index.callsById.get(id);
    return boundedText(call ? index.callablesById.get(call.callableId)?.name ?? "Unknown" : "Unknown", 35);
  });
  if (!names.length) return thread.contextUncertain ? "Unknown after missing evidence" : "No active recorded scope";
  return `${thread.contextUncertain ? "Partial · " : ""}${omitted ? `${omitted} earlier → ` : ""}${names.join(" → ")}`;
}

function laneEvent(context: LaneContext, event: TraceEvent): HTMLButtonElement {
  const position = context.index.eventPositions.get(event.id)!;
  const mark = eventPresentation(event, context.state.evidenceQualified);
  const token = threadToken(context.state.trace, event.threadId);
  const item = action("", () => context.select(event));
  item.className = `lane-event ${mark.className} ${token.className}`;
  const label = element("span", mark.label); label.className = "lane-event-label";
  item.append(markIcon(mark.symbol), label);
  item.dataset["eventId"] = event.id;
  item.dataset["eventIndex"] = String(position);
  item.style.gridColumn = String(laneColumn(position, context.start, context.end));
  item.setAttribute("aria-pressed", String(event.id === context.selectedId));
  item.setAttribute("aria-label", `Event ${position}, ${token.label}, ${mark.label}${event.value === null ? "" : `, value ${event.value}`}`);
  item.title = `${position} · ${mark.label}${event.value === null ? "" : ` · ${event.value}`}`;
  if (context.focus && matchesFocus(context.index, context.focus, event)) item.classList.add("pinned");
  return item;
}

function createLane(context: LaneContext, thread: ReplayThread): HTMLElement {
  const native = context.state.trace.bundle.threads.find((item) => item.id === thread.id)!;
  const token = threadToken(context.state.trace, thread.id);
  const row = element("div"); row.className = "thread-lane";
  const active = context.thread === thread.id;
  const heading = action("", () => context.threadChanged(active ? "" : thread.id));
  heading.className = `lane-thread ${token.className}`;
  heading.dataset["thread"] = thread.id;
  heading.setAttribute("aria-pressed", String(active));
  heading.setAttribute("aria-label", `Filter by ${token.label}`);
  const status = context.state.evidenceQualified ? laneContext(context.index, thread) : "Unverified context";
  const name = `${token.label} · Thread ${boundedText(native.nativeId, 25)}`;
  const count = context.index.eventsByThread.get(thread.id)?.length ?? 0;
  const detail = `${name} · ${count} events in recording · Context at event ${context.state.cursor}: ${status}`;
  heading.title = `${active ? "Show all threads" : "Filter by this thread"}\n${detail}`;
  heading.setAttribute("aria-description", detail);
  heading.append(element("strong", name), icon("filter"), element("span", status));
  const events = element("div"); events.className = "lane-events";
  for (const event of context.events) if (event.threadId === thread.id) events.append(laneEvent(context, event));
  row.append(heading, events);
  return row;
}

function axis(start: number, end: number, cursor: number): HTMLElement {
  const row = element("div"); row.className = "lane-axis-row";
  const grid = element("div"); grid.className = "lane-index-axis";
  for (let position = start; position <= end; position++) {
    const tick = element("span", String(position));
    if (position === cursor) tick.setAttribute("aria-current", "step");
    grid.append(tick);
  }
  row.append(element("strong", "Event index"), grid);
  return row;
}

export function laneThreads<T extends { id: string }>(threads: readonly T[], visible: readonly Pick<TraceEvent, "threadId">[], selectedThreadId: string | null): T[] {
  // Keep selected and visible-window threads when the display reaches its limit
  const preferred = new Set<string>();
  if (selectedThreadId) preferred.add(selectedThreadId);
  for (const event of visible) preferred.add(event.threadId);
  for (const thread of threads) preferred.add(thread.id);
  const included = new Set([...preferred].slice(0, MAX_VISIBLE_THREADS));
  return threads.filter((thread) => included.has(thread.id));
}

function currentWindow(container: HTMLElement, state: ReplayState, follow: boolean) {
  const prior = windows.get(container);
  const total = state.trace.orderedEvents.length;
  let range = eventWindow(total, state.cursor, prior?.trace === state.trace ? prior.start : undefined);
  if (shouldFollowCursor(prior, state.cursor, range, follow)) range = eventWindow(total, state.cursor);
  windows.set(container, { trace: state.trace, start: range.start, cursor: state.cursor, follow });
  return range;
}

function shouldFollowCursor(prior: WindowState | undefined, cursor: number, range: ReturnType<typeof eventWindow>, follow: boolean): boolean {
  return follow && (!prior?.follow || prior.cursor !== cursor) && (cursor < range.start || cursor > range.end);
}

function windowToolbar(input: LaneInput, range: ReturnType<typeof eventWindow>, shown: number, filtered: number): HTMLElement {
  const toolbar = element("div"); toolbar.className = "lane-window";
  const changeWindow = (start: number) => {
    windows.set(input.container, { trace: input.state.trace, start, cursor: input.state.cursor, follow: input.follow });
    renderLanes(input);
  };
  const previous = action("Earlier window", () => changeWindow(previousWindowStart(range.start)));
  const next = action("Later window", () => changeWindow(range.start + EVENT_WINDOW_SIZE));
  previous.title = "Show an earlier event window without moving the replay cursor";
  next.title = "Show a later event window without moving the replay cursor";
  previous.dataset["window"] = "previous"; next.dataset["window"] = "next";
  previous.disabled = !range.before; next.disabled = !range.after;
  const nearest = shown ? null : nearestMatchingWindowStart(input.visible, traceIndex(input.state.trace).eventPositions, range);
  const nearestButton = action("Show nearest match", () => { if (nearest !== null) changeWindow(nearest); });
  nearestButton.dataset["window"] = "nearest";
  const target = windowJumpTarget(input.state.trace.orderedEvents, input.matching, traceIndex(input.state.trace).eventPositions, range, input.state.cursor);
  const title = element("h2", "Recorded threads");
  title.prepend(icon("lanes"));
  const fit = action("Fit lanes", () => {
    const scroller = input.container.querySelector<HTMLElement>(".lane-axis-scroll")!;
    input.fitTimeline(toolbar.offsetHeight + scroller.scrollHeight + scroller.offsetHeight - scroller.clientHeight + 2);
  });
  fit.prepend(icon("fit"));
  fit.dataset["window"] = "fit";
  const counts = [`${range.start}–${range.end} of ${input.state.trace.orderedEvents.length}`, `${shown} shown`];
  if (filtered) counts.push(`${filtered} filtered`);
  if (range.future) counts.push(`${range.future} after cursor`);
  if (target && !target.matching) counts.push("No future matches in window");
  const summary = element("span", counts.join(" · "));
  summary.title = `${summary.textContent} · ${range.before} earlier, ${range.after} later outside window`;
  toolbar.append(title, fit);
  if (input.thread) {
    const clear = action(`${threadToken(input.state.trace, input.thread).label} only ×`, () => input.threadChanged(""));
    clear.dataset["window"] = "clear";
    clear.setAttribute("aria-label", "Show all threads");
    clear.title = "Show all threads";
    toolbar.append(clear);
  }
  toolbar.append(previous, next);
  if (nearest !== null) toolbar.append(nearestButton);
  if (target) {
    const jump = action(target.matching ? "Jump to first matching event" : "Jump to first event in window (filtered)", () => {
      const hadFocus = document.activeElement === jump;
      input.select(target.event);
      if (hadFocus) {
        const selected = input.container.querySelector<HTMLButtonElement>('.lane-event[aria-pressed="true"]');
        (selected ?? input.container.querySelector<HTMLElement>(".lane-axis-scroll"))?.focus({ preventScroll: true });
      }
    });
    jump.dataset["window"] = "jump";
    toolbar.append(jump);
  }
  toolbar.append(summary);
  return toolbar;
}

function laneGrid(input: LaneInput, index: TraceIndex, shown: TraceEvent[], range: ReturnType<typeof eventWindow>): HTMLElement {
  const grid = element("div"); grid.className = "lane-grid";
  // The index and every row must use identical columns, even for long event names
  grid.style.setProperty("--lane-count", String(range.end - range.start + 1));
  const context = { ...input, index, events: shown, start: range.start, end: range.end };
  const selectedThread = input.selectedId ? index.eventsById.get(input.selectedId)?.threadId ?? null : null;
  const threads = laneThreads(input.state.threads, shown, selectedThread);
  grid.append(axis(range.start, range.end, input.state.cursor), ...threads.map((thread) => createLane(context, thread)));
  if (input.state.cursor >= range.start && input.state.cursor <= range.end) {
    // One overlay keeps the cursor aligned across every row, including empty lanes
    const track = element("div"); track.className = "lane-cursor-track";
    const cursor = element("span"); cursor.className = "lane-cursor"; cursor.setAttribute("aria-hidden", "true");
    cursor.style.left = `${(input.state.cursor - range.start + .5) / (range.end - range.start + 1) * 100}%`;
    track.append(cursor); grid.append(track);
  }
  if (input.state.threads.length > threads.length) grid.append(element("p", `${input.state.threads.length - threads.length} additional thread lanes outside this view`));
  if (!input.state.threads.length) grid.append(element("p", "No thread events through the cursor. Step forward to reveal recorded activity."));
  return grid;
}

export function renderLanes(input: LaneInput): void {
  const { container, state, visible, selectedId, follow } = input;
  const active = document.activeElement;
  const focused = active instanceof HTMLButtonElement && container.contains(active) ? active : null;
  const focusKey = focused && (["window", "eventId", "thread"] as const).find((key) => focused.dataset[key] !== undefined);
  const index = traceIndex(state.trace);
  const range = currentWindow(container, state, follow);
  if (!range.start) {
    container.replaceChildren(element("p", "No recorded events."));
    if (focused) { container.tabIndex = -1; container.focus({ preventScroll: true }); }
    return;
  }
  // Filtering changes presentation without changing the reconstructed prefix
  const first = matchingPrefixLength(visible, index.eventPositions, range.start - 1);
  const end = matchingPrefixLength(visible, index.eventPositions, range.end);
  const shown = visible.slice(first, end);
  // Future positions have no events in the prefix and are counted separately
  const recorded = range.end - range.start + 1 - range.future;
  let scroll = container.querySelector<HTMLElement>(".lane-axis-scroll");
  if (!scroll) {
    scroll = element("div"); scroll.className = "lane-axis-scroll"; scroll.tabIndex = 0;
    container.replaceChildren(scroll);
  }
  const toolbar = windowToolbar(input, range, shown.length, recorded - shown.length);
  const oldToolbar = container.querySelector(".lane-window");
  if (oldToolbar) oldToolbar.replaceWith(toolbar); else container.prepend(toolbar);
  // Rewind has no selected chip to bring the first column back into view
  const { scrollLeft, scrollTop } = scroll;
  scroll.replaceChildren(laneGrid(input, index, shown, range));
  scroll.scrollLeft = follow && state.cursor === 0 ? 0 : scrollLeft;
  scroll.scrollTop = scrollTop;
  // A moving window can hide a focused event or disable its paging control
  if (focused) {
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    const target = buttons.find((item) => !item.disabled && focusKey && item.dataset[focusKey] === focused.dataset[focusKey])
      ?? (focusKey === "window" ? buttons.find((item) => !item.disabled && item.dataset["window"]) : null) ?? scroll;
    target.focus({ preventScroll: true });
  }
  revealTimelineSelection(scroll, state.trace, selectedId, state.cursor, follow);
}
