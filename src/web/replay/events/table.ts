// Renders the recorded event list and its counts
// Connects row selection and keyboard navigation to replay
// Displays the current filtered event window

import { matchesFocus, type Focus } from "../../../core/replay/focus";
import { traceIndex, type TraceIndex } from "../../../core/trace/indexing";
import type { TraceEvent, ValidatedTrace } from "../../../core/trace";
import { replayEvidenceQualified } from "../../../core/replay";
import { boundedText, element, threadNativeIdMap } from "../../display";
import { action, eventName } from "../../event-display";
import { renderEventEmpty } from "./empty";
import { revealSelectedEvent } from "./scroll";
import { eventMark, threadToken } from "../../visual-encoding";

type TableContext = { list: HTMLElement; trace: ValidatedTrace; index: TraceIndex; threads: ReadonlyMap<string, string>;
  qualified: boolean; selectedId: string | null; select: (event: TraceEvent) => void; focus: Focus | null };
const tableTraces = new WeakMap<HTMLElement, ValidatedTrace>();

function nextRow(key: string, current: number, count: number): number | null {
  if (key === "ArrowDown") return Math.min(count - 1, current + 1);
  if (key === "ArrowUp") return Math.max(0, current - 1);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

function focusEvent(list: HTMLElement, id: string | undefined): void {
  [...list.querySelectorAll<HTMLButtonElement>("button")].find((row) => row.dataset["eventId"] === id)?.focus();
}

export function eventListKey(list: HTMLElement, event: KeyboardEvent): void {
  if (!(event.target instanceof HTMLButtonElement)) return;
  const rows = [...list.querySelectorAll<HTMLButtonElement>(".recorded-row")];
  const current = rows.indexOf(event.target);
  if (current < 0) return;
  const next = nextRow(event.key, current, rows.length);
  if (next === null) return;
  event.preventDefault();
  // Moving focus leaves the replay prefix intact until the row is activated
  event.target.tabIndex = -1;
  rows[next]!.tabIndex = 0;
  rows[next]!.focus();
}

export function updateEventTabStop(list: HTMLElement, selectedId: string | null): void {
  const rows = [...list.querySelectorAll<HTMLButtonElement>(".recorded-row")];
  const focused = rows.find((row) => row === document.activeElement);
  const stop = focused ?? rows.find((row) => row.dataset["eventId"] === selectedId) ?? rows[0];
  for (const row of rows) row.tabIndex = row === stop ? 0 : -1;
}

function eventLabel(event: TraceEvent, qualified: boolean): HTMLElement {
  const mark = eventMark(event, qualified);
  const kind = element("strong", `${mark.symbol} ${mark.label || eventName(event)}`);
  if (mark.label === "R" || mark.label === "W") kind.append(document.createTextNode(` · ${eventName(event)}`));
  return kind;
}

function eventRow(context: TableContext, event: TraceEvent): HTMLButtonElement {
  const site = event.siteId ? context.index.sitesById.get(event.siteId) : undefined;
  const position = context.index.eventPositions.get(event.id)!;
  const nativeId = context.threads.get(event.threadId) ?? event.threadId;
  const token = threadToken(context.trace, event.threadId);
  const qualified = context.qualified;
  const mark = eventMark(event, qualified);
  const row = action("", () => {
    const hadFocus = document.activeElement === row;
    context.select(event);
    if (hadFocus) focusEvent(context.list, event.id);
  });
  row.className = `recorded-row ${token.className} ${mark.className}`; row.dataset["eventId"] = event.id;
  row.dataset["eventIndex"] = String(position);
  row.setAttribute("role", "option"); row.setAttribute("aria-selected", String(event.id === context.selectedId));
  if (context.focus && matchesFocus(context.index, context.focus, event)) row.classList.add("pinned");
  row.append(element("span", `Event ${position} · ${token.label} · Thread ${boundedText(nativeId, 25)}`), eventLabel(event, qualified),
    element("span", boundedText(site?.label ?? "No source site")), element("span", event.value === null ? "—" : event.value));
  return row;
}

export function renderEventTable(list: HTMLElement, count: HTMLElement, trace: ValidatedTrace, visible: readonly TraceEvent[],
  selectedId: string | null, select: (event: TraceEvent) => void, focus: Focus | null = null, recordingMatches = visible.length, follow = true): void {
  const index = traceIndex(trace);
  const threads = threadNativeIdMap(trace);
  const tail = visible.slice(-500);
  renderEventEmpty(list, trace.orderedEvents.length, recordingMatches, tail.length);
  count.textContent = `${visible.length} matched in prefix · ${recordingMatches} in recording · ${tail.length} shown`;
  const context = { list, trace, index, threads, qualified: replayEvidenceQualified(trace), selectedId, select, focus };
  if (tableTraces.get(list) !== trace) { list.replaceChildren(); tableTraces.set(list, trace); }
  const existing = new Map([...list.querySelectorAll<HTMLButtonElement>(".recorded-row")].map((row) => [row.dataset["eventId"], row]));
  const wanted = new Set(tail.map((event) => event.id));
  for (const [id, row] of existing) {
    if (id !== undefined && !wanted.has(id)) {
      row.remove();
      existing.delete(id);
    }
  }
  let next = list.firstElementChild;
  for (const event of tail) {
    const row = existing.get(event.id) ?? eventRow(context, event);
    row.setAttribute("aria-selected", String(event.id === selectedId));
    row.classList.toggle("pinned", !!focus && matchesFocus(index, focus, event));
    if (row === next) next = next.nextElementSibling; else list.insertBefore(row, next);
  }
  while (next) { const following = next.nextElementSibling; next.remove(); next = following; }
  updateEventTabStop(list, selectedId);
  revealSelectedEvent(list, trace, selectedId, follow);
}
