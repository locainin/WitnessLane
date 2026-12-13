// Calculates graph card positions and edge paths
// Uses saved positions when the user has moved a card
// Routes recorded relationships through the current layout

import type { GraphEdge, GraphNode, GraphProjection, ObservedCall } from "../../core/graph";

export type Point = { x: number; y: number };
export type GraphLayout = {
  width: number;
  height: number;
  nodes: { id: string; x: number; y: number; width: number; height: number; rows: { id: string; y: number }[] }[];
  edges: { id: string; points: Point[] }[];
};

export function observedRoute(call: ObservedCall, locations: ReadonlyMap<string, GraphLayout["nodes"][number]>):
  { points: Point[]; label: Point } | null {
  const from = locations.get(call.fromNodeId), to = locations.get(call.toNodeId);
  if (!from || !to) return null;
  if (from.id === to.id) {
    const left = from.x + from.width * .35, right = from.x + from.width * .65;
    const bend = Math.max(0, from.y - 16);
    return { points: [{ x: left, y: from.y }, { x: left, y: bend }, { x: right, y: bend }, { x: right, y: from.y }],
      label: { x: (left + right) / 2, y: Math.max(12, bend + 12) } };
  }
  const sy = from.y + 18, ty = to.y + 18;
  const fromRight = from.x + from.width, toRight = to.x + to.width;
  const facingRight = to.x >= from.x;
  const sides: [number, number][] = facingRight ? [[fromRight, to.x], [fromRight, toRight], [from.x, to.x], [from.x, toRight]]
    : [[from.x, toRight], [from.x, to.x], [fromRight, toRight], [fromRight, to.x]];
  const boxes = [...locations.values()];
  const clear = (start: Point, end: Point) => boxes.every((box) => start.x === end.x
    ? !(start.x > box.x && start.x < box.x + box.width && Math.max(start.y, end.y) > box.y && Math.min(start.y, end.y) < box.y + box.height)
    : !(start.y > box.y && start.y < box.y + box.height && Math.max(start.x, end.x) > box.x && Math.min(start.x, end.x) < box.x + box.width));
  for (const [sx, tx] of sides) {
    const candidates = [(sx + tx) / 2, ...boxes.flatMap((box) => [Math.max(0, box.x - 12), box.x + box.width + 12])];
    for (const x of candidates) {
      if (x === sx || x === tx) continue;
      const points = [{ x: sx, y: sy }, { x, y: sy }, { x, y: ty }, { x: tx, y: ty }];
      if (points.slice(1).every((point, index) => clear(points[index]!, point))) {
        return { points, label: { x, y: (sy + ty) / 2 - 4 } };
      }
    }
  }
  // A second bend reaches around cards blocking both endpoint heights
  for (const [sx, tx] of sides) {
    const startX = sx === from.x ? Math.max(0, sx - 12) : sx + 12;
    const endX = tx === to.x ? Math.max(0, tx - 12) : tx + 12;
    for (const y of boxes.flatMap((box) => [Math.max(0, box.y - 12), box.y + box.height + 12])) {
      const points = [{ x: sx, y: sy }, { x: startX, y: sy }, { x: startX, y },
        { x: endX, y }, { x: endX, y: ty }, { x: tx, y: ty }];
      if (points.slice(1).every((point, index) => clear(points[index]!, point))) {
        return { points, label: { x: (startX + endX) / 2, y: y - 4 } };
      }
    }
  }
  // Keep endpoints connected if manually moved cards leave no simple route
  const points = [{ x: fromRight, y: sy }, { x: fromRight + 12, y: sy }, { x: fromRight + 12, y: ty }, { x: toRight, y: ty }];
  return { points, label: { x: fromRight + 12, y: (sy + ty) / 2 - 4 } };
}

const CARD_WIDTH = 280;
const HEADER_HEIGHT = 65;
export const ROW_HEIGHT = 30;
const COLUMN_GAP = 85;
const MARGIN = 24;
const CARD_GAP = 24;
export const GRAPH_FIT_PADDING = 24;

function cardHeight(node: GraphNode): number {
  return HEADER_HEIGHT + node.rows.length * ROW_HEIGHT + 5;
}

function orderedNodes(graph: GraphProjection, distance: Map<string, number>): GraphNode[] {
  const rank = new Map([...distance.keys()].map((id, index) => [id, index]));
  return graph.nodes.toSorted((left, right) => (rank.get(left.id) ?? Infinity) - (rank.get(right.id) ?? Infinity));
}

function distances(graph: GraphProjection): Map<string, number> {
  const distance = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const from = edge.from.nodeId;
    const to = edge.to.nodeId;
    if (from === to) continue;
    let fromList = adjacency.get(from);
    if (!fromList) { fromList = []; adjacency.set(from, fromList); }
    fromList.push(to);
    let toList = adjacency.get(to);
    if (!toList) { toList = []; adjacency.set(to, toList); }
    toList.push(from);
  }
  const root = graph.nodes.find((node) => node.id === graph.focusId || node.evidence.some((item) => item.id === graph.focusId)) ?? graph.nodes[0];
  const queue = root ? [root.id] : [];
  if (root) distance.set(root.id, 0);
  // Breadth-first levels separate neighboring callables without treating cycles as findings
  for (let index = 0; index < queue.length; index++) {
    const current = queue[index]!;
    const nextDist = distance.get(current)! + 1;
    for (const next of adjacency.get(current) ?? []) {
      if (!distance.has(next)) { distance.set(next, nextDist); queue.push(next); }
    }
  }
  return distance;
}

function nodeColumn(node: GraphNode, distance: Map<string, number>): number | undefined {
  if (node.kind === "resource") return 2;
  if (node.kind === "external" || node.kind === "unresolved") return 3;
  const value = distance.get(node.id);
  return value === undefined ? undefined : value % 2;
}

function columns(graph: GraphProjection, distance: Map<string, number>, count?: number): Map<string, number> {
  if (count !== undefined) {
    const heights = Array<number>(count).fill(0);
    return new Map(orderedNodes(graph, distance).map((node) => {
      const column = heights.indexOf(Math.min(...heights));
      heights[column]! += cardHeight(node) + CARD_GAP;
      return [node.id, column];
    }));
  }
  let disconnected = 0;
  return new Map(graph.nodes.map((node) => [node.id, nodeColumn(node, distance) ?? disconnected++ % 2]));
}

function placeNodes(graph: GraphProjection, columnById: Map<string, number>, distance: Map<string, number>,
  positions: ReadonlyMap<string, Point>): GraphLayout["nodes"] {
  const nextY = [MARGIN, MARGIN, MARGIN, MARGIN];
  // Keep the focused neighborhood together before unrelated cards
  const nodes = orderedNodes(graph, distance);
  return nodes.map((node) => {
    const column = columnById.get(node.id)!;
    const height = cardHeight(node);
    const defaultY = nextY[column]!;
    nextY[column] = defaultY + height + CARD_GAP;
    const position = positions.get(node.id);
    const x = position?.x ?? MARGIN + column * (CARD_WIDTH + COLUMN_GAP);
    const y = position?.y ?? defaultY;
    return { id: node.id, x, y, width: CARD_WIDTH, height,
      rows: node.rows.map((row, index) => ({ id: row.id, y: y + HEADER_HEIGHT + index * ROW_HEIGHT + ROW_HEIGHT / 2 })) };
  });
}

function routePoints(sx: number, sy: number, tx: number, ty: number, sourceColumn: number, targetColumn: number,
  lane: number, viaY: number): Point[] {
  const forward = targetColumn >= sourceColumn;
  if (targetColumn === sourceColumn || Math.abs(targetColumn - sourceColumn) === 1) {
    const x = Math.max(0, forward ? sx + lane : sx - lane);
    return [{ x: sx, y: sy }, { x, y: sy }, { x, y: ty }, { x: tx, y: ty }];
  }
  // Long connections pass beneath the cards rather than crossing their text
  const firstX = Math.max(0, forward ? sx + lane : sx - lane);
  const lastX = Math.max(0, forward ? tx - lane : tx + lane);
  return [{ x: sx, y: sy }, { x: firstX, y: sy }, { x: firstX, y: viaY },
    { x: lastX, y: viaY }, { x: lastX, y: ty }, { x: tx, y: ty }];
}

function portSides(source: GraphLayout["nodes"][number], target: GraphLayout["nodes"][number],
  sourceColumn: number, targetColumn: number): [number, number] {
  if (target.x > source.x) return [source.x + source.width, target.x];
  if (target.x < source.x) return [source.x, target.x + target.width];
  if (targetColumn > sourceColumn) return [source.x + source.width, target.x];
  if (targetColumn < sourceColumn) return [source.x, target.x + target.width];
  return [source.x + source.width, target.x + target.width];
}

function routeDirection(source: GraphLayout["nodes"][number], target: GraphLayout["nodes"][number],
  sourceColumn: number, targetColumn: number): number {
  // Moved cards use their current sides while long routes keep their lanes
  if (target.x === source.x) return targetColumn - sourceColumn;
  return Math.sign(target.x - source.x) * Math.max(1, Math.abs(targetColumn - sourceColumn));
}

function routeEdge(edge: GraphEdge, index: number, byId: Map<string, GraphLayout["nodes"][number]>,
  columnById: Map<string, number>, bottom: number): GraphLayout["edges"][number] | null {
  const source = byId.get(edge.from.nodeId);
  const target = byId.get(edge.to.nodeId);
  const sy = source?.rows.find((row) => row.id === edge.from.rowId)?.y;
  const ty = target?.rows.find((row) => row.id === edge.to.rowId)?.y;
  if (!source || !target || sy === undefined || ty === undefined) return null;
  const sourceColumn = columnById.get(source.id)!;
  const targetColumn = columnById.get(target.id)!;
  const [sx, tx] = portSides(source, target, sourceColumn, targetColumn);
  const direction = routeDirection(source, target, sourceColumn, targetColumn);
  return { id: edge.id, points: routePoints(sx, sy, tx, ty, sourceColumn, sourceColumn + direction,
    8 + (index % 20) * 3, bottom + 20 + index * 6) };
}

export function layoutGraph(graph: GraphProjection, positions: ReadonlyMap<string, Point> = new Map(), count?: number): GraphLayout {
  const distance = distances(graph);
  const columnById = columns(graph, distance, count);
  const nodes = placeNodes(graph, columnById, distance, positions);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const bottom = Math.max(MARGIN, ...nodes.map((node) => node.y + node.height));
  const edges = graph.edges.map((edge, index) => routeEdge(edge, index, byId, columnById, bottom)).filter((edge) => edge !== null);
  const points = edges.flatMap((edge) => edge.points);
  const width = Math.max(MARGIN * 2, ...nodes.map((node) => node.x + node.width + MARGIN), ...points.map((point) => point.x + MARGIN));
  const height = Math.max(bottom + MARGIN, ...points.map((point) => point.y + MARGIN));
  return { width, height, nodes, edges };
}

export function fitGraphLayout(graph: GraphProjection, width: number, height: number): { layout: GraphLayout; columns: number | null } {
  let layout = layoutGraph(graph), bestColumns: number | null = null;
  const fit = (candidate: GraphLayout) => Math.min(1,
    Math.max(1, width - 2 * GRAPH_FIT_PADDING) / candidate.width,
    Math.max(1, height - 2 * GRAPH_FIT_PADDING) / candidate.height);
  let scale = fit(layout);
  // Balance the columns when that makes more of the map readable
  for (const count of [2, 3, 4, 1]) {
    if (scale === 1) break;
    const candidate = layoutGraph(graph, new Map(), count);
    const candidateScale = fit(candidate);
    if (candidateScale > scale) { layout = candidate; bestColumns = count; scale = candidateScale; }
  }
  return { layout, columns: bestColumns };
}

export function routeRecordedEdges(edges: readonly GraphEdge[], layout: GraphLayout): GraphLayout["edges"] {
  const byId = new Map(layout.nodes.map((node) => [node.id, node]));
  const xPositions = [...new Set(layout.nodes.map((node) => node.x))].sort((left, right) => left - right);
  const columns = new Map(layout.nodes.map((node) => [node.id, xPositions.indexOf(node.x)]));
  const bottom = Math.max(MARGIN, ...layout.nodes.map((node) => node.y + node.height));
  return edges.map((edge, index) => routeEdge(edge, index, byId, columns, bottom)).filter((item) => item !== null)
    .map((route) => ({ ...route, points: route.points.map((point) => ({
      x: Math.min(layout.width - 1, point.x), y: Math.min(layout.height - 1, point.y),
    })) }));
}
