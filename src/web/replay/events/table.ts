// Renders the recorded event list and its counts
// Connects row selection and keyboard navigation to replay
// Displays the current filtered event window

import { matchesFocus, type Focus } from "../../../core/replay/focus";
import { traceIndex, type TraceIndex } from "../../../core/trace/indexing";
import type { TraceEvent, ValidatedTrace } from "../../../core/trace";
import { replayEvidenceQualified } from "../../../core/replay";
import { boundedText, element, threadNativeIdMap } from "../../display";
import { action } from "../../event-display";
import { eventPresentation, markIcon } from "./mark";
import { revealSelectedEvent } from "./scroll";
import { threadToken } from "../../visual-encoding";

type TableContext = { list: HTMLElement; trace: ValidatedTrace; index: TraceIndex; threads: ReadonlyMap<string, string>;
  qualified: boolean; select: (event: TraceEvent) => void };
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

function eventLabel(mark: ReturnType<typeof eventPresentation>): HTMLElement {
  const kind = element("strong");
  kind.title = mark.label;
  kind.append(markIcon(mark.symbol), document.createTextNode(mark.label));
  return kind;
}

function hiddenText(text: string): HTMLElement {
  const label = element("span", text); label.className = "visually-hidden";
  return label;
}

function eventRow(context: TableContext, event: TraceEvent): HTMLButtonElement {
  const site = event.siteId ? context.index.sitesById.get(event.siteId) : undefined;
  const position = context.index.eventPositions.get(event.id)!;
  const nativeId = context.threads.get(event.threadId) ?? event.threadId;
  const token = threadToken(context.trace, event.threadId);
  const mark = eventPresentation(event, context.qualified);
  const row = action("", () => {
    const hadFocus = document.activeElement === row;
    context.select(event);
    if (hadFocus) focusEvent(context.list, event.id);
  });
  row.className = `recorded-row ${token.className} ${mark.className}`; row.dataset["eventId"] = event.id;
  row.dataset["eventIndex"] = String(position);
  row.setAttribute("role", "option");
  // Keep the full native id available without repeating it in every visible row
  const number = element("span"); number.append(hiddenText("Event "), document.createTextNode(String(position)));
  const thread = element("span", token.label); thread.append(hiddenText(` · Thread ${nativeId}`));
  thread.title = `Thread ${nativeId}`;
  const source = element("span"); source.append(hiddenText("Context "), document.createTextNode(boundedText(site?.label ?? "No source site")));
  const value = element("span"); value.append(hiddenText("Value "), document.createTextNode(event.value === null ? "—" : event.value));
  if (site) source.title = boundedText(site.label, 512);
  if (event.value !== null) value.title = boundedText(event.value, 512);
  row.append(number, thread, eventLabel(mark), source, value);
  return row;
}

function tableHeader(list: HTMLElement): HTMLElement {
  const header = element("div"); header.className = "recorded-columns";
  header.setAttribute("role", "presentation"); header.setAttribute("aria-hidden", "true");
  for (const label of ["Event", "Thread", "Operation", "Context", "Value"]) header.append(element("span", label));
  list.prepend(header);
  return header;
}

export function renderEventTable(list: HTMLElement, count: HTMLElement, trace: ValidatedTrace, visible: readonly TraceEvent[],
  selectedId: string | null, select: (event: TraceEvent) => void, focus: Focus | null, recordingMatches: number, follow: boolean): void {
  const tail = visible.slice(-500);
  count.textContent = `${visible.length} through cursor · ${recordingMatches} total`
    + (tail.length < visible.length ? ` · Latest ${tail.length} shown` : "");
  if (!tail.length) {
    if (list.firstChild) list.replaceChildren();
    return;
  }
  const index = traceIndex(trace);
  const threads = threadNativeIdMap(trace);
  const context = { list, trace, index, threads, qualified: replayEvidenceQualified(trace), select };
  if (tableTraces.get(list) !== trace) { list.replaceChildren(); tableTraces.set(list, trace); }
  const existing = new Map([...list.querySelectorAll<HTMLButtonElement>(".recorded-row")].map((row) => [row.dataset["eventId"], row]));
  const wanted = new Set(tail.map((event) => event.id));
  for (const [id, row] of existing) if (id !== undefined && !wanted.has(id)) row.remove();
  const header = list.querySelector<HTMLElement>(".recorded-columns") ?? tableHeader(list);
  // A user navigating with the keyboard owns the tab stop until focus leaves
  const active = document.activeElement;
  const focused = active instanceof HTMLButtonElement && active.parentElement === list ? active : null;
  const tabStop = focused?.dataset["eventId"] ?? (selectedId && wanted.has(selectedId) ? selectedId : tail[0]?.id);
  let next = header.nextElementSibling;
  for (const event of tail) {
    const row = existing.get(event.id) ?? eventRow(context, event);
    const selected = String(event.id === selectedId);
    if (row.getAttribute("aria-selected") !== selected) row.setAttribute("aria-selected", selected);
    const tabIndex = event.id === tabStop ? "0" : "-1";
    if (row.getAttribute("tabindex") !== tabIndex) row.setAttribute("tabindex", tabIndex);
    row.classList.toggle("pinned", !!focus && matchesFocus(index, focus, event));
    if (row === next) next = next.nextElementSibling; else list.insertBefore(row, next);
  }
  while (next) { const following = next.nextElementSibling; next.remove(); next = following; }
  revealSelectedEvent(list, trace, selectedId, follow);
}
