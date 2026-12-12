// What: Tests web graph camera, layout, and motion (Graph camera, Graph layout, Graph motion).
// Why: Protects the src/core/graph/index, src/core/recording/index, src/core/trace/indexing, and src/web/graph invariants against regressions.
// Expected: Every scenario matches its documented contract and produces deterministic, verified results.

import { describe, expect, test } from "bun:test";
import { projectObservedCalls, projectTraceGraph, type GraphEdge, type GraphProjection, type ObservedCall } from "../../../src/core/graph/index";
import { readRecording } from "../../../src/core/recording/index";
import { traceIndex } from "../../../src/core/trace/indexing";
import { GraphCamera, type GraphCameraState } from "../../../src/web/graph/camera";
import type { GraphDrawing } from "../../../src/web/graph/drawing";
import { type GraphLayout, fitGraphLayout, layoutGraph, observedRoute, routeRecordedEdges } from "../../../src/web/graph/layout";
import { GraphMotion } from "../../../src/web/graph/motion";
import { recordedPath } from "../../../src/web/graph/recorded-path";
import { cueDuration } from "../../../src/web/replay/cue-duration";
import { contextRecording } from "../../fixtures/core/native";
import { fixture, open } from "../../fixtures/core/trace";

describe("Recorded graph path", () => {
  test("Uses observed parents within the replay prefix", async () => {
    const trace = await open(await fixture());
    const graph = projectTraceGraph(trace, { mode: "all" });
    const cursor = trace.orderedEvents.findIndex((event) => event.id === "e6") + 1;
    const visible = projectObservedCalls(trace, cursor, graph, "c2").calls;
    expect(recordedPath(visible, "c2").map((call) => call.callId)).toEqual(["c2", "c1"]);
    expect(recordedPath(visible, "c1").map((call) => call.callId)).toEqual(["c1"]);

    const withoutParent = visible.filter((call) => call.callId !== "c1");
    expect(recordedPath(withoutParent, "c2").map((call) => call.callId)).toEqual(["c2"]);
    const beforeEntry = projectObservedCalls(trace, cursor - 1, graph, "c2").calls;
    expect(recordedPath(beforeEntry, "c2")).toEqual([]);
  });
});

describe("Graph camera", () => {
  const observedCall: ObservedCall = { id: "call", callId: "child", parentCallId: "parent", fromNodeId: "a", toNodeId: "b",
    eventId: "entry", siteId: "site", sourceId: "source", range: { start: 0, end: 1, startLine: 1, endLine: 1 } };

  class ElementStub extends EventTarget {
    className = ""; textContent = ""; type = ""; disabled = false;
    style: Record<string, string> = {}; children: ElementStub[] = [];
    attributes = new Map<string, string>();
    clientWidth = 0; clientHeight = 0; scrollLeft = 0; scrollTop = 0; isConnected = true; captured: number | null = null;
    append(...nodes: ElementStub[]): void { this.children.push(...nodes); }
    replaceChildren(...nodes: ElementStub[]): void { this.children = nodes; }
    setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
    getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
    scrollTo(x: number, y: number): void { this.scrollLeft = x; this.scrollTop = y; }
    setPointerCapture(id: number): void { this.captured = id; }
    hasPointerCapture(id: number): boolean { return this.captured === id; }
    releasePointerCapture(): void { this.captured = null; }
    getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
  }

  function fixture(width: number, height: number, selection = false, saved: GraphCameraState | null = null) {
    let resized = () => {};
    const savedGlobals = [
      ["document", Object.getOwnPropertyDescriptor(globalThis, "document")],
      ["ResizeObserver", Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver")],
      ["window", Object.getOwnPropertyDescriptor(globalThis, "window")],
      ["Element", Object.getOwnPropertyDescriptor(globalThis, "Element")],
    ] as const;
    const createElement = () => new ElementStub();
    const doc = Object.assign(new EventTarget(), { createElement, createElementNS: createElement, hidden: false });
    const win = Object.assign(new EventTarget(), { requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "Element", { configurable: true, value: ElementStub });
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class {
      constructor(cb: () => void) { resized = cb; } observe(): void {} disconnect(): void {}
    } });
    const drawing = new ElementStub();
    const viewport = new ElementStub(); viewport.clientWidth = width; viewport.clientHeight = height;
    const projection = { nodes: selection ? [{ id: "a", selection: { kind: "lock", id: "a" }, evidence: [{ id: "a" }], rows: [] }] : [],
      edges: selection ? [{ id: "edge", from: { nodeId: "a" }, to: { nodeId: "a" }, evidence: [{ id: "edge" }] }] : [],
      focusId: selection ? "a" : null } as unknown as GraphProjection;
    const layout: GraphLayout = { width: 2000, height: 1200,
      nodes: selection ? [{ id: "a", x: 20, y: 20, width: 1, height: 1, rows: [] }] : [],
      edges: selection ? [{ id: "edge", points: [{ x: 20, y: 20 }, { x: 2000, y: 1200 }] }] : [] };
    const camera = new GraphCamera(projection, layout, drawing as unknown as SVGSVGElement, viewport as unknown as HTMLElement, saved);
    const click = (label: string) => {
      const btn = (camera.tools as unknown as ElementStub).children.find((i) => i.getAttribute("aria-label") === label);
      expect(btn).toBeDefined(); btn!.dispatchEvent(new Event("click"));
    };
    const cleanup = () => {
      camera.dispose();
      for (const [key, desc] of savedGlobals) {
        if (desc) Object.defineProperty(globalThis, key, desc); else Reflect.deleteProperty(globalThis, key);
      }
    };
    return { camera, drawing, viewport, projection, layout, doc, window: win, resized: () => resized(), click, cleanup };
  }

  test("Fits oversized graph, refits automatically on resize, and preserves manual zoom", () => {
    const f = fixture(800, 400, true);
    try {
      f.resized();
      expect(Number(f.drawing.getAttribute("width"))).toBeLessThanOrEqual(752);
      expect(Number(f.drawing.getAttribute("height"))).toBeLessThanOrEqual(352);
      f.viewport.clientWidth = 2400; f.viewport.clientHeight = 1600; f.resized();
      expect([Number(f.drawing.getAttribute("width")), Number(f.drawing.getAttribute("height"))]).toEqual([2000, 1200]);

      f.click("Zoom in");
      const chosen = f.camera.snapshot();
      f.viewport.clientWidth = 1000; f.viewport.clientHeight = 600;
      f.viewport.scrollLeft = 0; f.viewport.scrollTop = 0;
      f.resized();
      expect(f.camera.snapshot()).toEqual(chosen);
    } finally { f.cleanup(); }
  });

  test("Anchors wheel zoom at pointer, stops pan on blur, and restores saved camera", () => {
    const f = fixture(800, 400, true);
    try {
      f.resized();
      const x = 200, y = 100;
      const point = () => {
        const s = Number(f.drawing.getAttribute("width")) / 2000;
        return [(f.viewport.scrollLeft + x - 400) / s, (f.viewport.scrollTop + y - 200) / s];
      };
      const before = point();
      const wheel = Object.assign(new Event("wheel", { cancelable: true }), { ctrlKey: true, deltaY: -100, deltaMode: 0, clientX: x, clientY: y });
      f.viewport.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(true);
      expect(point()[0]!).toBeCloseTo(before[0]!, 8);
      expect(point()[1]!).toBeCloseTo(before[1]!, 8);

      const saved = f.camera.snapshot()!;
      f.camera.setSelection("a"); f.camera.frameSelection();
      f.camera.restore(saved);
      expect(f.camera.snapshot()).toEqual(saved);

      const space = Object.assign(new Event("keydown", { cancelable: true }), { code: "Space" });
      Object.defineProperty(space, "target", { value: f.viewport });
      f.doc.dispatchEvent(space);
      f.window.dispatchEvent(new Event("blur"));
      const down = Object.assign(new Event("pointerdown", { cancelable: true }), { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      Object.defineProperty(down, "target", { value: new ElementStub() });
      f.viewport.dispatchEvent(down);
      expect(f.viewport.captured).toBeNull();
    } finally { f.cleanup(); }
  });

  test("Frames tall headings, observed calls, recorded edges, and selection identity kinds", () => {
    const f = fixture(1000, 280, true);
    try {
      const btn = (f.camera.tools as unknown as ElementStub).children.find((i) => i.getAttribute("aria-label") === "Fit selection")!;
      f.camera.setSelection({ kind: "event", id: "a" }); expect(btn.disabled).toBe(true);
      f.camera.setSelection({ kind: "lock", id: "a" }); expect(btn.disabled).toBe(false);

      Object.assign(f.layout.nodes[0]!, { x: 100, y: 120, width: 280, height: 120, rows: [{ id: "from", y: 185 }] });
      f.projection.nodes.push({ id: "b", kind: "callable", label: "b", detail: "", language: null, evidence: [], rows: [] });
      f.layout.nodes.push({ id: "b", x: 600, y: 180, width: 280, height: 120, rows: [{ id: "to", y: 210 }] });
      f.camera.setObservedCalls([observedCall]);
      f.camera.setSelection(null, [{ kind: "event", id: "entry" }]);
      f.camera.frameSelection();
      const view = f.camera.snapshot()!;
      expect(view.scale).toBeGreaterThanOrEqual(12 / 13);

      const edge: GraphEdge = { id: "recorded", kind: "call", status: "recorded", label: "Recorded call", contextId: null,
        from: { nodeId: "a", rowId: "from" }, to: { nodeId: "b", rowId: "to" }, evidence: [], selection: { kind: "event", id: "req" } };
      f.camera.setRecordedEdges([edge]); f.camera.setSelection({ kind: "event", id: "req" }); f.camera.frameSelection();
      expect(f.camera.snapshot()!.scale).toBeGreaterThanOrEqual(12 / 13);
    } finally { f.cleanup(); }
  });
});

describe("Graph layout & motion", () => {
  const evidence = [{ id: "site", range: { start: 0, end: 1, startLine: 1, endLine: 1 } }];

  test("Routes orthogonal ports, reroutes moved cards, and avoids obstacles", () => {
    const graph: GraphProjection = { focusId: "a", omittedNodes: 0, omittedEdges: 0, omittedSites: 0,
      nodes: ["a", "b"].map((id) => ({ id, kind: "callable", label: id, detail: "", language: "c", evidence,
        rows: [{ id: `${id}1`, label: "call", evidence }, { id: `${id}2`, label: "call", evidence }] })),
      edges: [
        { id: "one", kind: "call", status: "source", label: "call", contextId: null, from: { nodeId: "a", rowId: "a1" }, to: { nodeId: "b", rowId: "b1" }, evidence },
        { id: "two", kind: "call", status: "source", label: "call", contextId: null, from: { nodeId: "a", rowId: "a2" }, to: { nodeId: "b", rowId: "b2" }, evidence },
      ] };
    const result = layoutGraph(graph);
    expect(result.edges[0]!.points).not.toEqual(result.edges[1]!.points);
    for (const edge of result.edges) {
      for (let i = 1; i < edge.points.length; i++) {
        expect(edge.points[i - 1]!.x === edge.points[i]!.x || edge.points[i - 1]!.y === edge.points[i]!.y).toBe(true);
      }
    }
    const moved = layoutGraph(graph, new Map([["a", { x: 1000, y: 250 }]]));
    expect(moved.edges[0]!.points[0]!.x).toBe(1000);
    expect(routeRecordedEdges([{ ...graph.edges[0]!, status: "recorded" }], moved)).toHaveLength(1);

    const box = (id: string, x: number, y: number) => ({ id, x, y, width: 280, height: 100, rows: [] });
    const boxes = [box("from", 24, 24), box("to", 754, 148), box("upper", 389, 24), box("lower", 389, 148)];
    const call = { id: "c", callId: "c", parentCallId: "p", fromNodeId: "from", toNodeId: "to",
      eventId: "e", siteId: "s", sourceId: "src", range: { start: 0, end: 1, startLine: 1, endLine: 1 } };
    const route = observedRoute(call, new Map(boxes.map((b) => [b.id, b])))!;
    for (let i = 1; i < route.points.length; i++) {
      const a = route.points[i - 1]!, b = route.points[i]!;
      for (const item of boxes) {
        const crosses = a.x === b.x
          ? a.x > item.x && a.x < item.x + item.width && Math.max(a.y, b.y) > item.y && Math.min(a.y, b.y) < item.y + item.height
          : a.y > item.y && a.y < item.y + item.height && Math.max(a.x, b.x) > item.x && Math.min(a.x, b.x) < item.x + item.width;
        expect(crosses).toBe(false);
      }
    }
  });

  test("Fits modest graphs compactly and computes playback cue cadence", () => {
    const node = (id: string, kind: "resource" | "callable"): GraphProjection["nodes"][number] => ({
      id, kind, label: id, detail: "", language: null, evidence: [{ id, range: { start: 0, end: 1, startLine: 1, endLine: 1 } }], rows: [],
    });
    const graph: GraphProjection = { focusId: "r-a", omittedNodes: 0, omittedEdges: 0, omittedSites: 0, edges: [],
      nodes: [node("r-a", "resource"), node("a", "callable"), node("b", "callable"), node("c", "callable"), node("d", "callable"), node("r-b", "resource")] };
    const tall = fitGraphLayout(graph, 909, 837);
    expect(tall.columns).toBe(2);
    expect(fitGraphLayout({ ...graph, nodes: graph.nodes.slice(0, 4) }, 365, 850).columns).toBe(1);

    expect([cueDuration(100, false), cueDuration(null, false), cueDuration(100, true)]).toEqual([80, 450, 0]);
  });

  test("Unproved playback stays static and updates activity text", async () => {
    const { trace: source } = await contextRecording();
    source.envelope.timeline.origin = "native-recording";
    const trace = (await readRecording(JSON.stringify(source.envelope))).timeline!;
    const durations: number[] = [];
    const oldWin = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: { matchMedia: () => Object.assign(new EventTarget(), { matches: false }) } });
    const event = traceIndex(trace).eventsById.get("e2")!;
    const edge = { dataset: { callId: event.callId, eventId: event.id },
      querySelector: (s: string) => s === ".edge-line" ? { animate: (_f: Keyframe[], o: KeyframeAnimationOptions) => { durations.push(Number(o.duration)); return { cancel() {}, onfinish: null }; } } : { textContent: "", setAttribute() {} },
      classList: { add() {} } };
    const graph = { overlay: { querySelectorAll: () => [edge] }, motion: { replaceChildren() {} }, setPinned() {}, setRoles() {}, observedEdge: () => edge } as unknown as GraphDrawing;
    const activity = { textContent: "", className: "" };
    const motion = new GraphMotion({ nodes: [], edges: [] } as unknown as GraphProjection,
      { width: 0, height: 0, nodes: [], edges: [] }, graph, new EventTarget() as HTMLElement, activity as HTMLElement);
    try {
      motion.update({ trace, focus: null, event, motionKey: 1, cadence: 100, seeking: false });
      expect(durations).toHaveLength(0);
      expect(activity.textContent).toBe("T1 · Scope enter");
      motion.update({ trace, focus: null, event: traceIndex(trace).eventsById.get("e4")!, motionKey: 2, cadence: null, seeking: false });
      expect(activity.textContent).toContain("R · Read · value 9007199254740993");
      motion.update({ trace, focus: null, event: undefined, motionKey: 3, cadence: null, seeking: false });
      expect(activity.textContent).toBe("No event selected");
    } finally {
      motion.dispose();
      if (oldWin) Object.defineProperty(globalThis, "window", oldWin); else Reflect.deleteProperty(globalThis, "window");
    }
  });
});
