// Builds a focused scene for pending lock requests
// Shows recorded requests and related lock context
// Uses only the observations supplied by the journal

import type { PendingLockRequest } from "../../../../core/journal/history";
import { element } from "../../../display";
import { action } from "../../../event-display";

interface Observation {
  kind: "acquisition" | "request";
  position: number;
  threadId: string;
  lockId: string;
  site: string;
}

export function pendingLockScene(requests: readonly PendingLockRequest[],
  link: (site: string, label: string) => HTMLElement | null, showContext: () => void, limited: boolean): HTMLElement {
  const observations = new Map<number, Observation>();
  for (const request of requests) {
    observations.set(request.requestPosition, { kind: "request", position: request.requestPosition,
      threadId: request.threadId, lockId: request.lockId, site: request.requestSite });
    // One acquisition may be associated with several outstanding requests
    if (request.owner) observations.set(request.owner.acquisitionPosition, { kind: "acquisition", position: request.owner.acquisitionPosition,
      threadId: request.owner.threadId, lockId: request.lockId, site: request.owner.acquisitionSite });
  }
  // Preserve record order without claiming a cross-thread timing relationship
  const steps = [...observations.values()].sort((left, right) => left.position - right.position);
  let index = 0;
  const section = element("section");
  const heading = element("div");
  heading.className = "finding-scene-heading";
  const context = action("Show context", showContext);
  context.className = "finding-context";
  heading.append(element("h2", "Mutex observations at capture cutoff"), context);
  section.append(heading, element("p", "Selected journal records are shown in recorded order. The journal may be incomplete or forged. A pending request does not prove a blocked thread or a deadlock."));
  if (limited) section.append(element("p", "Additional history falls outside the display limit."));

  const current = element("div");
  current.setAttribute("aria-live", "polite");
  const controls = element("div");
  const previous = action("Previous observation", () => { index--; render(); });
  const next = action("Next observation", () => { index++; render(); });
  controls.append(previous, next);
  section.append(current, controls);
  function render(): void {
    const step = steps[index]!;
    const label = step.kind === "request" ? "Request recorded" : "Acquisition recorded";
    const status = step.kind === "request" ? "No result recorded by the cutoff" : "No release recorded by the cutoff";
    current.replaceChildren(element("p", `Journal observation ${index + 1} / ${steps.length}`),
      element("h3", `${label} · Thread ${step.threadId} · Lock ${step.lockId}`), element("p", status));
    const source = link(step.site, "Show observation source");
    if (source) current.append(source);
    previous.disabled = index === 0;
    next.disabled = index === steps.length - 1;
  }
  render();
  return section;
}
