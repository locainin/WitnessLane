// Draws graph cards, rows and connecting edges
// Retains source evidence and selection targets on each card
// Updates rendered highlights without rebuilding the layout

import { observedRoute, routeRecordedEdges, ROW_HEIGHT, type GraphLayout } from "./layout";
import { type GraphEdge, type GraphNode, type GraphProjection, type GraphSelection,
  type GraphSelectionInput, type ObservedCall } from "../../core/graph";
import { groupObservedCalls } from "../../core/graph/observed";
import { boundedText, svgElement as svg } from "../display";

type Targets = Map<SVGElement, readonly GraphSelection[]>;
type Pin = { control: SVGGElement; head: SVGGElement; id: string; label: string; choose: boolean };
type Lock = { control: SVGGElement; id: string; label: string };
export interface GraphDrawing {
  drawing: SVGSVGElement;
  motion: SVGGElement;
  overlay: SVGGElement;
  select: (id: GraphSelectionInput | null, relatedIds?: readonly GraphSelectionInput[]) => void;
  setPinned: (id: string | null) => void;
  setRoles: (site: string | null, object: string | null) => void;
  hasEvidence: (id: string) => boolean;
  setObservedCalls: (calls: readonly ObservedCall[], deferSelection?: boolean) => void;
  overlayRevision?: () => number;
  observedEdge: (callId: string) => SVGGElement | undefined;
  setRecordedEdges: (edges: readonly GraphEdge[]) => void;
  setExecutionPath: (calls: readonly ObservedCall[], thread: string | null, current: string | null) => void;
  setLocked: (id: string, locked: boolean) => void;
  updateLayout: () => void;
}

function text(x: number, y: number, value: string, className: string, limit = 30): SVGTextElement {
  const node = svg("text", { x, y, class: className });
  node.textContent = boundedText(value, limit);
  const title = svg("title"); title.textContent = boundedText(value, 512); node.append(title);
  return node;
}

function activateOnInput(node: SVGElement, activate: () => void): void {
  node.addEventListener("click", (event) => { event.stopPropagation(); activate(); });
  node.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); activate(); }
  });
}

function selectable(node: SVGElement, evidence: readonly { id: string }[], description: string, select: (selection: GraphSelection) => void,
  targets: Targets, selected?: GraphSelection): void {
  const selection = selected ?? (evidence[0] ? { kind: "source" as const, id: evidence[0].id } : undefined);
  if (!selection) return;
  const choices: GraphSelection[] = [selection, ...evidence.map((entry) => ({ kind: "source" as const, id: entry.id }))];
  targets.set(node, choices.filter((entry, index) => choices.findIndex((item) => item.kind === entry.kind && item.id === entry.id) === index));
  node.dataset["evidenceId"] = selection.id;
  node.setAttribute("role", "button");
  node.setAttribute("tabindex", "0");
  node.setAttribute("aria-label", boundedText(description, 512));
  node.setAttribute("aria-pressed", "false");
  activateOnInput(node, () => select(selection));
}

function marker(id: string, className: string): SVGMarkerElement {
  const item = svg("marker", { id, viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 6, markerHeight: 6, orient: "auto" });
  item.append(svg("path", { d: "M 0 0 L 8 4 L 0 8 z", class: className }));
  return item;
}

function routeLabel(points: GraphLayout["edges"][number]["points"]): { x: number; y: number } {
  let bestStart = points[0]!;
  let bestEnd = points[1]!;
  let bestLength = -1;
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i]!;
    const end = points[i + 1]!;
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    if (length > bestLength) {
      bestLength = length;
      bestStart = start;
      bestEnd = end;
    }
  }
  const horizontal = Math.abs(bestStart.y - bestEnd.y) < 1;
  const verticalShift = bestStart.x >= points[0]!.x ? 22 : -22;
  return {
    x: (bestStart.x + bestEnd.x) / 2 + (horizontal ? 0 : verticalShift),
    y: (bestStart.y + bestEnd.y) / 2 - (horizontal ? 6 : 4),
  };
}

function routePath(points: GraphLayout["edges"][number]["points"]): string {
  return points.map((point, index) => `${index ? "L" : "M"} ${point.x} ${point.y}`).join(" ");
}

function addEdges(drawing: SVGElement, edges: readonly GraphEdge[], routes: GraphLayout["edges"],
  select: (selection: GraphSelection) => void, targets: Targets, names: ReadonlyMap<string, string>,
  sourceArrowId: string): void {
  const byId = new Map(edges.map((edge) => [edge.id, edge]));
  for (const route of routes) {
    const edge = byId.get(route.id);
    if (!edge || route.points.length < 2) continue;
    const path = routePath(route.points);
    const group = svg("g", { class: `graph-edge edge-${edge.kind} status-${edge.status}`, "data-edge-id": edge.id });
    const from = boundedText(names.get(edge.from.nodeId) ?? edge.from.nodeId, 80);
    const to = boundedText(names.get(edge.to.nodeId) ?? edge.to.nodeId, 80);
    selectable(group, edge.evidence, `${boundedText(edge.label, 80)} · ${from} to ${to} · ${edge.status}${edge.buildUnconfirmed ? " · build unconfirmed" : ""} · ${edge.id}`,
      select, targets, edge.selection);
    const visible = svg("path", { d: path, class: "edge-line" });
    if (edge.kind !== "symbol" && edge.kind !== "site") visible.setAttribute("marker-end", `url(#${sourceArrowId})`);
    group.append(visible, svg("path", { d: path, class: "edge-hit" }));
    if (edge.buildUnconfirmed) {
      const point = routeLabel(route.points);
      const label = text(point.x, point.y, "Build unconfirmed", "edge-build-unconfirmed");
      label.setAttribute("aria-hidden", "true"); label.querySelector("title")?.remove(); group.append(label);
    }
    drawing.append(group);
  }
}

const PIN_ICON = "M5 2h6M6 2v4L4 9v1h8V9l-2-3V2M8 10v4";
const OPEN_LOCK_ICON = "M5 7V5a3 3 0 0 1 5.8-1M4 7h8v7H4zM8 10v1";
const CLOSED_LOCK_ICON = "M5 7V5a3 3 0 0 1 6 0v2M4 7h8v7H4zM8 10v1";

function actionControl(box: GraphLayout["nodes"][number], width: number, offset: number,
  className: string, label: string, icon: string, activate: () => void): SVGGElement {
  const name = boundedText(label, 512);
  const control = svg("g", { class: `pin-control ${className}`, role: "button", tabindex: 0,
    "aria-label": name, "aria-pressed": "false" });
  const title = svg("title"); title.textContent = name;
  // Keep the original target width while the visible icon stays compact
  const x = box.x + box.width - offset, y = box.y + 40;
  control.append(title, svg("rect", { x, y, width, height: 22, rx: 4, class: "action-hit" }),
    svg("rect", { x: x + width - 26, y, width: 26, height: 22, rx: 4, class: "action-face" }),
    svg("path", { d: icon, transform: `translate(${x + width - 21} ${y + 3})`, class: "action-icon", "aria-hidden": "true" }));
  activateOnInput(control, activate);
  return control;
}

function nodeTitles(node: GraphNode, box: GraphLayout["nodes"][number]): SVGTextElement[] {
  const value = boundedText(node.label, 512);
  const characters = Array.from(value);
  const wrapped = characters.length > 25;
  const title = svg("text", { x: box.x + 12, class: `node-title${wrapped ? " wrapped" : ""}` });
  const wide = /\P{ASCII}/u.test(value);
  if (characters.length <= 18 && !wide) title.classList.add("short");
  const tooltip = svg("title"); tooltip.textContent = value; title.append(tooltip);
  // A second line exposes more of long names without expanding the graph
  const lines = wrapped ? [characters.slice(0, 25).join(""), boundedText(characters.slice(25).join(""), 25)] : [value];
  for (const [index, line] of lines.entries()) {
    const span = svg("tspan", { x: box.x + 12, y: box.y + (wrapped ? 16 + index * 14 : 23) });
    span.textContent = line; title.append(span);
  }
  // Leave room for the language badge, including for double-width glyphs
  const summary = text(box.x + 12, box.y + 27, value, "node-summary", wide ? 8 : 14);
  summary.setAttribute("aria-hidden", "true");
  return [title, summary];
}

type NodeDrawing = { select: (selection: GraphSelection) => void; targets: Targets; pins: Pin[]; locks: Lock[]; choosePinIds: ReadonlySet<string>;
  onLock: (id: string) => void; onPin?: (id: string) => void };

function pinName(label: string, choose: boolean, active: boolean): string {
  return boundedText(`${active ? "Unpin" : choose ? "Choose pin for" : "Pin"} ${label}`, 512);
}

function addRows(card: SVGGElement, node: GraphNode, box: GraphLayout["nodes"][number], options: NodeDrawing): void {
  const rows = new Map(box.rows.map((row) => [row.id, row]));
  for (const row of node.rows) {
    const point = rows.get(row.id);
    if (!point) continue;
    const port = svg("g", { class: "graph-port" });
    selectable(port, row.evidence, `${node.label}${node.selection ? ` · ${node.selection.id}` : ""}: ${row.label}`,
      options.select, options.targets, node.selection);
    // Keep the hit area and focus highlight inside the card, clear of the connectors
    const top = point.y - ROW_HEIGHT / 2;
    port.append(svg("line", { x1: box.x, x2: box.x + box.width, y1: top, y2: top, class: "row-rule" }));
    port.append(svg("rect", { x: box.x + 5, y: top + 2, width: box.width - 10, height: ROW_HEIGHT - 4, rx: 4 }));
    port.append(svg("circle", { cx: box.x, cy: point.y, r: 4, class: "row-dot" }));
    port.append(svg("circle", { cx: box.x + box.width, cy: point.y, r: 4, class: "row-dot" }));
    port.append(text(box.x + 12, point.y + 5, row.label, "node-row", 33));
    card.append(port);
  }
}

function addCardControls(card: SVGGElement, head: SVGGElement, node: GraphNode, box: GraphLayout["nodes"][number], options: NodeDrawing): void {
  const { onPin } = options;
  const pinnable = onPin && node.pinnable !== false && (node.kind === "callable" || node.kind === "resource") && node.evidence[0];
  if (pinnable) {
    const id = node.selection?.id ?? pinnable.id;
    const label = node.selection ? `${node.label} · ${node.selection.id}` : node.label;
    const choose = options.choosePinIds.has(id);
    const control = actionControl(box, 42, 52, "focus-pin", pinName(label, choose, false), PIN_ICON, () => onPin(id));
    options.pins.push({ control, head, id, label, choose });
    card.append(control);
  }
  const control = actionControl(box, 78, pinnable ? 138 : 88, "position-lock", `Fix position of ${node.label}`,
    OPEN_LOCK_ICON, () => options.onLock(node.id));
  options.locks.push({ control, id: node.id, label: node.label });
  card.append(control);
}

function nodeHead(node: GraphNode, box: GraphLayout["nodes"][number], options: NodeDrawing): SVGGElement {
  const head = svg("g", { class: "node-select" });
  selectable(head, node.evidence, `${node.kind}: ${node.label}${node.selection ? ` · ${node.selection.id}` : ""}${node.buildUnconfirmed ? " · build unconfirmed" : ""}`,
    options.select, options.targets, node.selection);
  if (!node.evidence.length && !node.selection) {
    head.setAttribute("tabindex", "0"); head.setAttribute("role", "group");
    head.setAttribute("aria-label", `${node.kind}: ${node.label}`);
  }
  head.setAttribute("aria-description", "Use arrow keys to move the card. Fix its position to keep it in place.");
  head.append(svg("rect", { x: box.x, y: box.y, width: box.width, height: box.height, rx: 5, class: "node-box" }));
  head.append(svg("rect", { x: box.x - 4, y: box.y - 4, width: box.width + 8, height: box.height + 8, rx: 8, class: "node-pin-outline" }));
  head.append(svg("rect", { x: box.x, y: box.y, width: box.width, height: 35, rx: 5, class: "node-heading" }));
  if (node.language) head.append(svg("rect", { x: box.x, y: box.y, width: box.width, height: 4, class: `language-strip strip-${node.language}` }));
  head.append(...nodeTitles(node, box));
  if (node.language) head.append(text(box.x + box.width - 45, box.y + 23, node.language === "c" ? "C" : "Rust", `language-badge badge-${node.language}`));
  return head;
}

function addNode(drawing: SVGSVGElement, node: GraphNode, box: GraphLayout["nodes"][number], options: NodeDrawing): void {
  const card = svg("g", { class: `graph-node node-${node.kind}`, "data-node-id": node.id });
  const head = nodeHead(node, box, options);
  card.append(head);
  const detail = node.displayDetail ?? node.detail;
  const compact = detail?.replace(/^(?:Callable|Resource) · (line \d+)$/, "$1");
  if (compact) card.append(text(box.x + 12, box.y + 55, compact, "node-detail", options.onPin ? 14 : 20));
  addRows(card, node, box, options);
  addCardControls(card, head, node, box, options);
  if (node.buildUnconfirmed) {
    const label = text(box.x + 8, box.y + box.height + 16, "Build unconfirmed", "node-build-unconfirmed");
    label.setAttribute("aria-hidden", "true"); label.querySelector("title")?.remove(); card.append(label);
  }
  drawing.append(card);
}

function addNodes(drawing: SVGSVGElement, projection: GraphProjection, layout: GraphLayout, options: NodeDrawing): void {
  const locations = new Map(layout.nodes.map((node) => [node.id, node]));
  for (const node of projection.nodes) {
    const box = locations.get(node.id);
    if (box) addNode(drawing, node, box, options);
  }
  if (!projection.nodes.length) drawing.append(text(28, 48, "No source relationships in this view", "node-detail"));
}

function addObserved(overlay: SVGGElement, groups: ReadonlyMap<string, readonly ObservedCall[]>, layout: GraphLayout,
  choose: (calls: readonly ObservedCall[], trigger: SVGElement) => void, targets: Targets, names: ReadonlyMap<string, string>,
  callEdges: Map<string, SVGGElement>, observedArrowId: string): void {
  const locations = new Map(layout.nodes.map((node) => [node.id, node]));
  for (const [key, calls] of groups) {
    const call = calls[0]!;
    const geometry = observedRoute(call, locations);
    if (!geometry) continue;
    const group = svg("g", { class: "graph-edge edge-recorded-call", "data-call-id": call.callId, "data-event-id": call.eventId,
      "data-group-key": key, "data-count": calls.length, "data-from-node-id": call.fromNodeId, "data-to-node-id": call.toNodeId });
    const from = boundedText(names.get(call.fromNodeId) ?? call.fromNodeId, 80);
    const to = boundedText(names.get(call.toNodeId) ?? call.toNodeId, 80);
    const count = `${calls.length} recorded scope ${calls.length === 1 ? "entry" : "entries"}`;
    selectable(group, [], `${count} · ${from} to ${to} · event ${call.eventId}`, () => choose(calls, group), targets,
      { kind: "event", id: call.eventId });
    targets.set(group, calls.map((entry) => ({ kind: "event", id: entry.eventId })));
    if (calls.length > 1) group.setAttribute("aria-haspopup", "dialog");
    for (const entry of calls) callEdges.set(entry.callId, group);
    const path = routePath(geometry.points);
    group.append(svg("path", { d: path, class: "edge-line", "marker-end": `url(#${observedArrowId})` }), svg("path", { d: path, class: "edge-hit" }));
    const label = text(geometry.label.x, geometry.label.y, "", "recorded-thread-label");
    group.append(label); overlay.append(group);
  }
}

function clearOverlay(overlay: SVGGElement, targets: Targets): void {
  for (const item of overlay.querySelectorAll<SVGGElement>(":scope > g")) targets.delete(item);
  overlay.replaceChildren();
}

function focusedOverlayItem(overlay: SVGGElement, key: "groupKey" | "edgeId"): string | null {
  const active = document.activeElement;
  return active instanceof SVGElement && active.parentNode === overlay ? active.dataset[key] ?? null : null;
}

function restoreOverlayFocus(overlay: SVGGElement, key: "groupKey" | "edgeId", id: string | null): void {
  if (id === null) return;
  const replacement = [...overlay.querySelectorAll<SVGGElement>(":scope > g")].find((item) => item.dataset[key] === id);
  // An edge that left the replay prefix returns focus to its graph canvas
  (replacement ?? overlay.closest<HTMLElement>(".graph-viewport"))?.focus({ preventScroll: true });
}

function resourceRole(node: GraphNode, siteId: string | null, objectId: string | null): string | null {
  if (node.kind !== "resource") return null;
  const site = !!siteId && node.evidence.some((entry) => entry.id === siteId);
  const object = !!objectId && node.evidence.some((entry) => entry.id === objectId);
  if (site && object) return "Site / observed object";
  if (site) return "Site resource";
  return object ? "Observed object" : null;
}

function setRoles(drawing: SVGSVGElement, projection: GraphProjection, layout: GraphLayout, siteId: string | null, objectId: string | null): void {
  // A site resource and an observed object can be different cards
  for (const label of drawing.querySelectorAll(".node-role")) label.remove();
  const cards = new Map([...drawing.querySelectorAll<SVGGElement>(".graph-node")].map((card) => [card.dataset["nodeId"], card]));
  const boxes = new Map(layout.nodes.map((box) => [box.id, box]));
  for (const node of projection.nodes) {
    const role = resourceRole(node, siteId, objectId);
    const box = boxes.get(node.id);
    const card = cards.get(node.id);
    if (role && box && card) {
      const label = text(box.x + 8, box.y + box.height + 16, role, "node-role");
      label.querySelector("title")?.remove();
      card.append(label);
    }
  }
}

function applySelection(targets: Targets, id: GraphSelectionInput | null, relatedIds: readonly GraphSelectionInput[]): void {
  const anyIds = new Set<string>();
  const typed = new Set<string>();
  const add = (selection: GraphSelectionInput | null) => {
    if (typeof selection === "string") anyIds.add(selection);
    else if (selection !== null) typed.add(`${selection.kind}:${selection.id}`);
  };
  add(id);
  for (const related of relatedIds) add(related);
  const hasAny = anyIds.size > 0 || typed.size > 0;
  for (const [item, evidence] of targets) {
    const selected = hasAny && evidence.some((target) => anyIds.has(target.id) || typed.has(`${target.kind}:${target.id}`));
    item.setAttribute("aria-pressed", String(selected));
    item.classList.toggle("selected", selected);
  }
}

function setPins(pins: readonly Pin[], id: string | null): void {
  for (const pin of pins) {
    const active = id === pin.id;
    pin.head.classList.toggle("pinned", active);
    pin.control.setAttribute("aria-pressed", String(active));
    const name = pinName(pin.label, pin.choose, active);
    pin.control.setAttribute("aria-label", name);
    pin.control.querySelector("title")!.textContent = name;
  }
}

function setLock(locks: readonly Lock[], id: string, locked: boolean): void {
  const lock = locks.find((entry) => entry.id === id);
  if (!lock) return;
  lock.control.setAttribute("aria-pressed", String(locked));
  const name = boundedText(`${locked ? "Release" : "Fix"} position of ${lock.label}`, 512);
  lock.control.setAttribute("aria-label", name);
  lock.control.querySelector("title")!.textContent = name;
  lock.control.querySelector(".action-icon")!.setAttribute("d", locked ? CLOSED_LOCK_ICON : OPEN_LOCK_ICON);
}

function moveCards(drawing: SVGSVGElement, boxes: Map<string, GraphLayout["nodes"][number]>,
  original: ReadonlyMap<string, { x: number; y: number }>): void {
  // Card transforms retain focus and selection while the ports move
  for (const card of drawing.querySelectorAll<SVGGElement>(".graph-node")) {
    const box = boxes.get(card.dataset["nodeId"] ?? ""), start = original.get(card.dataset["nodeId"] ?? "");
    if (box && start) card.setAttribute("transform", `translate(${box.x - start.x} ${box.y - start.y})`);
  }
}

function moveEdgePaths(drawing: SVGSVGElement, layout: GraphLayout, recorded: readonly GraphEdge[]): void {
  const routes = new Map([...layout.edges, ...routeRecordedEdges(recorded, layout)].map((edge) => [edge.id, edge.points]));
  for (const edge of drawing.querySelectorAll<SVGGElement>(".graph-edge[data-edge-id]")) {
    const route = routes.get(edge.dataset["edgeId"] ?? "");
    if (!route) continue;
    const pathData = routePath(route);
    for (const path of edge.querySelectorAll("path")) path.setAttribute("d", pathData);
    const point = routeLabel(route);
    for (const label of edge.querySelectorAll(".edge-build-unconfirmed")) {
      label.setAttribute("x", String(point.x)); label.setAttribute("y", String(point.y));
    }
  }
}

function moveObservedPaths(overlay: SVGGElement, boxes: Map<string, GraphLayout["nodes"][number]>,
  groups: ReadonlyMap<string, readonly ObservedCall[]>): void {
  // Move recorded paths in place so their thread labels remain intact
  for (const edge of overlay.querySelectorAll<SVGGElement>(".edge-recorded-call")) {
    const call = groups.get(edge.dataset["groupKey"] ?? "")?.[0];
    const geometry = call && observedRoute(call, boxes);
    if (!geometry) continue;
    const pathData = routePath(geometry.points);
    for (const path of edge.querySelectorAll("path")) path.setAttribute("d", pathData);
    const label = edge.querySelector(".recorded-thread-label");
    if (label) { label.setAttribute("x", String(geometry.label.x)); label.setAttribute("y", String(geometry.label.y)); }
  }
}

export function createGraphDrawing(projection: GraphProjection, layout: GraphLayout, onSelect: (selection: GraphSelection) => void,
  onPin: ((id: string) => void) | undefined, onLock: (id: string) => void,
  onObserved: (calls: readonly ObservedCall[], trigger: SVGElement) => void, markerPrefix = "",
  choosePinIds: ReadonlySet<string> = new Set()): GraphDrawing {
  const drawing = svg("svg", { viewBox: `0 0 ${layout.width} ${layout.height}`, "aria-label": "Source relationship graph" });
  const sourceArrowId = `${markerPrefix}source-arrow`;
  const observedArrowId = `${markerPrefix}observed-call-arrow`;
  const defs = svg("defs");
  defs.append(marker(sourceArrowId, "source-arrow"), marker(observedArrowId, "recorded-arrow"));
  drawing.append(defs);
  const targets: Targets = new Map();
  const pins: Pin[] = [];
  const locks: Lock[] = [];
  const original = new Map(layout.nodes.map((box) => [box.id, { x: box.x, y: box.y }]));
  const names = new Map(projection.nodes.map((node) => [node.id, node.label]));
  const baseLayout = { ...layout, nodes: layout.nodes };
  let observed = new Map<string, ObservedCall[]>();
  const callEdges = new Map<string, SVGGElement>();
  let recorded: readonly GraphEdge[] = [];
  let selectedId: GraphSelectionInput | null = null;
  let selectedRelated: readonly GraphSelectionInput[] = [];
  // The edge layer remains below cards and their row ports
  addEdges(drawing, projection.edges, layout.edges, onSelect, targets, names, sourceArrowId);
  const overlay = svg("g", { class: "recorded-call-overlay" });
  const recordedOverlay = svg("g", { class: "recorded-edge-overlay" });
  drawing.append(overlay, recordedOverlay);
  addNodes(drawing, projection, layout, { select: onSelect, targets, pins, locks, onLock, choosePinIds, ...(onPin ? { onPin } : {}) });
  const heads = new Map([...drawing.querySelectorAll<SVGGElement>(".graph-node")]
    .map((card) => [card.dataset["nodeId"], card.querySelector<SVGGElement>(".node-select")]));
  const motion = svg("g", { class: "graph-motion", "aria-hidden": "true" });
  drawing.append(motion);
  let observedRevision = 0;
  const select = (id: GraphSelectionInput | null, relatedIds: readonly GraphSelectionInput[] = []) => {
    selectedId = id; selectedRelated = relatedIds;
    applySelection(targets, id, relatedIds);
  };
  const setObservedCalls = (calls: readonly ObservedCall[], deferSelection = false) => {
    const focused = focusedOverlayItem(overlay, "groupKey");
    clearOverlay(overlay, targets); callEdges.clear(); observed = groupObservedCalls(calls);
    addObserved(overlay, observed, layout, onObserved, targets, names, callEdges, observedArrowId);
    observedRevision++;
    if (!deferSelection) select(selectedId, selectedRelated);
    restoreOverlayFocus(overlay, "groupKey", focused);
  };
  const setRecordedEdges = (edges: readonly GraphEdge[]) => {
    const focused = focusedOverlayItem(recordedOverlay, "edgeId");
    clearOverlay(recordedOverlay, targets); recorded = edges;
    addEdges(recordedOverlay, edges, routeRecordedEdges(edges, layout), onSelect, targets, names, sourceArrowId);
    select(selectedId, selectedRelated);
    restoreOverlayFocus(recordedOverlay, "edgeId", focused);
  };
  const setExecutionPath = (calls: readonly ObservedCall[], thread: string | null, current: string | null) => {
    // A grouped edge can represent other invocations as well as this path
    for (const edge of overlay.querySelectorAll<SVGGElement>(".execution-path")) {
      edge.classList.remove("execution-path"); edge.removeAttribute("aria-description");
      const count = Number(edge.dataset["count"]);
      const label = edge.querySelector(".recorded-thread-label");
      if (count > 1 && label) label.textContent = `×${count}`;
    }
    for (const head of heads.values()) {
      head?.classList.remove("path-node", "current-call"); head?.removeAttribute("aria-current");
    }
    for (const call of calls) {
      const edge = callEdges.get(call.callId);
      if (!edge) continue;
      edge.classList.add("execution-path");
      edge.setAttribute("aria-description", `Includes a recorded scope on the selected path${thread ? ` for ${thread}` : ""}`);
      const count = Number(edge.dataset["count"]);
      const label = edge.querySelector(".recorded-thread-label");
      if (thread && count > 1 && label) label.textContent = `${thread} path · ${count} total`;
      heads.get(call.fromNodeId)?.classList.add("path-node");
      heads.get(call.toNodeId)?.classList.add("path-node");
    }
    const currentHead = current ? heads.get(current) : null;
    if (currentHead) { currentHead.classList.add("current-call"); currentHead.setAttribute("aria-current", "true"); }
  };
  const updateLayout = () => {
    const boxes = new Map(layout.nodes.map((box) => [box.id, box]));
    moveCards(drawing, boxes, original);
    moveEdgePaths(drawing, layout, recorded);
    moveObservedPaths(overlay, boxes, observed);
  };
  return { drawing, motion, overlay, select, setPinned: (id) => setPins(pins, id), setLocked: (id, locked) => setLock(locks, id, locked), updateLayout,
    setRoles: (site: string | null, object: string | null) => setRoles(drawing, projection, baseLayout, site, object),
    hasEvidence: (id: string) => [...targets.values()].some((evidence) => evidence.some((target) => target.id === id)),
    observedEdge: (id) => callEdges.get(id),
    setObservedCalls, overlayRevision: () => observedRevision, setRecordedEdges, setExecutionPath };
}
