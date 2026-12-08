// Renders an interactive bipartite wait-for cycle diagram for mutex deadlocks
// Pairs a clockwise Thread -> Mutex -> Thread SVG graph with per-thread source cards

import type { NativeFinding } from "../../../core/review/check-registry";
import type { ValidatedTrace } from "../../../core/trace";
import type { NativeWaitCycle, NativeWaitEdge } from "../../../core/wait/native/analysis";
import { boundedText, element, svgElement } from "../../display";
import { action } from "../../event-display";
import {
  appendArrowMarkers, clipPointToRect, drawMutexCurveEdge, drawMutexNodeBox, extractLockName, formatHexAddress,
  formatLockMode, siteLineLabel, threadClassForNativeId, uniqueThreadMap,
} from "./lock-label";

interface CycleNodePosition {
  readonly x: number;
  readonly y: number;
  readonly halfW: number;
  readonly halfH: number;
}

interface LockInfo {
  readonly lockId: string;
  readonly name: string;
  readonly mode: string;
  readonly address: string;
  readonly edge: NativeWaitEdge;
}

interface ThreadCardModel {
  readonly tid: number;
  readonly shortName: string;
  readonly colorClass: string;
  readonly heldLock: LockInfo | null;
  readonly waitedLock: LockInfo | null;
  readonly operations: Array<{
    readonly edgeIndex: number;
    readonly role: "request" | "acquisition";
    readonly label: string;
    readonly lockName: string;
    readonly siteId: string;
  }>;
}

function buildCycleModels(trace: ValidatedTrace, cycle: NativeWaitCycle): {
  readonly locks: readonly LockInfo[];
  readonly threads: readonly ThreadCardModel[];
  readonly threadIndexByTid: ReadonlyMap<number, number>;
} {
  const threadIds = uniqueThreadMap(trace);
  const locks: LockInfo[] = cycle.edges.map((edge) => ({
    lockId: edge.lockId,
    name: extractLockName(trace, [edge.requestSite, edge.acquisitionSite, edge.modeSite], edge.lockId, edge.mode),
    mode: formatLockMode(edge.mode),
    address: formatHexAddress(edge.address),
    edge,
  }));

  const order: number[] = [];
  const seen = new Set<number>();
  for (const edge of cycle.edges) {
    for (const tid of [edge.waiterTid, edge.ownerTid]) {
      if (!seen.has(tid)) { seen.add(tid); order.push(tid); }
    }
  }
  const threadIndexByTid = new Map(order.map((tid, index) => [tid, index]));
  const heldByTid = new Map<number, LockInfo>();
  const waitedByTid = new Map<number, LockInfo>();
  const opsByTid = new Map<number, ThreadCardModel["operations"]>();
  for (const tid of order) opsByTid.set(tid, []);

  cycle.edges.forEach((edge, edgeIndex) => {
    const lock = locks[edgeIndex]!;
    const isJoin = edge.mode === "thread-join";
    if (!isJoin) heldByTid.set(edge.ownerTid, lock);
    waitedByTid.set(edge.waiterTid, lock);
    opsByTid.get(edge.waiterTid)!.push({
      edgeIndex, role: "request", label: isJoin ? "Pending thread join" : "Pending mutex request", lockName: lock.name, siteId: edge.requestSite,
    });
    opsByTid.get(edge.ownerTid)!.push({
      edgeIndex, role: "acquisition", label: isJoin ? "Joined worker thread" : "Last recorded acquisition", lockName: lock.name, siteId: edge.acquisitionSite,
    });
  });

  const threads: ThreadCardModel[] = order.map((tid, index) => ({
    tid,
    shortName: `T${index + 1}`,
    colorClass: threadClassForNativeId(trace, threadIds, tid),
    heldLock: heldByTid.get(tid) ?? null,
    waitedLock: waitedByTid.get(tid) ?? null,
    operations: opsByTid.get(tid)!,
  }));
  return { locks, threads, threadIndexByTid };
}

function addArrowMarkers(svg: SVGSVGElement, idPrefix: string): { waitMarker: string; holdMarker: string } {
  const waitMarker = `${idPrefix}-wait-arrow`;
  const holdMarker = `${idPrefix}-hold-arrow`;
  appendArrowMarkers(svg, [[waitMarker, "mutex-arrow-wait"], [holdMarker, "mutex-arrow-hold"]]);
  return { waitMarker, holdMarker };
}

function drawCurvedEdge(
  edgeLayer: SVGElement,
  labelLayer: SVGElement,
  from: CycleNodePosition,
  to: CycleNodePosition,
  cx: number,
  cy: number,
  options: {
    readonly kind: "wait" | "hold";
    readonly markerId: string;
    readonly label: string;
    readonly ariaLabel: string;
    readonly edgeKey: string;
    readonly onSelect: () => void;
  },
): { readonly line: SVGElement; readonly label: SVGElement } {
  const start = clipPointToRect(from.x, from.y, from.halfW, from.halfH, cx, cy, 4);
  const end = clipPointToRect(to.x, to.y, to.halfW, to.halfH, cx, cy, 8);
  return drawMutexCurveEdge(edgeLayer, labelLayer, {
    ...options, x1: start.x, y1: start.y, cx, cy, x2: end.x, y2: end.y,
  });
}

function drawThreadNode(
  parent: SVGElement,
  pos: CycleNodePosition,
  thread: ThreadCardModel,
  onSelect: () => void,
): SVGElement {
  const fullTitle = `${thread.shortName} · Thread ${thread.tid}`;
  const subtitle = thread.heldLock && thread.waitedLock && thread.heldLock.lockId === thread.waitedLock.lockId
    ? `Blocked on own ${boundedText(thread.heldLock.name, 16)}`
    : thread.heldLock
      ? `Blocked · holds ${boundedText(thread.heldLock.name, 14)}`
      : thread.waitedLock
        ? `Blocked on ${boundedText(thread.waitedLock.name, 16)}`
        : "Blocked in wait cycle";
  return drawMutexNodeBox(parent, {
    cx: pos.x, cy: pos.y, halfW: pos.halfW, halfH: pos.halfH,
    cls: `mutex-thread-node ${thread.colorClass}`, attrs: { "data-tid": String(thread.tid) },
    rx: 9, decoration: "bar", title: boundedText(fullTitle, 22), subtitle,
    tooltip: `${fullTitle} · ${subtitle}`, ariaLabel: `Select ${thread.shortName} Thread ${thread.tid}`, onSelect,
  });
}

function drawMutexNode(
  parent: SVGElement,
  pos: CycleNodePosition,
  lock: LockInfo,
  onSelect: () => void,
): SVGElement {
  const isJoin = lock.edge.mode === "thread-join";
  return drawMutexNodeBox(parent, {
    cx: pos.x, cy: pos.y, halfW: pos.halfW, halfH: pos.halfH,
    cls: "mutex-lock-node", attrs: { "data-lock-id": lock.lockId },
    rx: 14, decoration: isJoin ? "none" : "padlock",
    title: boundedText(lock.name, 18),
    subtitle: isJoin ? `Join · Thread ${lock.edge.ownerTid}` : `#${lock.lockId} · ${boundedText(lock.mode, 16)}`,
    tooltip: isJoin ? `${lock.name} · Thread ${lock.edge.ownerTid}` : `${lock.name} · #${lock.lockId} · ${lock.mode}`,
    ariaLabel: isJoin ? `Inspect thread join on Thread ${lock.edge.ownerTid}` : `Inspect mutex ${lock.name} (${lock.mode})`,
    onSelect,
  });
}

let svgInstanceCounter = 0;

export function waitCycleFindingView(
  trace: ValidatedTrace,
  finding: NativeFinding,
  cycle: NativeWaitCycle,
  selectSite: (id: string) => void,
  onSelectEdge?: (index: number) => void,
): HTMLElement {
  const { locks, threads, threadIndexByTid } = buildCycleModels(trace, cycle);
  const count = cycle.edges.length;
  const selfDeadlock = count === 1 && cycle.edges[0]!.waiterTid === cycle.edges[0]!.ownerTid;
  const panel = element("section");
  panel.className = "mutex-finding-view";
  panel.setAttribute("aria-label", finding.qualification
    ? "Mutex wait cycle diagnostic · process-unproved" : "Mutex wait cycle finding");

  const header = element("div");
  header.className = "mutex-finding-header";
  const heading = element("h2", `${finding.title}${finding.qualification ? " · process-unproved" : ""}`);
  const joinCount = cycle.edges.filter((edge) => edge.mode === "thread-join").length;
  const mutexCount = locks.length - joinCount;
  const resourceSummary = joinCount
    ? `${mutexCount} ${mutexCount === 1 ? "mutex" : "mutexes"} · ${joinCount} ${joinCount === 1 ? "join" : "joins"}`
    : `${locks.length} ${locks.length === 1 ? "mutex" : "mutexes"}`;
  const summary = element("span", selfDeadlock
    ? "Self-deadlock · 1 thread · 1 mutex · Stopped mutex snapshot"
    : `${threads.length}-thread cycle · ${resourceSummary} · Stopped mutex snapshot`);
  summary.className = "mutex-finding-badge";
  header.append(heading, summary);
  panel.append(header);

  if (count === 0) {
    const empty = element("p", "Stopped mutex snapshot contains no wait relationships.");
    empty.className = "mutex-finding-note";
    panel.append(empty);
    return panel;
  }

  const figure = element("figure");
  figure.className = "mutex-cycle-diagram";
  const markerPrefix = `wl-cycle-${++svgInstanceCounter}`;

  const interactiveEdges = new Map<string, readonly SVGElement[]>();
  const actionButtons = new Map<string, HTMLButtonElement>();

  const highlight = (edgeKey: string, edgeIndex: number, siteId: string) => {
    for (const [key, nodes] of interactiveEdges) {
      for (const node of nodes) node.toggleAttribute("data-active", key === edgeKey);
    }
    for (const [key, button] of actionButtons) {
      if (key === edgeKey) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    }
    onSelectEdge?.(edgeIndex);
    selectSite(siteId);
  };

  const extra = Math.max(0, count - 4);
  const width = selfDeadlock ? 620 : count === 2 ? 740 : count <= 3 ? 820 : 880 + extra * 110;
  const height = selfDeadlock ? 205 : count === 2 ? 320 : count <= 3 ? 440 : 500 + extra * 85;
  const svg = svgElement("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "group",
    "aria-label": selfDeadlock
      ? `Deadlock cycle: Thread ${threads[0]!.tid} holds and waits on ${locks[0]!.name}`
      : `Deadlock cycle across ${threads.length} threads and ${resourceSummary}`,
  });
  const { waitMarker, holdMarker } = addArrowMarkers(svg, markerPrefix);
  const edgeLayer = svgElement("g", { class: "mutex-edge-layer" });
  const nodeLayer = svgElement("g", { class: "mutex-node-layer" });
  const labelLayer = svgElement("g", { class: "mutex-label-layer" });
  svg.append(edgeLayer, nodeLayer, labelLayer);

  if (selfDeadlock) {
    const threadPos: CycleNodePosition = { x: 145, y: 102, halfW: 96, halfH: 30 };
    const lockPos: CycleNodePosition = { x: 475, y: 102, halfW: 96, halfH: 30 };
    const thread = threads[0]!;
    const lock = locks[0]!;
    const acq = siteLineLabel(trace, lock.edge.acquisitionSite);
    const req = siteLineLabel(trace, lock.edge.requestSite);
    const hold = drawCurvedEdge(edgeLayer, labelLayer, lockPos, threadPos, 310, 22, {
      kind: "hold", markerId: holdMarker, label: `held by · ${acq.short}`,
      ariaLabel: `${lock.name} held by Thread ${thread.tid} at ${acq.full}`,
      edgeKey: "0:acquisition", onSelect: () => highlight("0:acquisition", 0, lock.edge.acquisitionSite),
    });
    interactiveEdges.set("0:acquisition", [hold.line, hold.label]);
    const wait = drawCurvedEdge(edgeLayer, labelLayer, threadPos, lockPos, 310, 182, {
      kind: "wait", markerId: waitMarker, label: `blocked on · ${req.short}`,
      ariaLabel: `Thread ${thread.tid} blocked on ${lock.name} at ${req.full}`,
      edgeKey: "0:request", onSelect: () => highlight("0:request", 0, lock.edge.requestSite),
    });
    interactiveEdges.set("0:request", [wait.line, wait.label]);
    const center = svgElement("text", { x: 310, y: 106, "text-anchor": "middle", class: "mutex-cycle-center" });
    center.textContent = "SELF-DEADLOCK";
    nodeLayer.append(center);
    drawThreadNode(nodeLayer, threadPos, thread, () => highlight("0:request", 0, lock.edge.requestSite));
    drawMutexNode(nodeLayer, lockPos, lock, () => highlight("0:request", 0, lock.edge.requestSite));
  } else {
    const centerX = width / 2;
    const centerY = height / 2;
    const rx = count === 2 ? 258 : count === 3 ? 296 : 326 + extra * 55;
    const ry = count === 2 ? 114 : count === 3 ? 170 : 198 + extra * 42;
    const nodeW = count <= 3 ? 90 : 82;
    const nodeH = 27;
    const total = count * 2;
    const threadPos = new Map<number, CycleNodePosition>();
    const lockPos: CycleNodePosition[] = [];

    for (let i = 0; i < count; i++) {
      const edge = cycle.edges[i]!;
      const threadAngle = -Math.PI / 2 + (2 * Math.PI * (2 * i)) / total;
      const lockAngle = -Math.PI / 2 + (2 * Math.PI * (2 * i + 1)) / total;
      if (!threadPos.has(edge.waiterTid)) {
        threadPos.set(edge.waiterTid, {
          x: centerX + rx * Math.cos(threadAngle),
          y: centerY + ry * Math.sin(threadAngle),
          halfW: nodeW,
          halfH: nodeH,
        });
      }
      lockPos.push({
        x: centerX + rx * Math.cos(lockAngle),
        y: centerY + ry * Math.sin(lockAngle),
        halfW: nodeW,
        halfH: nodeH,
      });
    }

    const centerBadge = svgElement("g", { class: "mutex-cycle-hub", "aria-hidden": "true" });
    centerBadge.append(svgElement("circle", { cx: centerX, cy: centerY, r: 44, class: "mutex-cycle-hub-ring" }));
    const hubTop = svgElement("text", { x: centerX, y: centerY - 3, "text-anchor": "middle", class: "mutex-cycle-center" });
    hubTop.textContent = "WAIT CYCLE";
    const hubSub = svgElement("text", { x: centerX, y: centerY + 13, "text-anchor": "middle", class: "mutex-cycle-center-sub" });
    hubSub.textContent = `${count} blocked`;
    centerBadge.append(hubTop, hubSub);
    nodeLayer.append(centerBadge);

    const bowControl = (a: CycleNodePosition, b: CycleNodePosition, push: number) => {
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const vx = mx - centerX;
      const vy = my - centerY;
      const len = Math.hypot(vx, vy) || 1;
      return { cx: mx + (vx / len) * push, cy: my + (vy / len) * push };
    };

    cycle.edges.forEach((edge, i) => {
      const lock = locks[i]!;
      const waiter = threadPos.get(edge.waiterTid);
      const owner = threadPos.get(edge.ownerTid);
      const mutex = lockPos[i]!;
      if (!waiter || !owner) return;
      const req = siteLineLabel(trace, edge.requestSite);
      const acq = siteLineLabel(trace, edge.acquisitionSite);
      const waiterShort = threads[threadIndexByTid.get(edge.waiterTid) ?? 0]?.shortName ?? `T${i + 1}`;
      const ownerShort = threads[threadIndexByTid.get(edge.ownerTid) ?? 0]?.shortName ?? `T${(i + 1) % count + 1}`;

      const isJoin = edge.mode === "thread-join";
      const waitCtrl = bowControl(waiter, mutex, 42);
      const waitEdge = drawCurvedEdge(edgeLayer, labelLayer, waiter, mutex, waitCtrl.cx, waitCtrl.cy, {
        kind: "wait", markerId: waitMarker, label: `${isJoin ? "joins" : "waits"} · ${req.short}`,
        ariaLabel: isJoin
          ? `${waiterShort} Thread ${edge.waiterTid} blocked joining ${ownerShort} Thread ${edge.ownerTid} at ${req.full}`
          : `${waiterShort} Thread ${edge.waiterTid} blocked on ${lock.name} at ${req.full}`,
        edgeKey: `${i}:request`, onSelect: () => highlight(`${i}:request`, i, edge.requestSite),
      });
      interactiveEdges.set(`${i}:request`, [waitEdge.line, waitEdge.label]);

      const holdCtrl = bowControl(mutex, owner, 42);
      const holdEdge = drawCurvedEdge(edgeLayer, labelLayer, mutex, owner, holdCtrl.cx, holdCtrl.cy, {
        kind: "hold", markerId: holdMarker, label: `${isJoin ? "target" : "held by"} · ${acq.short}`,
        ariaLabel: isJoin
          ? `Join target ${ownerShort} Thread ${edge.ownerTid} started at ${acq.full}`
          : `${lock.name} held by ${ownerShort} Thread ${edge.ownerTid} at ${acq.full}`,
        edgeKey: `${i}:acquisition`, onSelect: () => highlight(`${i}:acquisition`, i, edge.acquisitionSite),
      });
      interactiveEdges.set(`${i}:acquisition`, [holdEdge.line, holdEdge.label]);
    });

    for (const thread of threads) {
      const pos = threadPos.get(thread.tid);
      if (!pos) continue;
      const firstOp = thread.operations.find((op) => op.role === "request") ?? thread.operations[0];
      drawThreadNode(nodeLayer, pos, thread, () => {
        if (firstOp) highlight(`${firstOp.edgeIndex}:${firstOp.role}`, firstOp.edgeIndex, firstOp.siteId);
      });
    }
    locks.forEach((lock, i) => {
      drawMutexNode(nodeLayer, lockPos[i]!, lock, () => highlight(`${i}:request`, i, lock.edge.requestSite));
    });
  }

  const legend = element("figcaption");
  legend.className = "mutex-cycle-legend";
  const waitLegend = element("span", joinCount
    ? "Thread → Resource: blocked on pending lock or thread join"
    : "Thread → Mutex: blocked on pending lock request");
  waitLegend.className = "mutex-legend-wait";
  const holdLegend = element("span", joinCount
    ? "Resource → Thread: held mutex or joined target thread"
    : "Mutex → Thread: held by last recorded acquisition");
  holdLegend.className = "mutex-legend-hold";
  legend.append(waitLegend, holdLegend);
  figure.append(svg, legend);
  panel.append(figure);

  // Per-thread breakdown cards preserve canonical thread lanes and accessible site buttons
  const cards = element("div");
  cards.className = "mutex-thread-cards";
  for (const thread of threads) {
    const lane = element("div");
    lane.className = `flow-lane mutex-thread-card ${thread.colorClass}`;
    lane.dataset["thread"] = `Thread ${thread.tid}`;
    lane.dataset["direction"] = "context";

    const actor = element("div");
    actor.className = "mutex-card-head";
    const title = element("strong", `${thread.shortName} · Thread ${thread.tid}`);
    const roleSummary = element("small", thread.heldLock && thread.waitedLock
      ? thread.heldLock.lockId === thread.waitedLock.lockId
        ? `Holds & waits on ${thread.heldLock.name}`
        : `Holds ${thread.heldLock.name} → waits on ${thread.waitedLock.name}`
      : thread.waitedLock
        ? `Waits on ${thread.waitedLock.name}`
        : "Stopped wait snapshot");
    actor.append(title, roleSummary);

    const ops = element("div");
    ops.className = "mutex-card-ops";
    for (const op of thread.operations) {
      const site = siteLineLabel(trace, op.siteId);
      const edgeKey = `${op.edgeIndex}:${op.role}`;
      const button = action("", () => highlight(edgeKey, op.edgeIndex, op.siteId));
      button.className = `mutex-op-button mutex-op-${op.role}`;
      button.disabled = !site.available;
      button.setAttribute("aria-label", `${op.label} · ${op.lockName} · ${site.full}`);

      const top = element("span");
      top.className = "mutex-op-top";
      const roleLabel = element("strong", op.label);
      const lockPill = element("span", op.lockName);
      lockPill.className = "mutex-op-lock";
      const lineTag = element("small", site.full);
      top.append(roleLabel, lockPill, lineTag);
      button.append(top);
      if (site.excerpt) {
        const snippet = element("code", boundedText(site.excerpt, 84));
        button.append(snippet);
      }
      actionButtons.set(edgeKey, button);
      ops.append(button);
    }

    lane.append(actor, ops);
    cards.append(lane);
  }
  panel.append(cards);

  const note = element("p", finding.qualification
    ? `Process coverage is unproved; this is a diagnostic. Stopped mutex snapshot · ${count} wait ${count === 1 ? "relationship" : "relationships"}. The snapshot records pending waits and last observed owners. Operations are grouped by thread; display order does not establish timing. The full process boundary remains unproved.`
    : `Stopped mutex snapshot · ${count} wait ${count === 1 ? "relationship" : "relationships"}. The snapshot records pending waits and last observed owners. Operations are grouped by thread; display order does not establish timing.`);
  note.className = "mutex-finding-note";
  panel.append(note);

  // Highlight the first pending request edge by default so the diagram matches the inspector
  for (const node of interactiveEdges.get("0:request") ?? []) node.setAttribute("data-active", "true");
  const firstBtn = actionButtons.get("0:request");
  if (firstBtn) firstBtn.setAttribute("aria-current", "step");

  return panel;
}
