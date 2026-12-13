// Renders selected replay evidence and the pinned subject history
// Keeps source excerpts attached to the inspector that owns them

import { recordedHeapGeneration } from "../../core/heap/evidence";
import type { NativeRecordingBundle } from "../../core/recording/native";
import type { ReplayFilter, ReplayState } from "../../core/replay";
import { addressRangeForObservation, type AddressSpan } from "../../core/replay/evidence-query";
import type { Focus } from "../../core/replay/focus";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import type { TraceIndex } from "../../core/trace/indexing";
import { element } from "../display";
import { action as button } from "../event-display";
import { renderResourceHistory } from "../history/resource";
import { renderRecordedDetail } from "../recorded/detail";
import { renderEventFocusActions, renderSubjectChoices } from "./events/focus-controls";
import { ReplaySourceInspector } from "./source-inspector";

interface DetailActions {
  readonly selectSource: (id: string, offset: number, original: boolean) => void;
  readonly selectEvent: (event: TraceEvent) => void;
  readonly pin: (focus: Focus | null) => void;
  readonly seek: (cursor: number) => void;
  readonly currentCursor: () => number;
  readonly followRange: (range?: AddressSpan) => void;
  readonly replaceFilters: (filter: ReplayFilter) => void;
  readonly isCurrent: (trace: ValidatedTrace) => boolean;
}

interface DetailSelection {
  readonly state: ReplayState;
  readonly selected: TraceEvent | undefined;
  readonly index: TraceIndex;
  readonly siteId: string | null;
  readonly focus: Focus | null;
  readonly memorySpan: AddressSpan | undefined;
  readonly inFinding: boolean;
  readonly evidence: NativeRecordingBundle | undefined;
}

export class ReplayDetails {
  readonly detail = element("section");
  readonly history = element("section");
  private readonly sourceHost = element("div");
  readonly sources: ReplaySourceInspector;

  constructor(private readonly actions: DetailActions) {
    this.detail.className = "detail-pane";
    this.detail.setAttribute("aria-label", "Recorded event detail");
    this.history.className = "pinned-subject";
    this.history.setAttribute("aria-label", "Pinned subject");
    this.history.tabIndex = -1;
    this.sourceHost.className = "recorded-source-host";
    this.sources = new ReplaySourceInspector(this.sourceHost, actions.selectSource);
  }

  render({ state, selected, index, siteId, focus, memorySpan, inFinding, evidence }: DetailSelection): void {
    this.detail.toggleAttribute("data-source-selected", siteId !== null);
    const content = element("div");
    if (siteId) {
      const selectedSite = index.sitesById.get(siteId);
      content.append(element("h2", selectedSite ? "Recorded site" : "Recorded item"),
        element("p", `Selected independently of replay at Event ${state.cursor}.`));
      if (selectedSite) content.append(...this.sources.show(selectedSite, state.trace.bundle,
        this.sources.isCompilerSite(selectedSite.id) ? { originalFunction: null } : undefined));
      else this.sources.clear();
      renderSubjectChoices(content, index, siteId, this.actions.pin);
    } else {
      renderRecordedDetail(content, state, selected, this.sources, this.actions.selectEvent, evidence,
        this.sources.isCompilerSite(selected?.siteId ?? ""));
      if (selected && state.evidenceQualified) {
        renderEventFocusActions(content, selected, focus, this.actions.pin);
        this.addMemoryFocus(content, selected, index);
        if (selected.kind === "check" && selected.passed === false) {
          content.append(button("Show evidence context", () => this.actions.replaceFilters({})));
        }
      }
    }
    // Keep the existing source pane mounted while the surrounding details change
    const introduction = content.querySelector(".detail-meta") ?? content.firstElementChild;
    if (this.sourceHost.parentElement !== this.detail) this.detail.prepend(this.sourceHost);
    for (const child of [...this.detail.childNodes]) if (child !== this.sourceHost) child.remove();
    let beforeSource = true;
    for (const child of [...content.childNodes]) {
      if (beforeSource) this.sourceHost.before(child); else this.detail.append(child);
      if (child === introduction) beforeSource = false;
    }
    const inspector = this.history.parentElement!;
    const activeHistory = document.activeElement instanceof HTMLElement && this.history.contains(document.activeElement)
      ? document.activeElement : null;
    // A pin leads the inspector unless a byte range or finding is active
    if (focus && !memorySpan && !inFinding) {
      if (inspector.firstElementChild !== this.history) {
        inspector.prepend(this.history);
        inspector.scrollTop = 0;
      }
    } else if (inspector.lastElementChild !== this.history) {
      inspector.append(this.history);
    }
    // Moving a focused history panel must not lose its active control
    if (activeHistory && activeHistory !== document.activeElement) activeHistory.focus({ preventScroll: true });
    renderResourceHistory(this.history, state, focus, selected, index, {
      currentCursor: this.actions.currentCursor,
      move: this.actions.seek, select: this.actions.selectEvent, unpin: () => this.actions.pin(null),
    });
  }

  private addMemoryFocus(detail: HTMLElement, event: TraceEvent, index: TraceIndex): void {
    const allocationId = recordedHeapGeneration(event, index.eventsById);
    if (allocationId !== null && index.eventsById.get(allocationId)?.kind === "heapallocate") {
      detail.append(button("Follow allocation generation", () => {
        if (this.actions.isCurrent(index.trace)) this.actions.replaceFilters({ allocationId });
      }));
    }
    const memorySpan = addressRangeForObservation(event);
    if (event.kind === "pointervalue" && event.siteId !== null) {
      const siteId = event.siteId;
      detail.append(button("Follow pointer site", () => this.actions.replaceFilters({ siteId })));
      if (memorySpan) detail.append(button("Follow pointer address", () => this.actions.followRange(memorySpan)));
    } else if (memorySpan) {
      detail.append(button("Follow recorded byte range", () => this.actions.followRange(memorySpan)));
    }
  }
}
