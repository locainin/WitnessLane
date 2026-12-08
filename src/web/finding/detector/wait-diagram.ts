// Draws a validated native wait cycle
// Shows waiting threads and observed lock owners
// Links supported edges to their source evidence

import type { NativeWaitCycle } from "../../../core/wait/native/analysis";
import { element } from "../../display";

// The focus stays compact while the report context retains the complete cycle
const visibleEdgeLimit = 8;

export function waitCycleDiagram(cycle: NativeWaitCycle, sourceLink: (site: string, label: string) => HTMLButtonElement | null): {
  figure: HTMLElement; select: (step: number) => HTMLElement | null;
} {
  const figure = element("figure");
  figure.className = "wait-cycle-diagram";
  figure.setAttribute("aria-label", "Observed wait cycle");
  figure.append(element("figcaption", `Wait relationships · ${cycle.edges.length} ${cycle.edges.length === 1 ? "request" : "requests"}`));
  const edges = element("ol");
  edges.className = "wait-cycle-edges";
  function edgeRow(edge: NativeWaitCycle["edges"][number]): HTMLElement {
    const row = element("li");
    row.className = "wait-cycle-edge";
    const flow = element("div");
    flow.className = "wait-cycle-flow";
    // The text below provides the same relationships for assistive technology
    flow.setAttribute("aria-hidden", "true");
    const isJoin = edge.mode === "thread-join";
    for (const [label, value, className] of [
      ["Waiter", `Thread ${edge.waiterTid}`, "wait-cycle-waiter"],
      [isJoin ? "Thread join" : "Pending lock", isJoin ? `Join T${edge.ownerTid}` : `Lock ${edge.lockId}`, "wait-cycle-lock"],
      [isJoin ? "Joined thread" : "Last recorded owner", `Thread ${edge.ownerTid}`, "wait-cycle-owner"],
    ] as const) {
      if (flow.hasChildNodes()) flow.append(element("span", "→"));
      const node = element("span");
      node.className = "wait-cycle-node";
      const name = element("strong", value);
      name.className = className;
      node.append(element("span", label), name);
      flow.append(node);
    }
    const metadata = element("div", `Process ${edge.pid} · ${edge.mode}`);
    metadata.className = "wait-cycle-metadata";
    metadata.setAttribute("aria-hidden", "true");
    const request = element("h3", isJoin
      ? `Thread ${edge.waiterTid} is blocked joining thread ${edge.ownerTid}`
      : `Thread ${edge.waiterTid} has a pending request for lock ${edge.lockId}`);
    const owner = element("p", isJoin
      ? `Joined thread: thread ${edge.ownerTid} · process ${edge.pid} · ${edge.mode}`
      : `Last recorded owner: thread ${edge.ownerTid} · process ${edge.pid} · ${edge.mode}`);
    request.className = owner.className = "wait-cycle-description";
    row.append(flow, metadata, request, owner);
    for (const [site, label] of (isJoin
      ? [[edge.requestSite, "join"], [edge.acquisitionSite, "thread entry"]]
      : [[edge.requestSite, "request"], [edge.acquisitionSite, "acquisition"]]) as readonly [string, string][]) {
      const link = sourceLink(site, label);
      if (link) row.append(link);
    }
    return row;
  }
  figure.append(edges);
  const ending = element("p", cycle.edges.length > visibleEdgeLimit
    ? `Showing ${visibleEdgeLimit} of ${cycle.edges.length} requests · Show context for the full cycle`
    : cycle.edges.length === 1 ? "Returns to the same thread" : "Cycle returns to the first thread");
  ending.className = "wait-cycle-ending";
  figure.append(ending);
  let start = -1;
  function select(step: number): HTMLElement | null {
    const selected = step < cycle.edges.length ? step : null;
    const nextStart = selected === null || selected < visibleEdgeLimit ? 0 : selected - visibleEdgeLimit + 1;
    if (start !== nextStart) {
      start = nextStart;
      edges.replaceChildren(...cycle.edges.slice(start, start + visibleEdgeLimit).map(edgeRow));
    }
    figure.dataset["step"] = selected === null ? "cycle" : "request";
    [...edges.children].forEach((row, index) => {
      if (start + index === selected) row.setAttribute("aria-current", "step");
      else row.removeAttribute("aria-current");
    });
    return edges.children.item(selected === null ? 0 : selected - start) as HTMLElement | null;
  }
  select(0);
  return { figure, select };
}
