// Show the recording's distribution before the first event is selected
import type { ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import { boundedText, element, svgElement } from "../display";
import { action } from "../event-display";
import { icon } from "../icons";
import { MAX_VISIBLE_THREADS, threadToken } from "../visual-encoding";

export function threadOverview(trace: ValidatedTrace, seek: (position: number) => void): HTMLElement {
  const index = traceIndex(trace);
  const overview = element("section");
  overview.className = "thread-overview";
  const total = trace.orderedEvents.length;
  if (!total) {
    overview.append(element("p", "This recording contains no events."));
    return overview;
  }

  // Bound the number of marks without treating event order as elapsed time
  const bins = Math.min(48, total);
  const threads = trace.bundle.threads.slice(0, MAX_VISIBLE_THREADS);
  overview.append(element("p", "Select a thread to jump to its first event in recording order."));
  for (const thread of threads) {
    const token = threadToken(trace, thread.id);
    const events = index.eventsByThread.get(thread.id) ?? [];
    const first = events[0] && index.eventPositions.get(events[0].id);
    const row = action("", () => { if (first) seek(first); });
    row.disabled = first === undefined;
    row.className = token.className;
    const label = `${token.label} · Thread ${boundedText(thread.nativeId, 25)}`;
    const count = `${events.length} ${events.length === 1 ? "event" : "events"}`;
    row.setAttribute("aria-label", first ? `First event for ${label}, event ${first}, ${count}` : `${label}, no events`);
    row.title = first ? `Jump to event ${first}` : "No events recorded";
    // A single path paints the occupied bins in recording order
    const marks = svgElement("svg", { class: "thread-marks", viewBox: `0 0 ${bins} 1`, preserveAspectRatio: "none", "aria-hidden": "true" });
    marks.style.maskSize = `${100 / bins}% 100%`;
    let path = "";
    let previous = -1;
    for (const event of events) {
      const offset = index.eventPositions.get(event.id)! - 1;
      const bin = Math.floor(offset * bins / total);
      if (bin !== previous) path += `M${bin} .5h1`;
      previous = bin;
    }
    marks.append(svgElement("path", { d: path }));
    row.append(element("strong", label), element("span", count), icon("jump"), marks);
    overview.append(row);
  }
  const omitted = trace.bundle.threads.length - threads.length;
  if (omitted) overview.append(element("p", `${omitted} additional threads in the recording`));
  return overview;
}
