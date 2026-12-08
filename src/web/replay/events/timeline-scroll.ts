// Reveals selected events in the timeline viewport
// Uses the follow-cursor setting during replay
// Preserves manual timeline scrolling when follow is off

type Selection = { trace: object; eventId: string | null; cursor: number; follow: boolean; available: boolean };
const selections = new WeakMap<HTMLElement, Selection>();

export function resetTimelineReveal(scroll: HTMLElement): void { selections.delete(scroll); }

export function revealTimelineSelection(scroll: HTMLElement, trace: object, eventId: string | null, cursor: number, follow: boolean): void {
  const previous = selections.get(scroll);
  const selected = [...scroll.querySelectorAll<HTMLElement>(".lane-event")].find((item) => item.dataset["eventId"] === eventId);
  const available = !!selected && scroll.clientWidth > 0 && scroll.clientHeight > 0;
  selections.set(scroll, { trace, eventId, cursor, follow, available });
  // Rows can reappear after a filter changes without the cursor moving
  if (!follow || !selected || !available || (previous?.trace === trace && previous.eventId === eventId &&
    previous.cursor === cursor && previous.follow && previous.available)) return;
  const heading = selected.closest(".thread-lane")?.querySelector<HTMLElement>(".lane-thread");
  const viewport = scroll.getBoundingClientRect();
  const bounds = selected.getBoundingClientRect();
  const visibleLeft = viewport.left + (heading?.getBoundingClientRect().width ?? 0);
  // Scroll only the timeline; sticky headings occupy the left side of its viewport
  if (bounds.left < visibleLeft) scroll.scrollLeft -= Math.ceil(visibleLeft - bounds.left);
  else if (bounds.right > viewport.right) scroll.scrollLeft += Math.ceil(bounds.right - viewport.right);
  const timeline = scroll.closest<HTMLElement>(".timeline");
  if (!timeline) return;
  const frame = timeline.getBoundingClientRect();
  const toolbar = timeline.querySelector<HTMLElement>(".lane-window")?.getBoundingClientRect();
  const visibleTop = Math.max(frame.top, toolbar?.bottom ?? frame.top) + 2;
  const label = heading?.querySelector("strong")?.getBoundingClientRect();
  const top = Math.min(bounds.top, label?.top ?? bounds.top);
  const bottom = Math.max(bounds.bottom, label?.bottom ?? bounds.bottom);
  if (top < visibleTop) timeline.scrollTop -= Math.ceil(visibleTop - top);
  else if (bottom > frame.bottom) timeline.scrollTop += Math.ceil(bottom - frame.bottom);
}
