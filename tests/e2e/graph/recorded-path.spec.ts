// Exercises recorded path drawing against the browser SVG implementation
// Checks grouped routes and removal of stale path highlights

import { execFileSync } from "node:child_process";
import { projectObservedCalls, projectTraceGraph } from "../../../src/core/graph";
import { layoutGraph } from "../../../src/web/graph/layout";
import { recordedPath } from "../../../src/web/graph/recorded-path";
import { fixture, open } from "../../fixtures/core/trace";
import { expect, test } from "../fixtures/app";

test("Recorded path groups and clearing", async ({ page }) => {
  const trace = await open(await fixture());
  const projection = projectTraceGraph(trace, { mode: "all" });
  const cursor = trace.orderedEvents.findIndex((event) => event.id === "e6") + 1;
  const observed = projectObservedCalls(trace, cursor, projection, "c2").calls;
  const parent = observed.find((call) => call.callId === "c1")!;
  const extra = { ...parent, id: "other", callId: "other", parentCallId: "other-root", eventId: "other-entry" };
  const unrelated = { ...parent, id: "unrelated", callId: "unrelated", parentCallId: "other-root", eventId: "unrelated-entry",
    toNodeId: "trace-callable:callback" };
  const calls = [...observed, extra, unrelated];
  const path = recordedPath(calls, "c2");
  const script = execFileSync("bun", ["build", "src/web/graph/drawing.ts", "--target=browser", "--format=esm"], { encoding: "utf8" });
  await page.goto("about:blank");
  const result = await page.evaluate(async ({ script, projection, layout, calls, path }) => {
    const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
    try {
      const { createGraphDrawing } = await import(url);
      const graph = createGraphDrawing(projection, layout, () => {}, undefined, () => {}, () => {});
      document.body.append(graph.drawing);
      graph.setObservedCalls(calls);
      graph.setExecutionPath(path, "T1", "trace-callable:callback");
      const grouped = graph.drawing.querySelector('.edge-recorded-call[data-count="2"]')!;
      const selected = {
        edges: graph.drawing.querySelectorAll(".edge-recorded-call.execution-path").length,
        nodes: graph.drawing.querySelectorAll(".node-select.path-node").length,
        current: graph.drawing.querySelector('.graph-node[data-node-id="trace-callable:callback"] .node-select')?.getAttribute("aria-current"),
        description: grouped.getAttribute("aria-description"),
        label: grouped.querySelector(".recorded-thread-label")!.textContent,
        unrelated: graph.drawing.querySelector('.edge-recorded-call[data-call-id="unrelated"]')!.classList.contains("execution-path"),
      };
      graph.setExecutionPath([], "T1", "trace-callable:main");
      const root = graph.drawing.querySelector('.graph-node[data-node-id="trace-callable:main"] .node-select')?.getAttribute("aria-current");
      graph.setExecutionPath([], null, null);
      return { selected, cleared: graph.drawing.querySelectorAll(".execution-path, .path-node").length,
        clearedDescription: grouped.getAttribute("aria-description"), clearedLabel: grouped.querySelector(".recorded-thread-label")!.textContent,
        root, clearedCurrent: graph.drawing.querySelectorAll('.node-select[aria-current]').length };
    } finally { URL.revokeObjectURL(url); }
  }, { script, projection, layout: layoutGraph(projection), calls, path });
  expect(result.selected).toEqual({ edges: 2, nodes: 3, current: "true",
    description: "Includes a recorded scope on the selected path for T1", label: "T1 path · 2 total", unrelated: false });
  expect(result.cleared).toBe(0);
  expect(result.clearedDescription).toBeNull();
  expect(result.clearedLabel).toBe("×2");
  expect(result.root).toBe("true");
  expect(result.clearedCurrent).toBe(0);
});
