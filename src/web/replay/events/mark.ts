// Shares event labels and marks between the timeline and event list

import type { TraceEvent } from "../../../core/trace";
import { element } from "../../display";
import { eventName } from "../../event-display";
import { eventMark } from "../../visual-encoding";

export function eventPresentation(event: TraceEvent, qualified: boolean) {
  const mark = eventMark(event, qualified);
  const label = mark.label === "R" || mark.label === "W" ? eventName(event) : mark.label || eventName(event);
  return { ...mark, label };
}

export function markIcon(symbol: string): HTMLElement {
  const mark = element("span", symbol);
  mark.className = "event-mark";
  mark.setAttribute("aria-hidden", "true");
  return mark;
}
