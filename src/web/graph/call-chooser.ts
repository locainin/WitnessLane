// Lists recorded invocations represented by one graph connection
// Keeps large recordings usable by showing one page at a time

import type { GraphSelection, ObservedCall } from "../../core/graph";
import { traceIndex } from "../../core/trace/indexing";
import type { ValidatedTrace } from "../../core/trace";
import { element } from "../display";
import { threadToken } from "../visual-encoding";

const PAGE_SIZE = 30;

export class GraphCallChooser {
  readonly host = element("section");
  private readonly list = element("div");
  private readonly summary = element("p");
  private readonly previous = element("button", "Previous entries");
  private readonly next = element("button", "Next entries");
  private trace: ValidatedTrace | null = null;
  private calls: readonly ObservedCall[] = [];
  private trigger: SVGElement | null = null;
  private page = 0;
  private dismissController: AbortController | null = null;

  constructor(private readonly select: (selection: GraphSelection) => void) {
    this.host.className = "graph-call-chooser"; this.host.hidden = true;
    this.host.setAttribute("role", "dialog"); this.host.setAttribute("aria-label", "Recorded scope entries");
    const head = element("div"); head.className = "graph-call-chooser-head";
    const close = element("button", "Close"); close.type = "button"; close.addEventListener("click", () => this.close());
    head.append(element("strong", "Recorded scope entries"), close);
    this.list.className = "graph-call-chooser-list";
    this.previous.type = this.next.type = "button";
    this.previous.addEventListener("click", () => { this.page--; this.render(); this.focusFirst(); });
    this.next.addEventListener("click", () => { this.page++; this.render(); this.focusFirst(); });
    const paging = element("div"); paging.className = "graph-call-chooser-pages"; paging.append(this.previous, this.next);
    this.host.append(head, this.summary, this.list, paging);
    this.host.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.preventDefault(); this.close(); } });
  }

  setTrace(trace: ValidatedTrace): void { this.trace = trace; }

  open(calls: readonly ObservedCall[], trigger: SVGElement): void {
    if (!this.trace) return;
    this.dismissController?.abort();
    const controller = new AbortController();
    this.dismissController = controller;
    this.calls = calls; this.trigger = trigger; this.page = 0; this.host.hidden = false;
    document.addEventListener("pointerdown", (event) => {
      if (!this.host.isConnected) { this.close(); return; }
      if (!(event.target instanceof Node) || this.host.contains(event.target) || this.trigger?.contains(event.target)) return;
      this.close();
    }, { signal: controller.signal });
    document.addEventListener("keydown", (event) => {
      if (!this.host.isConnected) { this.close(); return; }
      if (event.key === "Escape") { event.preventDefault(); this.close(); }
    }, { signal: controller.signal });
    this.render(); this.focusFirst();
  }

  close(): void {
    this.dismissController?.abort();
    this.dismissController = null;
    if (this.host.hidden) return;
    const returnFocus = this.host.contains(document.activeElement);
    this.host.hidden = true; this.list.replaceChildren(); this.calls = [];
    if (returnFocus && this.trigger?.isConnected) this.trigger.focus({ preventScroll: true });
    this.trigger = null;
  }

  private focusFirst(): void { this.list.querySelector<HTMLButtonElement>("button")?.focus(); }

  private render(): void {
    if (!this.trace) return;
    const trace = this.trace, index = traceIndex(trace), start = this.page * PAGE_SIZE;
    const shown = this.calls.slice(start, start + PAGE_SIZE);
    this.summary.textContent = `${start + 1}–${start + shown.length} of ${this.calls.length} entries`;
    this.previous.disabled = this.page === 0;
    this.next.disabled = start + shown.length >= this.calls.length;
    this.list.replaceChildren();
    for (const call of shown) {
      const event = index.eventsById.get(call.eventId), position = index.eventPositions.get(call.eventId);
      if (!event || position === undefined) continue;
      const choice = element("button", `Event ${position} · ${threadToken(trace, event.threadId).label}`);
      choice.type = "button";
      choice.addEventListener("click", () => { this.close(); this.select({ kind: "event", id: call.eventId }); });
      this.list.append(choice);
    }
  }
}
