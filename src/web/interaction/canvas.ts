// Renders the focused interaction scene beside the map
// Connects event, finding and address focus to replay
// Draws links and movement cues from the selected picture

import type { nativeHistory } from "../../core/journal/history";
import type { ReplayState } from "../../core/replay";
import type { Focus } from "../../core/replay/focus";
import { memorySpanMatcher, type AddressSpan } from "../../core/replay/evidence-query";
import { cueDuration } from "../replay/cue-duration";
import type { TraceEvent } from "../../core/trace";
import { isMemoryAccess } from "../../core/trace/memory-access";
import { boundedText, element, svgElement } from "../display";
import { allocationRange } from "./allocation-range";
import { threadOverview } from "./thread-overview";
import { icon } from "../icons";
import { action } from "../event-display";
import { nextMatchingPosition } from "../recorded/filters";
import { traceIndex } from "../../core/trace/indexing";
import { cutoffPictures, eventPicture, racePicture, waitPicture, type Picture, type ReportStep } from "./picture";

// Presentation uses the same report step or replay prefix as the inspector
export type CanvasLayout = "combined" | "flow" | "map";

export class InteractionCanvas {
  readonly host = element("section");
  readonly toolbar = element("div");
  private readonly board = element("div");
  private readonly combinedButton = action("Map + flow", () => this.show("combined"));
  private readonly flowButton = action("Event flow", () => { this.showReport = false; this.show("flow"); });
  private readonly findingButton = action("Finding", () => {
    // A saved picture can outlive the evidence panes that explain it
    this.prepareNavigation();
    if (this.reopenFinding) this.reopenFinding();
    else { this.showReport = true; this.show(this.layout === "map" ? "combined" : this.layout); }
  });
  private showReport = true;
  private cutoff: Picture[] = [];
  private cutoffStep = 0;
  private layout: CanvasLayout = "combined";
  private readonly mapButton = action("Function map", () => this.show("map"));
  private readonly prev = action("Previous dependency", () => this.stepDependency(-1));
  private readonly next = action("Next dependency", () => this.stepDependency(1));
  private accesses: readonly TraceEvent[] = [];
  private rangeAccesses: readonly TraceEvent[] = [];
  private readonly nextAccess = action("Next access", () => {
    this.prepareNavigation();
    if (!this.state) return;
    const next = this.nextAccessPosition();
    if (next !== null) this.seek(next);
  });
  private readonly status = element("span");
  private readonly nav = element("div");
  private readonly heading = element("h2");
  private state: ReplayState | null = null;
  private focus: Focus | null = null;
  private range: AddressSpan | undefined;
  private reportStep: ReportStep | Picture | null = null;
  private reopenFinding: (() => void) | null = null;
  private findingContent: HTMLElement | null = null;
  private findingScene = "race-finding";
  private retainingFinding = false;
  private map: HTMLElement | null = null;

  private frame = 0;
  private animationKey: string | null = null;
  private motionPending = false;
  private duration = 0;
  private lastBoardWidth = -1;
  private lastBoardHeight = -1;
  private readonly resize = new ResizeObserver((entries) => {
    const box = entries[0]?.contentRect;
    if (box && Math.round(box.width) === this.lastBoardWidth && Math.round(box.height) === this.lastBoardHeight) return;
    if (box) { this.lastBoardWidth = Math.round(box.width); this.lastBoardHeight = Math.round(box.height); }
    this.scheduleLinks();
  });

  dispose(): void { this.resize.disconnect(); cancelAnimationFrame(this.frame); }

  cancelMotion(): void {
    this.motionPending = false;
    cancelAnimationFrame(this.frame);
    this.board.querySelector(".flow-wires")?.remove();
    this.scheduleLinks();
  }

  private scheduleLinks(animate = false): void {
    // Native steps have no connecting wires
    cancelAnimationFrame(this.frame);
    if (this.host.dataset["scene"] === "native") return;
    this.motionPending ||= animate;
    this.frame = requestAnimationFrame(() => {
      const playMotion = this.motionPending;
      this.motionPending = false;
      this.board.querySelector("svg.flow-wires")?.remove();
      const object = this.board.querySelector<HTMLElement>(".flow-object");
      if (this.host.hidden || !object) return;
      const origin = this.board.getBoundingClientRect();
      const target = object.getBoundingClientRect();
      this.lastBoardWidth = Math.round(origin.width);
      this.lastBoardHeight = Math.round(origin.height);
      const lanes = [...this.board.querySelectorAll<HTMLElement>(".flow-lane")];
      const actorByThread = new Map<string, HTMLElement>();
      for (const lane of lanes) {
        const thread = lane.dataset["thread"];
        const actor = thread ? lane.querySelector<HTMLElement>(".flow-actor") : null;
        if (thread && actor) actorByThread.set(thread, actor);
      }
      const svg = svgElement("svg", { "aria-hidden": "true", class: "flow-wires" });
      for (const row of lanes) {
        const owner = row.dataset["owner"];
        const ownerCard = owner ? actorByThread.get(owner) ?? null : null;
        if (!ownerCard && row.dataset["direction"] !== "read" && row.dataset["direction"] !== "write" && row.dataset["direction"] !== "atomic") continue;
        const operation = row.querySelector(".flow-operations")!.getBoundingClientRect();
        const x = operation.right - origin.x, y = operation.top + operation.height / 2 - origin.y;
        const held = ownerCard?.getBoundingClientRect();
        const tx = held ? held.right - origin.x : target.left - origin.x - 2, ty = held ? held.top - origin.y + held.height - 3 : target.top + target.height / 2 - origin.y + (y < target.top - origin.y + target.height / 2 ? -6 : 6);
        const mid = (x + tx) / 2;
        const read = row.dataset["direction"] === "read";
        const threadClasses = [...row.classList].filter((cls) => cls !== "flow-lane").join(" ");
        // Group wires under the lane's thread class so --thread-ink updates live on Dark/Light switches
        const group = svgElement("g", threadClasses ? { class: threadClasses } : undefined);
        const d = held ? `M ${x} ${y} C ${x + 26} ${y},${x + 25} ${ty + 13},${x} ${ty + 13} H ${tx + 14} Q ${tx} ${ty + 13},${tx} ${ty}` : read ? `M ${tx} ${ty} C ${mid} ${ty},${mid} ${y},${x} ${y}` : `M ${x} ${y} C ${mid} ${y},${mid} ${ty},${tx} ${ty}`;
        const path = svgElement("path", { d, class: "flow-wire-line" });
        if (row.dataset["thread"]) path.setAttribute("data-thread", row.dataset["thread"]);
        const endX = read ? x : tx, endY = read ? y : ty, tailX = endX + (read ? 7 : -7);
        const arrow = svgElement("path", {
          d: held ? `M ${tx-4} ${ty+7} L ${tx} ${ty} L ${tx+4} ${ty+7} Z` : `M ${tailX} ${endY - 4} L ${endX} ${endY} L ${tailX} ${endY + 4} Z`,
          class: "flow-wire-arrow",
        });
        if (row.dataset["thread"]) arrow.setAttribute("data-thread", row.dataset["thread"]);
        group.append(path, arrow);
        if (row.dataset["direction"] === "atomic") {
          // Both arrows represent one recorded compare-exchange
          const readArrow = svgElement("path", { d: `M ${x + 7} ${y - 4} L ${x} ${y} L ${x + 7} ${y + 4} Z`, class: "flow-wire-arrow" });
          if (row.dataset["thread"]) readArrow.setAttribute("data-thread", row.dataset["thread"]);
          group.append(readArrow);
        }
        if (playMotion && !held && row.hasAttribute("aria-current") && (row.dataset["transfer"] || this.showReport) && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
          const token = row.dataset["transfer"]
            ? svgElement("text", { dy: -6, class: "flow-value-token flow-wire-token" })
            : svgElement("circle", { r: 3, class: "flow-wire-token" });
          if (row.dataset["transfer"]) token.textContent = row.dataset["transfer"];
          const motion = svgElement("animateMotion", { path: d, dur: `${this.duration / 1000}s`, begin: "indefinite", fill: "freeze" }) as SVGAnimationElement;
          token.append(motion); group.append(token);
        }
        svg.append(group);
      }
      this.board.append(svg);
      for (const motion of svg.querySelectorAll("animateMotion")) motion.beginElement();
    });
  }

  constructor(private readonly select: (event: TraceEvent) => void, private readonly seek: (cursor: number) => void,
    private readonly pin: (focus: Focus | null) => void, private readonly followRange: (range?: AddressSpan) => void,
    private readonly prepareNavigation: () => void) {
    this.host.className = "interaction-canvas";
    this.host.setAttribute("aria-label", "Interaction canvas");
    this.host.tabIndex = -1;
    this.toolbar.className = "canvas-switch";
    this.toolbar.setAttribute("role", "group");
    this.toolbar.setAttribute("aria-label", "Canvas views");
    this.combinedButton.prepend(icon("split"));
    this.mapButton.prepend(icon("map"));
    this.flowButton.prepend(icon("lanes"));
    this.toolbar.append(this.combinedButton, this.mapButton, this.flowButton, this.findingButton);
    this.nav.className = "flow-nav";
    this.nav.append(this.prev, this.status, this.next, this.nextAccess);
    this.board.className = "flow-board";
    this.host.append(this.heading, this.board, this.nav);
    this.resize.observe(this.board);
  }

  install(map: HTMLElement, history: ReturnType<typeof nativeHistory>): void {
    this.cutoff = cutoffPictures(history);
    this.cutoffStep = 0;
    this.findingContent = null;
    this.map = map; this.state = null; this.animationKey = null; this.showReport = !!this.reportStep || this.cutoff.length > 0;
    this.findingButton.hidden = !this.showReport;
    this.updateSceneLabel();
    this.show("combined");
  }

  report(step: ReportStep | Picture | null, reopen: (() => void) | null = null): void {
    this.findingContent = null;
    this.reportStep = step;
    this.reopenFinding = reopen;
    this.updateSceneLabel();
    this.findingButton.hidden = !step;
    this.showReport = !!step;
    if (step && this.map) this.show(this.layout === "map" ? "combined" : this.layout);
  }

  finding(content: HTMLElement, reopen: (() => void) | null = null, scene = "race-finding"): void {
    this.reportStep = null;
    this.reopenFinding = reopen;
    this.findingContent = content;
    this.findingScene = scene;
    this.showReport = true;
    this.findingButton.hidden = false;
    this.updateSceneLabel();
    this.show(this.layout === "map" ? "combined" : this.layout);
  }

  get showingFindingContent(): boolean { return this.showReport && this.findingContent !== null; }
  get view(): CanvasLayout { return this.layout; }

  showLayout(layout: CanvasLayout): void { this.show(layout); }

  keepFindingWhile(select: () => void): void {
    this.retainingFinding = true;
    try { select(); } finally { this.retainingFinding = false; }
  }

  get keepingFinding(): boolean { return this.retainingFinding && this.showReport; }

  private updateSceneLabel(): void {
    const label = this.findingContent ? "Finding" : this.reportStep ? "report" in this.reportStep || this.reportStep.finding ? "Finding" : "Investigation"
      : this.cutoff.length ? "At cutoff" : "Finding";
    if (this.findingButton.textContent !== label || !this.findingButton.firstElementChild) this.findingButton.replaceChildren(icon("finding"), label);
  }
  showEvent(): void {
    this.showReport = false;
    this.show(this.layout === "map" ? "combined" : this.layout);
  }

  private stepDependency(delta: number): void {
    this.prepareNavigation();
    this.cutoffStep = Math.max(0, Math.min(this.cutoff.length - 1, this.cutoffStep + delta));
    this.draw();
  }
  replay(state: ReplayState, focus: Focus | null, range: AddressSpan | undefined, cadence: number | null, seeking: boolean): void {
    this.duration = cueDuration(cadence, seeking);
    if (this.state?.trace === state.trace && this.state.cursor === state.cursor && this.focus === focus && this.range === range) return;
    const position = this.reportStep && "lanes" in this.reportStep ? this.reportStep.replayPosition : undefined;
    // An explicit witness selection can visit an earlier event without dropping the finding anchor
    if (position && (position.trace !== state.trace || (!this.keepingFinding && position.cursor !== state.cursor))) {
      this.reportStep = null;
      this.reopenFinding = null;
      this.showReport = false;
      this.findingButton.hidden = this.cutoff.length === 0;
      this.updateSceneLabel();
    }
    const focused = (this.focus !== focus && focus !== null) || (this.range !== range && range !== undefined);
    if (this.state?.trace === state.trace && this.state.cursor !== state.cursor && !this.keepingFinding) {
      this.showReport = false;
      if (this.findingContent && !this.reopenFinding) {
        this.findingContent = null;
        this.findingButton.hidden = this.cutoff.length === 0;
        this.updateSceneLabel();
      }
    }
    if (this.state?.trace !== state.trace) {
      this.accesses = traceIndex(state.trace).observations.filter(isMemoryAccess);
    }
    if (this.state?.trace !== state.trace || this.range !== range) {
      this.rangeAccesses = range ? state.trace.orderedEvents.filter(memorySpanMatcher(range)) : [];
    }
    this.state = state;
    this.focus = focus;
    this.range = range;
    if (focused) {
      this.showReport = false;
      if (this.layout === "map") { this.show("combined"); return; }
    }
    this.draw();
  }

  private nextAccessPosition(): number | null {
    if (!this.state) return null;
    const index = traceIndex(this.state.trace);
    return nextMatchingPosition(this.range ? this.rangeAccesses : this.accesses, index, this.state.cursor);
  }

  private show(layout: CanvasLayout): void {
    this.layout = layout;
    this.host.hidden = layout === "map";
    if (this.map) this.map.hidden = layout === "flow";
    const stage = this.host.parentElement;
    if (stage) stage.dataset["layout"] = layout;
    this.combinedButton.setAttribute("aria-pressed", String(layout === "combined"));
    this.mapButton.setAttribute("aria-pressed", String(layout === "map"));
    this.flowButton.setAttribute("aria-pressed", String(layout === "flow" && !this.showReport));
    this.findingButton.setAttribute("aria-pressed", String(layout !== "map" && this.showReport));
    this.draw();
  }

  private draw(): void {
    if (this.host.hidden) return;
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && this.board.contains(active) ? active : null;
    const focusedEvent = focused?.dataset["eventId"], focusedScope = focused?.dataset["scopeThread"];
    const openScopes = new Set([...this.board.querySelectorAll<HTMLElement>(".flow-lane")]
      .filter((lane) => lane.querySelector<HTMLDetailsElement>("details")?.open).map((lane) => lane.dataset["thread"]));
    if (this.showingFindingContent && this.findingContent) {
      this.heading.hidden = true;
      this.nav.hidden = true;
      this.host.dataset["scene"] = this.findingScene;
      this.host.dataset["finding"] = "true";
      this.flowButton.setAttribute("aria-pressed", "false");
      this.findingButton.setAttribute("aria-pressed", "true");
      if (this.board.firstElementChild !== this.findingContent || this.board.childElementCount !== 1) {
        this.board.replaceChildren(this.findingContent);
        if (focused) this.host.focus({ preventScroll: true });
      }
      return;
    }
    this.heading.hidden = false;
    const report = this.showReport ? this.reportStep : null;
    const r = report && "report" in report ? report : null;
    const retained = report && "lanes" in report ? report : null;
    this.flowButton.setAttribute("aria-pressed", String(this.layout === "flow" && !this.showReport));
    this.findingButton.setAttribute("aria-pressed", String(this.showReport));
    const dependency = this.showReport ? this.cutoff[this.cutoffStep] : undefined;
    const pic = retained ?? (r?.report.kind === "data-race" ? racePicture(r.report, r.step, r.openAccess)
      : r?.cycle ? waitPicture(r.cycle, r.step) : dependency
        ?? (this.state ? eventPicture(this.state, this.select, this.focus, this.range) : null));
    if (!pic) return;
    this.heading.textContent = pic.title;
    const singleThread = pic.scene === "native" && pic.lanes.length === 1;
    if (singleThread) {
      const lane = pic.lanes[0]!;
      const thread = element("small", lane.thread);
      thread.className = lane.color ?? "";
      this.heading.append(thread);
    }
    this.host.dataset["scene"] = pic.scene ?? "";
    this.nextAccess.textContent = this.range ? "Next related observation" : "Next access";
    this.nextAccess.hidden = this.showReport || (this.focus !== null && !this.range) || (this.range ? this.rangeAccesses.length === 0 : this.accesses.length === 0);
    this.nextAccess.disabled = this.nextAccessPosition() === null;
    // The playback bar owns event stepping. Finding steps belong to the report walkthrough
    const atCutoff = !report && dependency !== undefined;
    this.prev.hidden = this.next.hidden = this.status.hidden = !atCutoff;
    this.nav.hidden = !atCutoff && this.nextAccess.hidden;
    if (atCutoff) {
      this.prev.disabled = this.cutoffStep === 0;
      this.next.disabled = this.cutoffStep === this.cutoff.length - 1;
      this.status.textContent = `${this.cutoffStep + 1} / ${this.cutoff.length}`;
    }
    this.host.dataset["finding"] = String(!!pic.finding);
    // Recording totals are distinct from the empty replay prefix
    if (this.state?.cursor === 0 && !this.focus && !this.range && !report && !dependency) {
      this.heading.textContent = "Thread activity";
      this.board.replaceChildren(threadOverview(this.state.trace, this.seek));
      if (focused) this.host.focus({ preventScroll: true });
      return;
    }
    const rows = element("div"); rows.className = "flow-lanes";
    const selectedEvent = retained?.finding ? this.state?.events.at(-1)?.id : undefined;
    for (const [i, lane] of pic.lanes.entries()) {
      const row = element("div"); row.className = "flow-lane"; row.dataset["direction"] = lane.direction;
      row.dataset["thread"] = lane.thread;
      if (lane.ownerThread) row.dataset["owner"] = lane.ownerThread;
      if (lane.transfer) row.dataset["transfer"] = boundedText(lane.transfer, 30);
      row.classList.add(lane.color ?? `thread-${i % 6}`);
      row.style.setProperty("--lane", "var(--thread-ink)");
      if (lane.active) row.setAttribute("aria-current", "step");
      if (!singleThread) {
        const card = element("div"); card.className = "flow-actor";
        card.append(element("strong", boundedText(lane.thread, 48)), element("small", boundedText(lane.source, 100)));
        row.append(card);
      }
      const ops = element("div"); ops.className = "flow-operations";
      for (const op of lane.operations) {
        if (typeof op === "string") ops.append(element("code", boundedText(op, 70)));
        else {
          const label = boundedText(op.label, 70);
          const chip = action(op.step ? "" : label, op.select);
          chip.title = boundedText(op.location, 140);
          if (op.step) {
            chip.className = "native-step-card";
            chip.dataset["role"] = op.step.role;
            const step = element("span", `Event ${op.step.number}`);
            step.className = "step-number";
            const location = element("small", op.location.replace(/^(?:Original|Recorded) line (\d+)$/, "L$1"));
            if (op.language) {
              const lang = element("span", op.language === "c" ? "C" : "Rust");
              lang.className = `step-${op.language}`;
              location.prepend(lang);
            }
            chip.append(step, element("strong", op.step.title), location);
            if (op.excerpt) chip.append(element("code", op.excerpt));
            chip.setAttribute("aria-label", `${step.textContent} · ${label} · ${chip.title}`);
          } else {
            if (op.functionName) chip.append(element("small", boundedText(op.functionName, 52)));
            chip.setAttribute("aria-label", `${chip.textContent} · ${chip.title}`);
          }
          if (op.eventId) chip.dataset["eventId"] = op.eventId;
          if (selectedEvent && op.eventId ? selectedEvent === op.eventId : op.current) chip.setAttribute("aria-current", "step");
          ops.append(chip);
        }
      }
      if (lane.scopeEvents?.length) {
        const history = element("details");
        history.open = openScopes.has(lane.thread);
        const summary = element("summary", `Recent call events · ${lane.scopeEvents.length}`);
        summary.dataset["scopeThread"] = lane.thread;
        history.append(summary);
        for (const event of lane.scopeEvents) {
          const chip = action(`${event.label} · ${event.functionName}`, event.select);
          chip.dataset["eventId"] = event.eventId;
          chip.title = event.location;
          history.append(chip);
        }
        if (lane.omittedScopeEvents) history.append(element("p", `${lane.omittedScopeEvents} earlier call events hidden from this view`));
        ops.append(history);
      }
      if (lane.select) ops.append(action(lane.selectLabel ?? "Source", lane.select));
      row.append(ops); rows.append(row);
    }
    const obj = element("div"); obj.className = "flow-object";
    if (pic.emphasis) obj.setAttribute("aria-current", "step");
    obj.append(element("strong", boundedText(pic.object, 100)));
    if (pic.address) obj.append(element("code", pic.address));
    obj.append(element("code", boundedText(pic.value, 100)));
    if (!this.showReport && this.range) obj.append(action("Leave address focus", () => this.followRange()));
    else if (!this.showReport && this.focus) obj.append(action("Unpin subject", () => this.pin(null)));
    else if (!this.showReport && pic.focusInstanceId) {
      const instanceId = pic.focusInstanceId;
      obj.append(action("Focus object", () => this.pin({ kind: "instance", instanceId })));
    }
    if ((!this.showReport || !pic.finding) && pic.followRange) {
      const range = pic.followRange;
      obj.append(action("Follow address", () => { if (this.showReport) this.showEvent(); this.followRange(range); }));
    }
    const note = element("p", pic.note); note.className = "flow-note";
    const related = (pic.relatedObjects ?? []).map((item) => {
      const card = element("div");
      card.className = "flow-object flow-related-object";
      card.append(element("strong", boundedText(item.object, 150)), element("code", item.address),
        element("code", boundedText(item.value, 100)), element("span", item.note), action("Show allocation event", item.select));
      return card;
    });
    if (pic.allocation) {
      const details = element("details");
      details.className = "allocation-details";
      details.open = this.board.querySelector("details.allocation-details[open]") !== null;
      details.append(element("summary", "Allocation details"), obj, note);
      this.board.replaceChildren(allocationRange(pic.allocation), rows, details);
    } else {
      this.board.replaceChildren(rows, obj, ...related, note);
    }
    // Keep focus on the same observation or call history as the cursor moves
    if (focused) {
      const target = focusedEvent !== undefined
        ? [...this.board.querySelectorAll<HTMLButtonElement>("button[data-event-id]")].find((item) => item.dataset["eventId"] === focusedEvent)
        : focusedScope !== undefined
          ? [...this.board.querySelectorAll<HTMLElement>("summary[data-scope-thread]")].find((item) => item.dataset["scopeThread"] === focusedScope) : undefined;
      (target ?? this.host).focus({ preventScroll: true });
    }
    const animationKey = r ? `report:${r.report.id}:${r.step}`
      : atCutoff ? `cutoff:${this.cutoffStep}` : this.state?.events.at(-1)?.id ?? null;
    const animate = !report && this.duration > 0 && animationKey !== null && animationKey !== this.animationKey;
    this.animationKey = animationKey;
    // A seek or replacement cancels a movement scheduled by an earlier render
    this.motionPending = animate;
    this.scheduleLinks(animate);
  }
}
