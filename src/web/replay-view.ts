// Assembles the scalar and native replay workspace
// Connects the graph, flow, timeline and event inspector
// Uses one cursor for selection, playback and focus

import { InteractionCanvas } from "./interaction/canvas";
import { nextCrossing, replay, type ReplayFilter, type ReplayState } from "../core/replay";
import { addressRangeForObservation, memorySpanMatcher, type AddressSpan } from "../core/replay/evidence-query";
import type { GraphSelection } from "../core/graph";
import type { TraceEvent, ValidatedTrace } from "../core/trace";
import { element } from "./display";
import { CompactReplayViews } from "./replay/controls";
import { ReplayInspector } from "./replay/inspector";
import { FindingWorkspace } from "./replay/finding-workspace";
import { FindingPresentation } from "./replay/finding-presentation";
import { FindingReview } from "./replay/finding-review";
import { FindingNavigation } from "./replay/finding-navigation";
import { FindingScenes } from "./replay/finding-scenes";
import { FindingWorkspaceSession } from "./replay/workspace-session";
import { mountReplayWorkspace } from "./replay/mount";
import { ReplayDetails } from "./replay/details";
import { ReplayToolbar } from "./replay/toolbar";
import { ReplayGraph } from "./replay/graph";
import { ReplayMetadata } from "./replay/metadata";
import { ReplayEventPanels } from "./replay/event-panels";
import { eventMatchesEvidence, siteAtOffset } from "./recorded/selection";
import { createFocus, type Focus } from "../core/replay/focus";
import { traceIndex } from "../core/trace/indexing";
import { nextMatchingPosition } from "./recorded/filters";
import { focusEvidence } from "./graph/motion";
import { WorkspaceLayout } from "./workspace/layout";
import { FrameSeek } from "./replay/frame-seek";
import { PlaybackController } from "./replay/playback";
import { LoopControls } from "./replay/loop-controls";
import { nativeFindingLoop, timelineFindingLoop } from "./finding/loop";
import { DetectorReports } from "./finding/detector/report";
import type { CompanionRecording } from "../core/recording/companion";
import type { ValidatedNativeTrace } from "../core/recording/native";
import type { ObservedValueChange } from "../core/replay/value-changes";
import { ValueChangeView } from "./history/value-change-view";
import { valueChangePicture } from "./history/value-change-picture";

export class ReplayView {
  private trace: ValidatedTrace | null = null;
  private cursor = 0;
  private selectedId: string | null = null;
  private selectedEvidenceId: string | null = null;
  private focus: Focus | null = null;
  private motionKey = 0;
  private filter: ReplayFilter = {};
  private readonly playback = new PlaybackController({
    length: () => this.trace?.orderedEvents.length ?? 0,
    cursor: () => this.cursor,
    move: (position, instant) => this.move(position, instant),
    isFinding: (position) => this.findingReview.targets.some((finding) =>
      (finding.kind === "event" || finding.kind === "native") && finding.position === position)
      || (this.trace !== null && this.findingNavigation.findingAtCursor(this.trace, position) !== undefined),
    pauseAtFinding: () => this.toolbar.pauseAtFinding.checked,
    cadence: () => Number(this.toolbar.speed.value),
    onPhase: (phase) => this.onPlaybackChange(phase),
    onChange: () => this.playbackChanged(),
  });
  private readonly frameSeek = new FrameSeek((position) => this.playback.seek(position, true));
  private readonly loopControls = new LoopControls(this.playback, () => this.trace?.orderedEvents.length ?? 0,
    () => this.cursor, () => this.findingContext(),
    () => { this.pause(); this.frameSeek.flush(); }, () => this.render());
  private readonly findingReview = new FindingReview({
    trace: () => this.trace,
    cursor: () => this.cursor,
    flush: () => this.frameSeek.flush(),
    open: (index, finding, first) => this.findingNavigation.open(index, finding, first),
    openSite: (id) => this.openSiteSource(id),
    onResults: (analysis) => {
      this.findingNavigation.clearJournalContexts();
      this.detectorReports.setFindingCount(this.findingReview.primaryTargetCount, analysis);
    },
  });
  private seeking = false;
  private readonly layout = new WorkspaceLayout();
  private readonly inspector = new ReplayInspector();
  private readonly investigation: FindingWorkspace;
  private readonly findingPresentation: FindingPresentation;
  private readonly findingNavigation: FindingNavigation;
  private readonly findingScenes: FindingScenes;
  private readonly workspaceSession: FindingWorkspaceSession;
  private readonly compact: CompactReplayViews;
  private readonly toolbar: ReplayToolbar;
  private readonly evidenceStatus = element("p", "Diagnostic replay · process coverage is unproved · retained events are unverified");
  private readonly metadata = new ReplayMetadata();
  private readonly empty = element("section");
  private initializingFinding = false;
  private forceFindingReveal = false;
  private readonly flow = new InteractionCanvas((event) => this.selectEvent(event), (cursor) => this.seek(cursor),
    (focus) => this.pin(focus), (range) => this.followRange(range), () => this.pauseForFinding());
  private readonly detectorReports = new DetectorReports(
    (range) => this.trace?.orderedEvents.some(memorySpanMatcher(range)) ?? false,
    (range) => this.followRange(range),
    (step, reopen) => {
      this.flow.report(step, step && "report" in step ? () => this.findingNavigation.reactivateReport() : reopen ?? null);
      this.findingPresentation.updateSnapshotStep(step, this.initializingFinding);
    },
    (event) => this.selectEvent(event),
    () => this.pauseForFinding(),
    (index, cycleIndex, context) => {
      this.detectorReports.scene.hidden = false;
      if (context) this.inspector.show("review");
      const selected = this.findingReview.targets.findIndex((finding) => finding.kind === "report" && finding.index === index &&
        (finding.cycleIndex ?? 0) === cycleIndex);
      this.findingReview.active = selected < 0 ? null : selected;
      this.findingPresentation.clear();
      this.findingReview.refresh();
      this.loopControls.selectFinding();
    },
    () => this.workspaceSession.active,
  );
  private readonly valueChanges = new ValueChangeView({
    compare: (trace, change) => this.inspectValueChange(trace, change, "compare"),
    select: (event) => this.selectEvent(event),
    follow: (trace, change) => this.inspectValueChange(trace, change, "follow"),
  });
  private readonly graph = new ReplayGraph({
    select: (trace, selection) => this.selectGraphEvidence(trace, selection),
    pin: (trace, id) => this.pinGraphEvidence(trace, id),
    context: () => ({
      cursor: this.cursor, selectedSite: this.selectedEvidenceId,
      snapshotSites: this.workspaceSession.active ? this.findingPresentation.snapshotSites() : [],
      focus: this.focus, motionKey: this.motionKey,
      cadence: this.playback.playing ? Number(this.toolbar.speed.value) : null, seeking: this.seeking,
    }),
  });
  private readonly events = new ReplayEventPanels({
    changed: () => this.render(),
    nextMatching: () => this.navigateMatching(),
    threadChanged: (thread) => {
      if (thread) this.filter.threadId = thread; else delete this.filter.threadId;
      this.render();
    },
    followResource: () => this.followResource(),
    followInteraction: () => this.followInteraction(),
    clear: () => { this.filter = {}; this.events.filters.reset(); this.render(); },
    resetWorkspace: () => this.layout.reset(),
    fitTimeline: (height) => this.layout.fit("replay-timeline", height),
    select: (event) => this.selectEvent(event),
  });
  private readonly details: ReplayDetails;

  // The timeline also changes size when a neighbor opens or a compact view becomes visible
  private readonly timelineResize = new ResizeObserver(() => {
    this.events.revealTimeline(this.trace, this.selectedId, this.cursor, this.toolbar.follow.checked);
  });

  constructor(container: HTMLElement, openRecording: () => void,
    private readonly onPlaybackChange: (phase: "playing" | "paused" | "ended") => void = () => {}) {
    this.compact = new CompactReplayViews(container, this.layout);
    this.investigation = new FindingWorkspace(container, () => this.workspaceSession.leave(true), (mode) => {
      this.flow.showLayout(mode === "split" ? "combined" : mode === "functions" ? "map" : "flow");
      if (mode === "split" || mode === "functions") this.findingNavigation.frame();
      if (mode !== "functions") this.inspector.show("selected");
    }, (visible) => {
      this.layout.present("replay-timeline", visible);
      this.layout.present("replay-events", visible || this.compact.view === "events");
    }, () => this.detectorReports.showRawReport());
    this.toolbar = new ReplayToolbar({
      step: (amount) => { this.frameSeek.flush(); this.seek(this.cursor + amount); },
      togglePlay: () => this.togglePlay(),
      crossing: () => {
        this.frameSeek.flush();
        if (!this.trace) return;
        const target = nextCrossing(replay(this.trace, this.cursor));
        if (target) this.seek(target.cursor);
      },
      nextMatching: () => this.navigateMatching(),
      scheduleSeek: (position) => this.scheduleSeek(position),
      flushSeek: () => this.frameSeek.flush(),
      followChanged: () => this.render(),
      cadenceChanged: () => this.playback.changeSpeed(),
    }, this.findingReview, this.loopControls.host);
    this.details = new ReplayDetails({
      selectSource: (id, offset, original) => this.selectSource(id, offset, original),
      selectEvent: (event) => this.selectEvent(event),
      pin: (focus) => this.pin(focus),
      seek: (cursor) => this.seek(cursor),
      currentCursor: () => { this.frameSeek.flush(); return this.cursor; },
      followRange: (range) => this.followRange(range),
      replaceFilters: (filter) => this.replaceFilters(filter),
      isCurrent: (trace) => this.trace === trace,
    });
    this.findingPresentation = new FindingPresentation({
      replayLanes: this.events.lanes, evidenceHead: this.events.head,
      filters: this.events.filters.host, rows: this.events.rows, rangeStatus: this.events.rangeStatus, scrub: this.toolbar.scrub,
    }, {
      trace: () => this.trace,
      cursor: () => this.cursor,
      inWorkspace: () => this.workspaceSession.active,
      selectSite: (site) => this.openSiteSource(site),
      exit: () => {
        if (this.workspaceSession.active) { this.workspaceSession.leave(true); return; }
        this.findingPresentation.clear();
        this.findingReview.active = null;
        this.flow.showEvent();
        this.seek(this.cursor);
      },
      selectWaitEdge: (report, cycle, index) => this.detectorReports.selectWaitEdge(report, cycle, index),
      refreshGraph: (trace) => this.graph.render(replay(trace, this.cursor), undefined),
    }, this.layout, this.investigation);
    this.workspaceSession = new FindingWorkspaceSession({
      layout: this.layout, flow: this.flow, compact: this.compact, events: this.events,
      inspector: this.inspector, graph: this.graph, reports: this.detectorReports,
      investigation: this.investigation, presentation: this.findingPresentation,
      review: this.findingReview, loop: this.loopControls, scrub: this.toolbar.scrub,
    }, {
      readState: () => ({
        cursor: this.cursor, event: this.selectedId, site: this.selectedEvidenceId,
        focus: this.focus, filter: this.filter,
      }),
      restoreState: (state) => {
        this.cursor = state.cursor;
        this.selectedId = state.event;
        this.selectedEvidenceId = state.site;
        this.focus = state.focus;
        this.filter = state.filter;
        this.motionKey++;
      },
      pauseForFinding: () => this.pauseForFinding(),
      revealSelected: () => this.revealSelected(),
      render: () => this.render(),
    });
    this.findingScenes = new FindingScenes({
      trace: () => this.trace,
      inWorkspace: () => this.workspaceSession.active,
      review: this.findingReview,
      reports: this.detectorReports,
      flow: this.flow,
      selectEvent: (event) => this.selectEvent(event),
      openSiteSource: (id) => this.openSiteSource(id),
      revealSource: () => this.details.sources.revealSelection(),
      followRange: (range) => {
        if (this.workspaceSession.active) this.workspaceSession.leave(false);
        this.followRange(range);
      },
    });
    this.findingNavigation = new FindingNavigation({
      container, flow: this.flow, review: this.findingReview, presentation: this.findingPresentation,
      workspace: this.investigation, reports: this.detectorReports, inspector: this.inspector, loop: this.loopControls,
      graph: this.graph,
    }, {
      trace: () => this.trace,
      cursor: () => this.cursor,
      begin: () => { this.frameSeek.flush(); this.workspaceSession.enter(); },
      pause: () => this.pauseForFinding(),
      seek: (position) => this.seek(position, true),
      seekFinding: (position) => this.seekFinding(position),
      presentRace: (trace, finding, reopen) => this.findingScenes.presentRace(trace, finding, reopen),
      presentWaitCycle: (trace, finding, cycle, reopen, onSelectEdge) =>
        this.findingScenes.presentWaitCycle(trace, finding, cycle, reopen, onSelectEdge),
      presentMutexMisuse: (trace, finding, detail, reopen) =>
        this.findingScenes.presentMutexMisuse(trace, finding, detail, reopen),
      nativePicture: (trace, finding) => this.findingScenes.nativePicture(trace, finding),
      selectSite: (id) => this.selectSiteWithoutEvent(id),
      revealSource: () => this.details.sources.revealSelection(),
      revealCompanionReport: (reportIndex) => {
        this.compact.revealFinding();
        this.layout.reveal("replay-inspector");
        this.inspector.show("review");
        this.findingReview.automatic.revealCompanionReport(reportIndex);
      },
    });
    mountReplayWorkspace({
      container, openRecording, investigation: this.investigation, evidenceStatus: this.evidenceStatus,
      flow: this.flow, metadata: this.metadata, empty: this.empty, events: this.events,
      findingPresentation: this.findingPresentation, inspector: this.inspector, details: this.details,
      detectorReports: this.detectorReports, findingReview: this.findingReview, valueChanges: this.valueChanges,
      graph: this.graph, layout: this.layout, compact: this.compact, toolbar: this.toolbar,
      onExpandEvents: () => this.events.revealEvents(this.trace, this.selectedId, this.toolbar.follow.checked || this.forceFindingReveal),
    });
    this.timelineResize.observe(this.events.lanes);
    this.render();
  }

  open(trace: ValidatedTrace, name: string, provenance: "imported" | "captured" = "imported",
    options?: { companion?: CompanionRecording }): void {
    // Replay and review must use the same validated evidence snapshot
    const native = "envelope" in trace ? trace as ValidatedNativeTrace : undefined;
    const evidence = native?.envelope;
    const checks = native?.additionalFailedChecks;
    const companion = options?.companion;
    this.pause();
    this.frameSeek.cancel();
    this.findingPresentation.clear();
    this.workspaceSession.leave(false);
    this.inspector.reset();
    this.findingNavigation.clearJournalContexts();
    // A successful replacement retires the old graph and pinned identities
    this.graph.dispose();
    this.trace = trace;
    this.metadata.open(trace, name, provenance, evidence, companion !== undefined);
    this.details.sources.setCompilerInventory(evidence?.compilerInventory);
    this.loopControls.reset();
    this.findingReview.prepare(trace, evidence, checks, companion);
    this.compact.open();
    this.empty.hidden = true;
    this.toolbar.open(trace.orderedEvents.length);
    this.cursor = 0;
    this.toolbar.scrub.value = "0";
    this.selectedId = null;
    this.selectedEvidenceId = null;
    this.focus = null;
    this.motionKey = 0;
    this.filter = {};
    this.events.open(trace, evidence?.rawChannels?.events.truncated ?? false);
    this.details.sources.clear();
    this.initializingFinding = true;
    let cutoff: ReturnType<typeof this.detectorReports.set>;
    try {
      cutoff = this.detectorReports.set(trace, evidence, checks, companion);
    } finally {
      this.initializingFinding = false;
    }
    this.graph.open(trace, this.flow, cutoff);
    this.findingReview.start(companion, provenance);
    this.render();
  }

  private findingContext() {
    const trace = this.trace;
    if (!trace) return null;
    const active = this.findingReview.active === null ? this.findingReview.targets.find((finding) =>
      (finding.kind === "native" || finding.kind === "event") && finding.position === this.cursor) : this.findingReview.targets[this.findingReview.active];
    if (active?.kind === "native") return nativeFindingLoop(trace, active.finding.eventIds);
    // A report or retained check has no exact event to loop
    return active?.kind === "event" && active.position === this.cursor ? timelineFindingLoop(trace, this.cursor) : null;
  }

  dispose(): void { this.timelineResize.disconnect(); this.trace = null; this.inspector.dispose(); this.compact.dispose(); this.toolbar.dispose(); this.loopControls.dispose(); this.details.sources.clear(); this.detectorReports.dispose(); this.findingReview.dispose(); this.metadata.dispose(); this.flow.dispose(); this.playback.dispose(); this.frameSeek.cancel(); this.graph.dispose(); }

  private selectGraphEvidence(trace: ValidatedTrace, selection: GraphSelection): void {
    if (this.trace !== trace) return;
    if (selection.kind === "event") {
      const index = traceIndex(trace);
      const position = index.eventPositions.get(selection.id);
      if (position !== undefined && position <= this.cursor) this.selectEvent(index.eventsById.get(selection.id)!);
      return;
    }
    if (selection.kind !== "source") return;
    const event = replay(trace, this.cursor).events.findLast((item) => eventMatchesEvidence(trace, item, selection.id));
    if (event) this.selectEvent(event); else this.selectSiteWithoutEvent(selection.id);
  }

  private playbackChanged(): void {
    this.toolbar.setPlaying(this.playback.playing);
    if (!this.playback.playing && this.trace && this.graph.view) {
      const event = this.selectedId ? traceIndex(this.trace).eventsById.get(this.selectedId) : undefined;
      this.graph.view.setReplayState({ trace: this.trace, focus: this.focus, event, motionKey: this.motionKey, cadence: null, seeking: false });
    }
  }

  pause(): void { this.playback.pause(); }

  private pauseForFinding(): void {
    this.pause();
    this.frameSeek.flush();
    this.cancelMotion();
    this.toolbar.scrub.value = String(this.cursor);
  }

  private cancelMotion(): void { this.flow.cancelMotion(); this.graph.view?.cancelMotion(); }

  private start(): void {
    this.workspaceSession.leave(false);
    this.frameSeek.flush();
    if (this.loopControls.ready) this.playback.start();
  }

  private togglePlay(): void { if (this.playback.playing) this.pause(); else this.start(); }

  private seek(position: number, insideFinding = false): void {
    if (!insideFinding) this.workspaceSession.leave(false);
    this.inspector.show("selected");
    if (!insideFinding) this.inspector.selected.scrollTop = 0;
    // Manual movement stops the timer before changing the prefix
    this.frameSeek.cancel();
    this.cancelMotion();
    this.playback.seek(position);
  }

  private scheduleSeek(position: number): void {
    this.workspaceSession.leave(false);
    this.inspector.show("selected");
    this.inspector.selected.scrollTop = 0;
    this.pause();
    this.cancelMotion();
    this.frameSeek.schedule(position);
  }

  private move(position: number, seeking = false): void {
    if (!this.trace) return;
    const keepFinding = this.flow.keepingFinding;
    if (!keepFinding) { this.findingReview.active = null; this.findingPresentation.clear(); }
    this.cursor = Math.max(0, Math.min(this.trace.orderedEvents.length, position));
    this.toolbar.scrub.value = String(this.cursor);
    this.selectedId = this.cursor ? this.trace.orderedEvents[this.cursor - 1]!.id : null;
    this.selectedEvidenceId = null;
    this.motionKey += 1;
    this.loopControls.refresh();
    this.seeking = seeking;
    try {
      this.render();
      const matched = !keepFinding && !this.workspaceSession.active
        ? this.findingNavigation.findingAtCursor(this.trace, this.cursor) : undefined;
      if (matched) this.findingNavigation.presentMatched(matched);
    } finally {
      this.seeking = false;
    }
  }

  private selectEvent(event: TraceEvent): void {
    if (!this.trace) return;
    const index = traceIndex(this.trace);
    if (event.runId !== this.trace.bundle.runId || index.eventsById.get(event.id) !== event) return;
    const position = index.eventPositions.get(event.id);
    if (position === undefined) return;
    this.revealSelected();
    this.seek(position, this.flow.keepingFinding);
  }

  private revealSelected(): void {
    this.compact.revealFinding();
    this.layout.reveal("replay-inspector");
    this.inspector.show("selected");
    this.inspector.selected.scrollTop = 0;
  }

  private inspectValueChange(trace: ValidatedTrace, change: ObservedValueChange, intent: "compare" | "follow"): void {
    if (this.trace !== trace) return;
    const after = traceIndex(trace).eventsById.get(change.afterEventId);
    const range = after && addressRangeForObservation(after);
    if (!range) return;
    this.focus = null;
    this.filter = { memorySpan: range };
    this.events.filters.reset();
    this.flow.showEvent();
    this.seek(change.afterCursor);
    if (intent === "compare") this.flow.report(valueChangePicture(trace, change, (event) => this.selectEvent(event)));
  }

  private selectSiteWithoutEvent(id: string): void {
    this.pause();
    this.frameSeek.cancel();
    this.revealSelected();
    this.selectedId = null;
    this.selectedEvidenceId = id;
    this.render();
  }

  private openSiteSource(id: string): void {
    this.selectSiteWithoutEvent(id);
    this.details.sources.revealSelection();
  }

  private pin(focus: Focus | null): void {
    this.focus = focus && this.trace ? createFocus(traceIndex(this.trace), focus) : null;
    // A new pin becomes the active subject while display filters remain selected
    if (this.focus) {
      delete this.filter.memorySpan;
      delete this.filter.allocationId;
    }
    this.render();
  }

  private pinGraphEvidence(trace: ValidatedTrace, id: string): void {
    if (this.trace !== trace) return;
    const index = traceIndex(trace);
    if (id === focusEvidence(index, this.focus)) { this.pin(null); return; }
    this.selectSiteWithoutEvent(id);
    const instances = index.instancesByResource.get(id);
    if (index.resourcesById.has(id) && (instances?.length ?? 0) <= 1) this.pin({ kind: "resource", resourceId: id, instanceId: null });
  }

  private selectSource(sourceId: string, offset: number, original: boolean): void {
    if (!this.trace) return;
    const trace = this.trace;
    const site = siteAtOffset(trace, sourceId, offset, original);
    if (!site) return;
    const event = replay(trace, this.cursor).events.findLast((item) => item.siteId === site.id);
    if (event) this.selectEvent(event); else this.selectSiteWithoutEvent(site.id);
  }

  private selected(state: ReplayState): TraceEvent | undefined {
    const index = traceIndex(state.trace);
    if (!this.selectedId || (index.eventPositions.get(this.selectedId) ?? Infinity) > state.cursor) return undefined;
    return index.eventsById.get(this.selectedId);
  }

  private followResource(): void {
    if (!this.trace) return;
    const event = this.selected(replay(this.trace, this.cursor));
    if (!event) return;
    delete this.filter.resourceId; delete this.filter.resourceInstanceId;
    delete this.filter.memorySpan; delete this.filter.allocationId; delete this.filter.siteId;
    if (event.resourceInstanceId) this.filter.resourceInstanceId = event.resourceInstanceId;
    else {
      const site = traceIndex(this.trace).sitesById.get(event.siteId ?? "");
      if (site?.resourceId) this.filter.resourceId = site.resourceId;
    }
    this.render();
  }

  private followInteraction(): void {
    if (!this.trace) return;
    const event = this.selected(replay(this.trace, this.cursor));
    if (!event?.callId) return;
    this.filter.callTreeId = event.callId;
    this.render();
    this.graph.view?.frameSelection();
  }

  private navigateMatching(): void {
    this.frameSeek.flush();
    if (!this.trace) return;
    const index = traceIndex(this.trace);
    const position = nextMatchingPosition(this.events.matching(index, this.filter, this.focus), index, this.cursor);
    if (position !== null) this.seek(position);
  }

  private seekFinding(position: number): void {
    // Reveal the finding even when a prior filter or manual window hid its event
    this.filter = {};
    this.events.filters.reset();
    this.findingPresentation.revealEvent();
    this.forceFindingReveal = true;
    try { this.seek(position, true); } finally { this.forceFindingReveal = false; }
  }

  private updateNavigation(state: ReplayState | null): void {
    this.toolbar.previous.disabled = !state || this.cursor === 0;
    this.toolbar.next.disabled = !state || this.cursor >= state.trace.orderedEvents.length;
    this.toolbar.play.disabled = !this.playback.canPlay || !this.loopControls.ready;
    this.toolbar.crossing.disabled = !state || !state.evidenceQualified || nextCrossing(state) === null;
    this.findingReview.refresh();
  }

  private updateControls(state: ReplayState | null): void {
    this.updateNavigation(state);
    this.toolbar.speed.disabled = !state || state.trace.orderedEvents.length === 0;
    this.toolbar.nextMatching.disabled = !state;
    this.events.updateControls(state, this.filter);
    this.toolbar.follow.disabled = this.toolbar.pauseAtFinding.disabled = !state;
  }

  private followRange(range?: AddressSpan): void {
    if (range) { this.replaceFilters({ memorySpan: range }); return; }
    // Leaving the address returns to any pinned subject at the same cursor
    delete this.filter.memorySpan;
    this.render();
  }

  private replaceFilters(filter: ReplayFilter): void {
    this.filter = filter;
    this.events.filters.reset();
    this.render();
  }

  private renderLoaded(state: ReplayState): void {
    this.flow.replay(state, this.focus, this.filter.memorySpan,
      this.playback.playing ? Number(this.toolbar.speed.value) : null, this.seeking);
    const selected = this.selected(state);
    const index = traceIndex(state.trace);
    if (state.evidenceQualified) {
      this.valueChanges.host.hidden = false;
      this.valueChanges.render(state.trace, this.cursor);
    } else this.valueChanges.host.hidden = true;
    this.graph.render(state, selected);
    const total = state.trace.orderedEvents.length;
    this.toolbar.position.textContent = total ? `${this.cursor} / ${total} events` : "No recorded events";
    this.toolbar.scrub.setAttribute("aria-valuetext", this.toolbar.position.textContent);
    this.metadata.render(state);
    const follow = this.toolbar.follow.checked || this.forceFindingReveal;
    this.toolbar.nextMatching.disabled = this.events.render(state, selected, this.selectedId, this.filter, this.focus,
      follow, this.findingPresentation.active) === null;
    this.details.render({
      state, selected, index, siteId: this.selectedEvidenceId, focus: this.focus,
      memorySpan: this.filter.memorySpan, inFinding: this.workspaceSession.active, evidence: this.findingReview.evidence,
    });
  }

  private render(): void {
    const state = this.trace ? replay(this.trace, this.cursor) : null;
    const consistent = !!state && "semanticConsistency" in state.trace && state.trace.semanticConsistency === "consistent";
    const diagnostic = state && !state.evidenceQualified ? "Diagnostic replay · process coverage is unproved · retained events are unverified" : "";
    this.evidenceStatus.textContent = [diagnostic, consistent ? "Producer-consistent · not independently authenticated" : ""].filter(Boolean).join(" · ");
    this.evidenceStatus.hidden = !this.evidenceStatus.textContent;
    this.updateControls(state);
    if (state) { this.renderLoaded(state); return; }
    this.events.clear();
    this.details.detail.replaceChildren(element("p", "Select a recorded event to inspect its evidence."));
  }
}
