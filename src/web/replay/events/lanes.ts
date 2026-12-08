// Renders recorded threads on a shared event index
// Positions visible events in their current timeline window
// Keeps lane selection linked to the replay cursor

import { matchesFocus, type Focus } from "../../../core/replay/focus";
import type { ReplayState, ReplayThread } from "../../../core/replay";
import { traceIndex, type TraceIndex } from "../../../core/trace/indexing";
import type { TraceEvent, ValidatedTrace } from "../../../core/trace";
import { boundedText, element } from "../../display";
import { action, eventName } from "../../event-display";
import { nearestMatchingWindowStart, previousWindowStart, windowJumpTarget } from "./window";
import { revealTimelineSelection } from "./timeline-scroll";
import { EVENT_WINDOW_SIZE, eventMark, eventWindow, laneColumn, threadToken } from "../../visual-encoding";

type WindowState = { trace: ValidatedTrace; start: number; cursor: number; follow: boolean };
const windows = new WeakMap<HTMLElement, WindowState>();

export function resetLaneWindow(container: HTMLElement): void { windows.delete(container); }

export function snapshotLaneWindow(container: HTMLElement): WindowState | undefined { return windows.get(container); }

export function restoreLaneWindow(container: HTMLElement, state: WindowState | undefined): void {
  if (state) windows.set(container, state);
  else resetLaneWindow(container);
}

type LaneContext = { state: ReplayState; index: TraceIndex; events: TraceEvent[]; start: number; end: number;
  selectedId: string | null; focus: Focus | null; select: (event: TraceEvent) => void };

function laneContext(index: TraceIndex, thread: ReplayThread, cursor: number): string {
  // Bound the displayed stack so a deep recording stays responsive during playback
  const omitted = Math.max(0, thread.context.length - 3);
  const names = thread.context.slice(-3).map((id) => {
    const call = index.callsById.get(id);
    return boundedText(call ? index.callablesById.get(call.callableId)?.name ?? "Unknown" : "Unknown", 35);
  });
  if (!names.length) return thread.contextUncertain ? `Context at event ${cursor}: unknown after missing evidence`
    : `Context at event ${cursor}: no active recorded scope`;
  return `Context at event ${cursor}${thread.contextUncertain ? " (partial)" : ""}: ${omitted ? `${omitted} earlier → ` : ""}${names.join(" → ")}`;
}

function laneEvent(context: LaneContext, event: TraceEvent): HTMLButtonElement {
  const position = context.index.eventPositions.get(event.id)!;
  const mark = eventMark(event, context.state.evidenceQualified);
  const name = eventName(event);
  const label = mark.label || name;
  const item = action(`${mark.symbol} ${label}`, () => context.select(event));
  item.className = `lane-event ${mark.className} ${threadToken(context.state.trace, event.threadId).className}`;
  item.dataset["eventId"] = event.id;
  item.dataset["eventIndex"] = String(position);
  item.style.gridColumn = String(laneColumn(position, context.start, context.end));
  item.setAttribute("aria-pressed", String(event.id === context.selectedId));
  item.setAttribute("aria-label", `Event ${position}, ${threadToken(context.state.trace, event.threadId).label}, ${mark.label || name}${event.value === null ? "" : `, value ${event.value}`}`);
  item.title = `${position} · ${name}${event.value === null ? "" : ` · ${event.value}`}`;
  if (context.focus && matchesFocus(context.index, context.focus, event)) item.classList.add("pinned");
  return item;
}

function createLane(context: LaneContext, thread: ReplayThread): HTMLElement {
  const native = context.state.trace.bundle.threads.find((item) => item.id === thread.id)!;
  const token = threadToken(context.state.trace, thread.id);
  const row = element("div"); row.className = "thread-lane";
  const heading = element("div"); heading.className = `lane-thread ${token.className}`;
  const status = context.state.evidenceQualified ? laneContext(context.index, thread, context.state.cursor)
    : `Call context unverified at event ${context.state.cursor}`;
  heading.append(element("strong", `${token.label} · Thread ${boundedText(native.nativeId, 25)}`), element("span", status));
  const events = element("div"); events.className = "lane-events";
  events.style.gridTemplateColumns = `repeat(${context.end - context.start + 1}, minmax(3.5rem, 1fr))`;
  for (const event of context.events) if (event.threadId === thread.id) events.append(laneEvent(context, event));
  row.append(heading, events);
  return row;
}

function axis(start: number, end: number): HTMLElement {
  const row = element("div"); row.className = "lane-axis-row";
  const grid = element("div"); grid.className = "lane-index-axis";
  grid.style.gridTemplateColumns = `repeat(${end - start + 1}, minmax(3.5rem, 1fr))`;
  for (let position = start; position <= end; position++) grid.append(element("span", String(position)));
  row.append(element("strong", "Event index"), grid);
  return row;
}

export function laneThreads<T extends { id: string }>(threads: readonly T[], visible: readonly Pick<TraceEvent, "threadId">[], selectedThreadId: string | null): T[] {
  // Keep selected and visible-window threads when the display reaches its limit
  const preferred = new Set<string>();
  if (selectedThreadId) preferred.add(selectedThreadId);
  for (const event of visible) preferred.add(event.threadId);
  for (const thread of threads) preferred.add(thread.id);
  const included = new Set([...preferred].slice(0, 40));
  return threads.filter((thread) => included.has(thread.id));
}

function currentWindow(container: HTMLElement, state: ReplayState, follow: boolean) {
  const prior = windows.get(container);
  let start = prior?.trace === state.trace ? prior.start : undefined;
  const old = eventWindow(state.trace.orderedEvents.length, state.cursor, start);
  if (shouldFollowCursor(prior, state.cursor, old, follow)) start = undefined;
  const range = eventWindow(state.trace.orderedEvents.length, state.cursor, start);
  windows.set(container, { trace: state.trace, start: range.start, cursor: state.cursor, follow });
  return range;
}

function shouldFollowCursor(prior: WindowState | undefined, cursor: number, range: ReturnType<typeof eventWindow>, follow: boolean): boolean {
  return follow && (!prior?.follow || prior.cursor !== cursor) && cursor > 0 && (cursor < range.start || cursor > range.end);
}

type LaneInput = { container: HTMLElement; state: ReplayState; visible: readonly TraceEvent[]; selectedId: string | null;
  select: (event: TraceEvent) => void; focus: Focus | null; follow: boolean; matching: readonly TraceEvent[] };

function windowToolbar(input: LaneInput, range: ReturnType<typeof eventWindow>, shown: number, filtered: number): HTMLElement {
  const toolbar = element("div"); toolbar.className = "lane-window";
  const changeWindow = (start: number) => {
    windows.set(input.container, { trace: input.state.trace, start, cursor: input.state.cursor, follow: input.follow });
    renderLanes(input.container, input.state, input.visible, input.selectedId, input.select, input.focus, input.follow, input.matching);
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
  const status = shown ? `${shown} matching through cursor in window` : range.future ? "No matching events through cursor in this window" : "No matching events in this window";
  const future = range.future ? ` · Events after the cursor are hidden${target && !target.matching ? " · No future events match the current filters" : ""}` : "";
  const summary = element("span", `${range.start}–${range.end} of ${input.state.trace.orderedEvents.length} · ${status}${future} · ${range.before} earlier, ${range.after} later outside window · ${filtered} filtered · ${range.future} after cursor`);
  summary.title = summary.textContent ?? "";
  toolbar.append(previous, next);
  if (nearest !== null) toolbar.append(nearestButton);
  if (target) {
    const jump = action(target.matching ? "Jump to first matching event" : "Jump to first event in window (filtered)", () => {
      const hadFocus = document.activeElement === jump;
      input.select(target.event);
      if (hadFocus) {
        const selected = [...input.container.querySelectorAll<HTMLButtonElement>(".lane-event")].find((item) => item.dataset["eventId"] === target.event.id);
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
  const context = { state: input.state, index, events: shown, start: range.start, end: range.end,
    selectedId: input.selectedId, select: input.select, focus: input.focus };
  const selectedThread = input.selectedId ? index.eventsById.get(input.selectedId)?.threadId ?? null : null;
  const threads = laneThreads(input.state.threads, shown, selectedThread);
  grid.append(axis(range.start, range.end), ...threads.map((thread) => createLane(context, thread)));
  if (input.state.threads.length > threads.length) grid.append(element("p", `${input.state.threads.length - threads.length} additional thread lanes outside this view`));
  if (!input.state.threads.length) grid.append(element("p", "No thread events in this prefix."));
  return grid;
}

export function renderLanes(container: HTMLElement, state: ReplayState, visible: readonly TraceEvent[], selectedId: string | null,
  select: (event: TraceEvent) => void, focus: Focus | null = null, follow = true, matching: readonly TraceEvent[] = visible): void {
  const active = document.activeElement;
  const focused = active instanceof HTMLButtonElement && container.contains(active) ? active : null;
  const focusedWindow = focused?.dataset["window"], focusedEvent = focused?.dataset["eventId"];
  const index = traceIndex(state.trace);
  const range = currentWindow(container, state, follow);
  if (!range.start) {
    container.replaceChildren(element("p", "No recorded events."));
    if (focused) { container.tabIndex = -1; container.focus({ preventScroll: true }); }
    return;
  }
  // Filtering changes presentation without changing the reconstructed prefix
  const recorded = state.events.slice(range.start - 1, range.end);
  const shown: TraceEvent[] = [];
  let low = 0;
  let high = visible.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const pos = index.eventPositions.get(visible[mid]!.id) ?? 0;
    if (pos < range.start) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < visible.length; i++) {
    const event = visible[i]!;
    const pos = index.eventPositions.get(event.id) ?? 0;
    if (pos > range.end) break;
    if (pos >= range.start) shown.push(event);
  }
  const input = { container, state, visible, selectedId, select, focus, follow, matching };
  let scroll = container.querySelector<HTMLElement>(".lane-axis-scroll");
  if (!scroll) {
    scroll = element("div"); scroll.className = "lane-axis-scroll"; scroll.tabIndex = 0;
    container.replaceChildren(scroll);
  }
  const toolbar = windowToolbar(input, range, shown.length, recorded.length - shown.length);
  const oldToolbar = container.querySelector(".lane-window");
  if (oldToolbar) oldToolbar.replaceWith(toolbar); else container.prepend(toolbar);
  // Keeping the scroll node preserves the user's horizontal viewport across renders
  const scrollLeft = scroll.scrollLeft;
  scroll.replaceChildren(laneGrid(input, index, shown, range));
  scroll.scrollLeft = scrollLeft;
  // A moving window can hide a focused event or disable its paging control
  if (focused) {
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    const target = buttons.find((item) => !item.disabled && (focusedWindow ? item.dataset["window"] === focusedWindow : focusedEvent && item.dataset["eventId"] === focusedEvent))
      ?? (focusedWindow ? buttons.find((item) => !item.disabled && item.dataset["window"]) : null) ?? scroll;
    target.focus({ preventScroll: true });
  }
  revealTimelineSelection(scroll, state.trace, selectedId, state.cursor, follow);
}
