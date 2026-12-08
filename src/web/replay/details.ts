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
  readonly sourceHost = element("div");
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
    if (siteId) {
      const selectedSite = index.sitesById.get(siteId);
      this.detail.replaceChildren(element("h2", selectedSite ? "Recorded site" : "Recorded item"),
        element("p", `Selected independently of replay at Event ${state.cursor}.`));
      if (selectedSite) this.detail.append(...this.sources.show(selectedSite, state.trace.bundle,
        this.sources.isCompilerSite(selectedSite.id) ? { originalFunction: null } : undefined));
      else this.sources.clear();
      renderSubjectChoices(this.detail, index, siteId, this.actions.pin);
    } else {
      renderRecordedDetail(this.detail, state, selected, this.sources, this.actions.selectEvent, evidence,
        this.sources.isCompilerSite(selected?.siteId ?? ""));
      if (selected && state.evidenceQualified) {
        renderEventFocusActions(this.detail, selected, focus, this.actions.pin);
        this.addMemoryFocus(selected, index);
        if (selected.kind === "check" && selected.passed === false) {
          this.detail.append(button("Show evidence context", () => this.actions.replaceFilters({})));
        }
      }
    }
    const inspector = this.history.parentElement!;
    // A pin leads the inspector unless a byte range or finding is active
    if (focus && !memorySpan && !inFinding) {
      if (inspector.firstElementChild !== this.history) {
        inspector.prepend(this.history);
        inspector.scrollTop = 0;
      }
    } else if (this.history.nextElementSibling !== this.sourceHost) {
      this.sourceHost.before(this.history);
    }
    renderResourceHistory(this.history, state, focus, selected, index, {
      currentCursor: this.actions.currentCursor,
      move: this.actions.seek, select: this.actions.selectEvent, unpin: () => this.actions.pin(null),
    });
  }

  private addMemoryFocus(event: TraceEvent, index: TraceIndex): void {
    const allocationId = recordedHeapGeneration(event, index.eventsById);
    if (allocationId !== null && index.eventsById.get(allocationId)?.kind === "heapallocate") {
      this.detail.append(button("Follow allocation generation", () => {
        if (this.actions.isCurrent(index.trace)) this.actions.replaceFilters({ allocationId });
      }));
    }
    const memorySpan = addressRangeForObservation(event);
    if (event.kind === "pointervalue" && event.siteId !== null) {
      const siteId = event.siteId;
      this.detail.append(button("Follow pointer site", () => this.actions.replaceFilters({ siteId })));
      if (memorySpan) this.detail.append(button("Follow pointer address", () => this.actions.followRange(memorySpan)));
    } else if (memorySpan) {
      this.detail.append(button("Follow recorded byte range", () => this.actions.followRange(memorySpan)));
    }
  }
}
