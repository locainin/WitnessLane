// Reveals a selected row in the recorded event list
// Respects the follow-cursor setting during navigation
// Keeps manual scrolling stable when follow is disabled

type Selection = { trace: object; eventId: string | null; follow: boolean; row: HTMLElement | null };
const selections = new WeakMap<HTMLElement, Selection>();

export function resetEventReveal(list: HTMLElement): void { selections.delete(list); }

export function revealSelectedEvent(list: HTMLElement, trace: object, eventId: string | null, follow: boolean): void {
  const previous = selections.get(list);
  const row = eventId && list.clientHeight
    ? list.querySelector<HTMLElement>('.recorded-row[aria-selected="true"]') : null;
  selections.set(list, { trace, eventId, follow, row });
  // A hidden pane or filtered row still needs its first reveal after it returns
  if (!follow || !row || (previous?.trace === trace && previous.eventId === eventId && previous.follow && previous.row === row)) return;
  revealRow(list, row);
}

// Scroll only the pane that owns the row so the rest of the workspace stays put
export function revealRow(list: HTMLElement, row: HTMLElement): void {
  if (!list.clientHeight) return;
  const bounds = row.getBoundingClientRect();
  const header = list.querySelector<HTMLElement>(".recorded-columns");
  const viewport = list.getBoundingClientRect().top + list.clientTop;
  const top = viewport + (header?.offsetHeight ?? 0);
  const bottom = viewport + list.clientHeight;
  // An oversized row cannot fit, so keep its label and position visible
  if (bounds.height > bottom - top) { list.scrollTop += bounds.top - top; return; }
  // Round outward so fractional row heights stay inside the scrollable area
  if (bounds.top < top) list.scrollTop -= Math.ceil(top - bounds.top);
  else if (bounds.bottom > bottom) list.scrollTop += Math.ceil(bounds.bottom - bottom);
}
