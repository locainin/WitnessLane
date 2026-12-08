// Displays the saved partial order around a pair of race witnesses
// Draws only qualified edges and retains a readable list of their meaning

import type { RaceOrdering } from "../../../core/race/recorded/ordering";
import type { NativeFinding } from "../../../core/review/check-registry";
import type { ValidatedTrace } from "../../../core/trace";
import { traceIndex } from "../../../core/trace/indexing";
import { boundedText, element, svgElement } from "../../display";
import { raceOrderLayout } from "./layout";

type Explanation = RaceOrdering["findings"][number];
type Node = Explanation["nodes"][number];

function nodeLabel(trace: ValidatedTrace, ordering: RaceOrdering, explanation: Explanation, node: Node): string {
  const index = traceIndex(trace);
  if (node.kind === "access") {
    const event = index.eventsById.get(node.eventId);
    const name = node.eventId === explanation.firstEventId ? "A" : "B";
    const mode = event?.kind === "valueread" ? "Read" : event?.kind === "valuewrite" ? "Write" : "Access";
    const call = event?.callId ? index.callsById.get(event.callId) : undefined;
    const callable = call && index.callablesById.get(call.callableId);
    const site = event?.siteId ? index.sitesById.get(event.siteId) : undefined;
    const location = callable?.name ?? (site ? `line ${(site.original ?? site).range.startLine}` : "source unavailable");
    return `${name} · ${mode} · ${boundedText(location, 512)}`;
  }
  const handoff = ordering.handoffs[node.handoff]!;
  // A qualified handoff names the thread whose retained start gives its callable
  const tid = handoff.kind === "create" ? handoff.after.tid : handoff.before.tid;
  const thread = trace.bundle.threads.find((item) => item.nativeId === tid);
  const start = thread && index.eventsByThread.get(thread.id)?.find((event) => event.kind === "threadstart");
  const startSite = start?.siteId ? index.sitesById.get(start.siteId) : undefined;
  const callable = startSite?.callableId ? index.callablesById.get(startSite.callableId) : undefined;
  const siteId = handoff.kind === "create" ? handoff.before.site : handoff.after.site;
  const site = index.sitesById.get(siteId);
  const location = callable?.name ?? (site ? `line ${(site.original ?? site).range.startLine}` : "source unavailable");
  return `${handoff.kind === "create" ? "Start" : "Join"} ${boundedText(location, 512)}`;
}

function diagram(labels: readonly string[], explanation: Explanation): SVGSVGElement {
  const { width, height, positions } = raceOrderLayout(labels.length, explanation.edges);
  const svg = svgElement("svg", { viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true" });
  for (const edge of explanation.edges) {
    // Every displayed arrow corresponds to one persisted ordering edge
    const from = positions[edge.from]!, to = positions[edge.to]!;
    const endX = to.x - 68;
    const line = svgElement("path", {
      d: `M ${from.x + 68} ${from.y} L ${endX} ${to.y}`,
      class: "race-order-edge", "data-from": edge.from, "data-to": edge.to,
    });
    const angle = Math.atan2(to.y - from.y, endX - from.x - 68);
    const spread = 0.45;
    const one = { x: endX - 7 * Math.cos(angle - spread), y: to.y - 7 * Math.sin(angle - spread) };
    const two = { x: endX - 7 * Math.cos(angle + spread), y: to.y - 7 * Math.sin(angle + spread) };
    const arrow = svgElement("path", {
      d: `M ${endX} ${to.y} L ${one.x} ${one.y} L ${two.x} ${two.y} Z`, class: "race-order-arrow",
    });
    svg.append(line, arrow);
  }
  labels.forEach((label, index) => {
    const { x, y } = positions[index]!;
    const group = svgElement("g", { class: "race-order-node", "data-kind": explanation.nodes[index]!.kind });
    const rect = svgElement("rect", { x: x - 66, y: y - 15, width: 132, height: 30, rx: 4 });
    const text = svgElement("text", { "text-anchor": "middle" });
    const separator = label.lastIndexOf(" · ");
    const split = separator < 0 ? label.indexOf(" ") : separator;
    const first = split < 0 ? label : label.slice(0, split);
    const second = split < 0 ? "" : label.slice(split + (separator < 0 ? 1 : 3));
    const heading = svgElement("tspan", { x, y: y - 2 });
    heading.textContent = boundedText(first, 20);
    const subheading = svgElement("tspan", { x, y: y + 10 });
    subheading.textContent = boundedText(second, 20);
    text.append(heading, subheading);
    const title = svgElement("title");
    title.textContent = label;
    group.append(title, rect, text); svg.append(group);
  });
  return svg;
}

export function raceOrderView(
  trace: ValidatedTrace,
  ordering: RaceOrdering | undefined,
  finding: NativeFinding,
  lockSummary?: string,
): HTMLElement {
  const explanation = ordering?.findings.find((item) =>
    item.firstEventId === finding.eventIds[0] && item.secondEventId === finding.eventIds[1]);
  if (!ordering || !explanation) {
    const box = element("div");
    box.className = "race-order-runtime";
    box.append(
      element("p", "Neither access happens-before the other in the recorded happens-before graph (thread create/join, mutex unlock→lock handoffs, barriers, and release→acquire atomics)."),
    );
    if (lockSummary) box.append(element("p", lockSummary));
    return box;
  }
  const figure = element("figure");
  figure.className = "race-order";
  figure.setAttribute("aria-label", "Qualified partial order");
  const labels = explanation.nodes.map((node) => nodeLabel(trace, ordering, explanation, node));
  figure.append(element("figcaption", "Qualified partial order"), diagram(labels, explanation));
  const edges = element("ol");
  for (const edge of explanation.edges) {
    const kind = edge.via.length ? `Qualified thread handoff${edge.via.length > 1 ? ` · ${edge.via.length} steps` : ""}` : "Same-thread order";
    edges.append(element("li", `${labels[edge.from]} → ${labels[edge.to]} · ${kind}`));
  }
  const supporting = element("details");
  supporting.append(element("summary", "Supporting handoffs"), edges);
  figure.append(element("p", "The arrows show qualified order. Neither access is ordered before the other."), supporting);
  return figure;
}
