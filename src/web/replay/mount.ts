// Mounts the replay workspace DOM panes, splitters, empty state, and inspector views

import { icon } from "../icons";
import { element } from "../display";
import { action as button } from "../event-display";
import type { DetectorReports } from "../finding/detector/report";
import type { ValueChangeView } from "../history/value-change-view";
import type { InteractionCanvas } from "../interaction/canvas";
import type { WorkspaceLayout } from "../workspace/layout";
import type { CompactReplayViews } from "./controls";
import type { ReplayDetails } from "./details";
import type { ReplayEventPanels } from "./event-panels";
import type { FindingPresentation } from "./finding-presentation";
import type { FindingReview } from "./finding-review";
import type { FindingWorkspace } from "./finding-workspace";
import type { ReplayGraph } from "./graph";
import type { ReplayInspector } from "./inspector";
import type { ReplayMetadata } from "./metadata";
import type { ReplayToolbar } from "./toolbar";

interface ReplayMountTargets {
  readonly container: HTMLElement;
  readonly openRecording: () => void;
  readonly investigation: FindingWorkspace;
  readonly evidenceStatus: HTMLElement;
  readonly flow: InteractionCanvas;
  readonly metadata: ReplayMetadata;
  readonly empty: HTMLElement;
  readonly events: ReplayEventPanels;
  readonly findingPresentation: FindingPresentation;
  readonly inspector: ReplayInspector;
  readonly details: ReplayDetails;
  readonly detectorReports: DetectorReports;
  readonly findingReview: FindingReview;
  readonly valueChanges: ValueChangeView;
  readonly graph: ReplayGraph;
  readonly layout: WorkspaceLayout;
  readonly compact: CompactReplayViews;
  readonly toolbar: ReplayToolbar;
  readonly onExpandTimeline: () => void;
  readonly onExpandEvents: () => void;
}

export function mountReplayWorkspace(targets: ReplayMountTargets): void {
  const { container, evidenceStatus, empty, inspector, details, detectorReports, findingReview, valueChanges, graph, events, layout } = targets;
  container.classList.add("replay-workspace");
  targets.investigation.close();
  delete container.dataset["compactView"];
  evidenceStatus.className = "finding-context-status";
  evidenceStatus.setAttribute("role", "status");
  evidenceStatus.setAttribute("aria-label", "Replay evidence");
  evidenceStatus.hidden = true;
  const views = element("div");
  views.className = "replay-view-bar";
  targets.flow.toolbar.hidden = true;
  // Keep the evidence scope visible beside the replay views
  views.append(targets.investigation.host, targets.flow.toolbar, evidenceStatus, targets.metadata.host);
  empty.className = "replay-empty";
  const open = button("Import recording", targets.openRecording);
  open.className = "primary";
  open.prepend(icon("import"));
  empty.append(
    icon("replay"), element("h2", "No execution recording loaded"),
    element("p", "Import a WitnessLane JSON recording to inspect threads, events and findings."), open,
  );
  const upper = element("div");
  upper.className = "replay-upper";
  const primary = element("div");
  primary.className = "replay-primary";
  events.attachFinding(targets.findingPresentation.lanes, targets.findingPresentation.events);
  // The selected evidence and recording-wide review keep their own scroll positions
  inspector.selected.append(details.detail, details.history);
  inspector.review.append(detectorReports.scene, findingReview.automatic.host, detectorReports.coverage, valueChanges.host, detectorReports.host);
  primary.append(graph.host, events.timeline);
  upper.append(primary, inspector.host);
  layout.split(primary, graph.host, events.timeline, {
    key: "replay-timeline", label: "Timeline", orientation: "horizontal", initial: 21, min: 15, max: 75,
    onExpand: targets.onExpandTimeline,
  });
  layout.split(upper, primary, inspector.host, {
    key: "replay-inspector", label: "Inspector", orientation: "vertical", initial: 23, min: 15, max: 70,
  });
  container.replaceChildren(
    targets.compact.host, targets.toolbar.host, views, targets.findingPresentation.context, empty, upper, events.evidence,
  );
  layout.split(container, upper, events.evidence, {
    key: "replay-events", label: "Events", orientation: "horizontal", initial: 21, min: 15, max: 75, initiallyCollapsed: true,
    onExpand: targets.onExpandEvents,
  });
}
