// Renders empty states for the recorded event list
// Distinguishes an empty trace from filtered results
// Uses the current visible and matching counts

import { element } from "../../display";

// Keep the empty message outside the listbox, which contains event options only
export function renderEventEmpty(list: HTMLElement, total: number, matches: number, shown: number): void {
  const previous = list.previousElementSibling;
  let status: HTMLElement;
  if (previous instanceof HTMLElement && previous.classList.contains("recorded-empty")) status = previous;
  else {
    status = element("p");
    status.className = "recorded-empty";
    list.before(status);
  }
  status.hidden = shown > 0;
  if (!total) status.textContent = "This recording contains no events.";
  else if (!matches) status.textContent = "No events match the current filters. Clear filters to see the recording.";
  else status.textContent = "No matching events at this replay position. Use Next matching to continue.";
}
