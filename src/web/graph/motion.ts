// Updates graph highlights and playback movement cues
// Selects evidence related to the current event or focus
// Keeps animation timing tied to the replay cadence

import type { Focus } from "../../core/replay/focus";
import type { GraphProjection } from "../../core/graph";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import { replayEvidenceQualified } from "../../core/replay";
import { traceIndex, type TraceIndex } from "../../core/trace/indexing";
import { svgElement } from "../display";
import { eventName } from "../event-display";
import type { GraphDrawing } from "./drawing";
import type { GraphLayout } from "./layout";
import { eventMark, knownCallEdge, threadToken, transferForEvent } from "../visual-encoding";
import { cueDuration } from "../replay/cue-duration";

export type GraphReplayState = {
  trace: ValidatedTrace; focus: Focus | null; event: TraceEvent | undefined; motionKey: number;
  cadence: number | null; seeking: boolean;
};
type Transfer = NonNullable<ReturnType<typeof transferForEvent>>;

export function focusEvidence(index: TraceIndex, focus: Focus | null): string | null {
  if (!focus) return null;
  if (focus.kind === "resource") return focus.resourceId;
  if (focus.kind === "instance") return index.instancesById.get(focus.instanceId)?.resourceId ?? null;
  if (focus.kind === "pointer") return focus.siteId;
  if (focus.kind === "callable") return focus.callableId;
  return index.callsById.get(focus.callId)?.callableId ?? null;
}

function setCallLabels(overlay: SVGGElement, trace: ValidatedTrace, index: TraceIndex): void {
  for (const group of overlay.querySelectorAll<SVGGElement>(".edge-recorded-call")) {
    const count = Number(group.dataset["count"] ?? "1");
    const entry = index.eventsById.get(group.dataset["eventId"] ?? "");
    const label = group.querySelector(".recorded-thread-label");
    if (label && count > 1) { label.textContent = `×${count}`; continue; }
    if (entry && label) {
      const token = threadToken(trace, entry.threadId);
      label.textContent = token.label;
      label.setAttribute("class", `recorded-thread-label ${token.className}`);
      group.classList.add(token.className);
    }
  }
}

function pointVisible(drawing: SVGSVGElement, viewport: HTMLElement, point: Transfer["from"]): boolean {
  const matrix = drawing.getScreenCTM();
  if (!matrix) return false;
  const transformed = new DOMPoint(point.x, point.y).matrixTransform(matrix);
  const bounds = viewport.getBoundingClientRect();
  return transformed.x >= Math.max(0, bounds.left) && transformed.x <= Math.min(window.innerWidth, bounds.right) &&
    transformed.y >= Math.max(0, bounds.top) && transformed.y <= Math.min(window.innerHeight, bounds.bottom);
}

function transferToken(layer: SVGGElement, event: TraceEvent, transfer: Transfer, threadClass: string): SVGGElement {
  const group = svgElement("g", { class: `transfer-token ${threadClass}` });
  const value = `${event.kind === "valueread" ? "R" : "W"} ${event.value ?? "?"}`;
  const width = 18 + value.length * 8;
  const box = svgElement("rect", { x: transfer.from.x - width / 2, y: transfer.from.y - 11, width, height: 22, rx: 11 });
  const text = svgElement("text", { x: transfer.from.x, y: transfer.from.y + 4 });
  text.textContent = value;
  group.append(box, text); layer.append(group);
  return group;
}

function activityText(trace: ValidatedTrace, event: TraceEvent | undefined): string {
  if (!event) return "No event selected";
  const mark = eventMark(event, replayEvidenceQualified(trace));
  const access = event.kind === "valueread" || event.kind === "valuewrite";
  const value = access ? ` · ${eventName(event)} · value ${event.value ?? "not recorded"}` : "";
  const symbol = mark.symbol === "·" ? "" : `${mark.symbol} `;
  return `${threadToken(trace, event.threadId).label} · ${symbol}${mark.label || eventName(event)}${value}`;
}

export class GraphMotion {
  private running: Animation | null = null;
  private key: number | null = null;
  private labeledRevision = -1;
  private labeledTrace: ValidatedTrace | null = null;
  private readonly media = window.matchMedia("(prefers-reduced-motion: reduce)");

  constructor(private readonly projection: GraphProjection, private readonly layout: GraphLayout,
    private readonly graph: GraphDrawing, private readonly viewport: HTMLElement, private readonly activity: HTMLElement) {
    // A moving viewport cannot keep both transfer endpoints in view
    viewport.addEventListener("scroll", this.stop);
    viewport.addEventListener("pointerdown", this.stop);
  }

  readonly stop = (): void => {
    this.running?.cancel(); this.running = null; this.graph.motion.replaceChildren();
    this.media.removeEventListener("change", this.stop);
  };

  private animate(target: Element, frames: Keyframe[], duration: number): void {
    this.running = target.animate(frames, { duration, iterations: 1, easing: "ease-in-out" });
    this.media.addEventListener("change", this.stop, { once: true });
    this.running.onfinish = this.stop;
  }

  private pulseCall(event: TraceEvent, index: TraceIndex, duration: number): void {
    if (!knownCallEdge(index, event) || !event.callId) return;
    const edge = this.graph.observedEdge(event.callId);
    const line = edge?.querySelector(".edge-line");
    if (line) this.animate(line, [{ opacity: 1, strokeWidth: "2px" }, { opacity: .65, strokeWidth: "5px", offset: .5 }, { opacity: 1, strokeWidth: "2px" }], duration);
  }

  private cue(state: GraphReplayState, index: TraceIndex): void {
    const duration = cueDuration(state.cadence, state.seeking);
    if (this.media.matches || !state.event || !replayEvidenceQualified(state.trace) || duration <= 0) return;
    const event = state.event;
    // Show movement only when both recorded endpoints are currently visible
    const transfer = transferForEvent(index, state.focus, event, this.projection, this.layout);
    if (transfer && pointVisible(this.graph.drawing, this.viewport, transfer.from) && pointVisible(this.graph.drawing, this.viewport, transfer.to)) {
      const token = transferToken(this.graph.motion, event, transfer, threadToken(state.trace, event.threadId).className);
      this.animate(token, [{ transform: "translate(0px, 0px)" }, { transform: `translate(${transfer.to.x - transfer.from.x}px, ${transfer.to.y - transfer.from.y}px)` }], duration);
      return;
    }
    this.pulseCall(event, index, duration);
  }

  private setRoles(index: TraceIndex, event: TraceEvent | undefined): void {
    const site = event?.siteId ? index.sitesById.get(event.siteId) : undefined;
    const object = event?.resourceInstanceId ? index.instancesById.get(event.resourceInstanceId) : undefined;
    this.graph.setRoles(site?.resourceId ?? null, object?.resourceId ?? null);
  }

  private describe(state: GraphReplayState, index: TraceIndex): void {
    if (replayEvidenceQualified(state.trace)) this.setRoles(index, state.event);
    else this.graph.setRoles(null, null);
    this.activity.textContent = activityText(state.trace, state.event);
    this.activity.className = state.event ? `graph-activity ${threadToken(state.trace, state.event.threadId).className} ${eventMark(state.event, replayEvidenceQualified(state.trace)).className}` : "graph-activity";
    const revision = this.graph.overlayRevision?.();
    if (revision === undefined || revision !== this.labeledRevision || state.trace !== this.labeledTrace) {
      this.labeledRevision = revision ?? -1;
      this.labeledTrace = state.trace;
      setCallLabels(this.graph.overlay, state.trace, index);
    }
  }

  update(state: GraphReplayState): void {
    this.stop();
    const index = traceIndex(state.trace);
    this.graph.setPinned(focusEvidence(index, state.focus));
    this.describe(state, index);
    // Pin and filter redraws retain the key and do not replay an old cue
    const changed = this.key !== null && state.motionKey !== this.key;
    this.key = state.motionKey;
    if (changed) this.cue(state, index);
  }

  dispose(): void {
    this.stop(); this.viewport.removeEventListener("scroll", this.stop);
    this.viewport.removeEventListener("pointerdown", this.stop);
  }
}
