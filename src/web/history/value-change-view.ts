// Offers neutral investigation of changing read values
// Shows values only within the current replay prefix
// Navigation uses the existing event cursor and byte-range history

import { nextObservedValueChange, observedValueChanges, type ObservedValueChange } from "../../core/replay/value-changes";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import { element, formatHexAddress } from "../display";
import { action } from "../event-display";
import { changeIdentity } from "./value-change-picture";
import { threadToken } from "../visual-encoding";

interface ChangeActions {
  compare: (trace: ValidatedTrace, change: ObservedValueChange) => void;
  select: (event: TraceEvent) => void;
  follow: (trace: ValidatedTrace, change: ObservedValueChange) => void;
}

export class ValueChangeView {
  readonly host = element("details");
  private readonly summary = element("summary");
  private readonly body = element("div");
  private trace: ValidatedTrace | null = null;
  private cursor = -1;
  private renderedCursor = -1;
  private renderedTrace: ValidatedTrace | null = null;

  constructor(private readonly actions: ChangeActions) {
    this.host.className = "value-changes";
    this.host.append(this.summary, this.body);
    this.host.hidden = true;
    this.host.addEventListener("toggle", () => {
      if (this.host.open && this.trace && (this.renderedTrace !== this.trace || this.renderedCursor !== this.cursor)) {
        this.renderBody(this.trace, this.cursor);
      }
    });
  }

  render(trace: ValidatedTrace, cursor: number): void {
    if (trace === this.trace && cursor === this.cursor) return;
    if (trace !== this.trace) this.host.open = false;
    this.trace = trace;
    this.cursor = cursor;
    this.host.hidden = false;
    const result = observedValueChanges(trace, cursor, 8);
    this.summary.textContent = `Observed value changes · ${result.total} to cursor / ${result.totalInRecording} total`;
    if (!this.host.open) return;
    this.renderBody(trace, cursor, result);
  }

  private renderBody(trace: ValidatedTrace, cursor: number,
    result = observedValueChanges(trace, cursor, 8)): void {
    this.renderedTrace = trace;
    this.renderedCursor = cursor;
    const next = nextObservedValueChange(trace, cursor);
    const nextButton = action("Next value change", () => { if (next) this.actions.compare(trace, next); });
    nextButton.disabled = next === null;
    this.body.replaceChildren(nextButton);
    if (!result.changes.length) {
      this.body.append(element("p", result.totalInRecording ? "No changed read is in this cursor prefix." : "No changed read was observed on the same thread and byte range."));
    }
    const index = traceIndex(trace);
    for (const change of result.changes.toReversed()) {
      const before = index.eventsById.get(change.beforeEventId)!;
      const after = index.eventsById.get(change.afterEventId)!;
      const row = element("section"); row.className = "value-change";
      row.append(element("strong", `${threadToken(trace, change.threadId).label} · ${change.beforeValue} → ${change.afterValue}`),
        element("code", `${formatHexAddress(change.address)} · ${change.widthBytes} bytes`));
      const controls = element("div"); controls.className = "value-change-actions";
      controls.append(action("Earlier observation", () => this.actions.select(before)),
        action("Later observation", () => this.actions.select(after)),
        action("Follow byte range", () => this.actions.follow(trace, change)));
      const more = element("details");
      more.append(element("summary", "More actions"), controls);
      const actions = element("div");
      actions.className = "value-change-actions";
      actions.append(action("Compare reads", () => this.actions.compare(trace, change)), more);
      row.append(actions, element("p", [changeIdentity(change),
        change.localSequenceGap ? "Thread sequence gap" : ""].filter(Boolean).join(" · ")));
      this.body.append(row);
    }
    if (result.limited) this.body.append(element("p", "Showing the latest eight changes through the cursor."));
    if (result.captureIncomplete) this.body.append(element("p", "Capture incomplete; other changes may be unobserved."));
  }
}
