// What: Tests graph accessibility, responsive framing, semantic line keys, and interaction canvas end to end.
// Why: Verifies keyboard/mouse/touch graph interaction, camera framing, and finding interaction canvas rendering.
// Expected: Graph controls, framing, line keys, and finding canvases behave deterministically across viewports.

import type { Page } from "@playwright/test";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import { sha256 } from "../../../src/core/trace";
import { addFixtureProcessProof, raceNativeFixture, waitNativeFixture } from "../../fixtures/core/native";
import { fixture, recordingJson } from "../../fixtures/core/trace";
import { blockCaptureRequests, expect, openApp, test } from "../fixtures/app";

test.describe("Graph accessibility", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Space keeps card gesture", async ({ page }) => {
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    const graph = page.getByRole("region", { name: "Relationship map" });
    await graph.getByRole("button", { name: "100%" }).click();
    const head = graph.locator(".node-select[role=button]").first();
    await head.focus();
    await expect(head.locator(".node-heading")).toBeInViewport({ ratio: .99 });
    await page.keyboard.down("Space");
    const card = head.locator("..");
    const before = await card.getAttribute("transform");
    const box = (await head.locator(".node-heading").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 36, box.y + box.height / 2 + 20, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.up("Space");
    expect(await card.getAttribute("transform")).not.toBe(before);
  });

  test("Graph keyboard navigation", async ({ page }) => {
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    const graph = page.getByRole("region", { name: "Relationship map" });
    const viewport = graph.locator(".graph-viewport");
    await expect(viewport).toHaveAttribute("aria-label", /J and K to move between graph items/);
    expect(await graph.locator(".graph-viewport svg [tabindex]").count()).toBeGreaterThan(5);
    await expect(graph.locator('.graph-viewport svg [tabindex="0"]')).toHaveCount(1);
    await viewport.focus();
    await page.keyboard.press("Tab");
    const first = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    await page.keyboard.press("j");
    const next = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    expect(next).not.toBe(first);
    await page.keyboard.press("k");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(first);
    await expect(graph.locator('.graph-viewport svg [tabindex="0"]')).toHaveCount(1);
    await page.keyboard.press("Tab");
    expect(await graph.evaluate((node) => node.contains(document.activeElement))).toBe(false);
  });

  test("Full overview and readable inspection", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    const graph = page.getByRole("region", { name: "Relationship map" });
    await expect(graph.locator(".node-title").first()).toBeAttached();
    const fits = async () => graph.evaluate((node) => {
      const viewport = node.querySelector<HTMLElement>(".graph-viewport")!;
      const svg = node.querySelector(".graph-viewport svg")!.getBoundingClientRect();
      return svg.width <= viewport.clientWidth - 46 && svg.height <= viewport.clientHeight - 46;
    });
    await expect.poll(fits).toBe(true);
    await graph.getByRole("button", { name: "100%" }).click();
    await graph.locator(".node-title").first().scrollIntoViewIfNeeded();
    await expect.poll(async () => graph.evaluate((node) => {
      const title = node.querySelector<SVGTextElement>(".node-title")!;
      const matrix = title.getScreenCTM()!;
      return Number.parseFloat(getComputedStyle(title).fontSize) * Math.hypot(matrix.a, matrix.b);
    })).toBeGreaterThanOrEqual(12);
    await graph.getByRole("button", { name: "Fit graph" }).click();
    await expect.poll(fits).toBe(true);
  });

  test("Compact graph counts", async ({ page }) => {
    await openApp(page);
    await page.locator("#file").setInputFiles({ name: "one.c", mimeType: "text/plain", buffer: Buffer.from("int main(void) { return 0; }\n") });
    await expect(page.getByRole("status")).toContainText(/inspection complete|partial inspection/i);
    const count = page.getByRole("region", { name: "Relationship map" }).locator(".graph-count");
    await expect(count).toContainText(/\b1 node\b/);
    await expect(count).not.toContainText(/0 (?:nodes|edges|sites).*outside this view/i);
  });

  test.describe("Touch graph", () => {
    test.use({ hasTouch: true });

    test("Touch drag moves card", async ({ page }) => {
      await openApp(page);
      await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
      const graph = page.getByRole("region", { name: "Relationship map" });
      await graph.getByRole("button", { name: "100%" }).click();
      const head = graph.locator(".node-select").first();
      await head.locator(".node-heading").scrollIntoViewIfNeeded();
      const card = head.locator("..");
      const position = () => card.evaluate((node: SVGGElement) => {
        const transform = node.transform.baseVal.consolidate()?.matrix;
        return { x: transform?.e ?? 0, y: transform?.f ?? 0 };
      });
      const client = await page.context().newCDPSession(page);
      const before = await position(), box = (await head.locator(".node-heading").boundingBox())!;
      const x = box.x + 30, y = box.y + 15;
      await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (const dx of [10, 20, 35]) {
        await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dx, y: y + dx / 2 }] });
      }
      await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      const after = await position();
      expect(after.x).toBeGreaterThan(before.x + 25);
      expect(after.y).toBeGreaterThan(before.y + 10);
      await head.locator(".node-heading").scrollIntoViewIfNeeded();
      const tapped = (await head.locator(".node-heading").boundingBox())!;
      await page.touchscreen.tap(tapped.x + 30, tapped.y + 15);
      await expect(head).toHaveAttribute("aria-pressed", "true");
    });
  });
});

test.describe("Graph framing", () => {
  test("responsive graph framing", async ({ page }) => {
    const trace = await fixture();
    trace.callables.push({ ...trace.callables[0]!, id: "extra-a", name: "extra-a" },
      { ...trace.callables[0]!, id: "extra-b", name: "extra-b" });
    trace.resources.push({ ...trace.resources[0]!, id: "extra-resource", name: "extra-resource" });
    await page.setViewportSize({ width: 2555, height: 1400 });
    await blockCaptureRequests(page);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({ name: "framing.json", mimeType: "application/json",
      buffer: Buffer.from(recordingJson(trace)) });
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    const graph = page.getByRole("region", { name: "Relationship map" });
    const framing = () => graph.evaluate((region) => {
      const viewport = region.querySelector<HTMLElement>(".graph-viewport")!;
      const view = viewport.getBoundingClientRect();
      const svg = region.querySelector<SVGSVGElement>(".graph-viewport svg")!;
      const scale = Number(svg.getAttribute("width")) / svg.viewBox.baseVal.width;
      const boxes = [...region.querySelectorAll<SVGRectElement>(".node-box")];
      const visible = boxes.filter((box) => {
        const rect = box.getBoundingClientRect();
        return rect.left >= view.left - 1 && rect.right <= view.right + 1 &&
          rect.top >= view.top - 1 && rect.bottom <= view.bottom + 1;
      }).length;
      const center = new DOMPoint(view.x + view.width / 2, view.y + view.height / 2).matrixTransform(svg.getScreenCTM()!.inverse());
      return { count: boxes.length, visible, scale, centerX: center.x, centerY: center.y };
    });
    await expect.poll(async () => {
      const value = await framing();
      return value.count === 7 && value.visible === value.count && value.scale >= 12 / 13 - .001;
    }).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "Function map", exact: true }).click();
    await expect.poll(async () => {
      const value = await framing();
      return value.visible === value.count && value.scale >= 12 / 13 - .001;
    }).toBe(true);
    await page.getByRole("button", { name: "Map + flow", exact: true }).click();
    await expect.poll(async () => {
      const value = await framing();
      return value.visible === value.count;
    }).toBe(true);
    await graph.getByRole("button", { name: "Zoom in" }).click();
    const before = await framing();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect.poll(async () => {
      const value = await framing();
      return Math.max(Math.abs(value.centerX - before.centerX), Math.abs(value.centerY - before.centerY));
    }).toBeLessThan(1);
    expect((await framing()).scale).toBeCloseTo(before.scale, 5);
  });

  test("pan survives resize", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await blockCaptureRequests(page);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    const viewport = page.getByRole("region", { name: "Relationship map" }).locator(".graph-viewport");
    const point = await viewport.evaluate((node: HTMLElement) => {
      const bounds = node.getBoundingClientRect();
      for (const y of [20, 50, 80]) for (const x of [20, 50, 80, 110]) {
        const candidate = { x: bounds.x + x, y: bounds.y + y };
        const hit = document.elementFromPoint(candidate.x, candidate.y);
        if (hit?.closest(".graph-viewport") === node && !hit.closest("[role=button], .graph-edge")) return candidate;
      }
      return null;
    });
    expect(point).not.toBeNull();
    const center = () => viewport.evaluate((node: HTMLElement) => {
      const bounds = node.getBoundingClientRect();
      const svg = node.querySelector<SVGSVGElement>("svg")!;
      const value = new DOMPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2).matrixTransform(svg.getScreenCTM()!.inverse());
      return { x: value.x, y: value.y, scale: Number(svg.getAttribute("width")) / svg.viewBox.baseVal.width };
    });
    const initial = await center();
    await page.mouse.move(point!.x, point!.y);
    await page.mouse.down();
    await page.mouse.move(point!.x - 40, point!.y - 20, { steps: 5 });
    await page.mouse.up();
    const panned = await center();
    expect(panned.x).toBeGreaterThan(initial.x + 20);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect.poll(async () => {
      const value = await center();
      return Math.max(Math.abs(value.x - panned.x), Math.abs(value.y - panned.y));
    }).toBeLessThan(2);
    expect((await center()).scale).toBeCloseTo(panned.scale, 5);
  });
});

test.describe("Graph meaning", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Line keys and local uncertainty", async ({ page }) => {
    await openApp(page);
    await page.route("**/api/inspect", async (route) => {
      const response = await route.fetch();
      const inspection: unknown = await response.json();
      if (!inspection || typeof inspection !== "object" || Array.isArray(inspection)) throw new Error("Invalid inspection response");
      await route.fulfill({ response, json: { ...inspection, regions: [] } });
    });
    await page.locator("#file").setInputFiles({ name: "one.c", mimeType: "text/plain", buffer: Buffer.from("int value; int main(void) { return value; }\n") });
    await expect(page.getByRole("status")).toContainText(/inspection complete|partial inspection/i);
    const source = page.getByRole("region", { name: "Relationship map" });
    const key = source.getByRole("group", { name: "Graph line key" });
    await expect(key).toBeVisible();
    await expect(key).toContainText("Source");
    await expect(key).toContainText("Candidate");
    await expect(key).toContainText("Unresolved");
    await expect(key.locator(".graph-key-line")).toHaveCount(3);
    await expect(source.locator(".node-build-unconfirmed").first()).toHaveText("Build unconfirmed");
    await expect(source.locator(".edge-build-unconfirmed").first()).toHaveText("Build unconfirmed");
    await page.unroute("**/api/inspect");

    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    const replayKey = page.getByRole("region", { name: "Relationship map" }).getByRole("group", { name: "Graph line key" });
    await expect(replayKey).toBeVisible();
    await expect(replayKey).toContainText("Recorded scope");
    await expect(replayKey.locator(".graph-key-line")).toHaveCount(2);
  });
});

test.describe("Interaction canvas", () => {
  async function openPresentationFixture(page: Page, input: NativeRecordingBundle): Promise<void> {
    input.compilerInventory ??= { sites: [], skipped: [] };
    input.rawChannels ??= { events: { text: "", truncated: false }, native: { text: "", truncated: false } };
    await addFixtureProcessProof(input);
    await page.locator("#recording-file").setInputFiles({ name: "presentation.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(input)) });
  }

  test("Report canvas", async ({ page }) => {
    await blockCaptureRequests(page);
    await openApp(page);
    const { bundle } = await raceNativeFixture();
    await openPresentationFixture(page, bundle as unknown as NativeRecordingBundle);
    const canvas = page.getByRole("region", { name: "Interaction canvas", exact: true });
    await expect(canvas).toBeVisible();
    await expect(canvas.locator(".flow-lane")).toHaveCount(2);
    await expect(canvas.locator(".flow-object")).toContainText("4 shared bytes");
    const rows = canvas.locator(".flow-lane");
    await expect(rows.first()).toHaveAttribute("aria-current", "step");
    await page.getByRole("button", { name: "Next step", exact: true }).click();
    await expect(rows.last()).toHaveAttribute("aria-current", "step");
    await page.getByRole("button", { name: "Next step", exact: true }).click();
    await expect(canvas.locator(".flow-object")).toHaveAttribute("aria-current", "step");
    await expect(canvas).not.toContainText("Expected");
  });

  test("Historical mutex report", async ({ page }) => {
    await blockCaptureRequests(page);
    await openApp(page);
    const { bundle, evidence, report } = await waitNativeFixture();
    evidence.probes = evidence.probes.replaceAll('"rust-std-mutex"', '"pthread-normal"');
    report.raw = JSON.stringify(evidence);
    report.sha256 = await sha256(report.raw);
    const native = { ...bundle, rawChannels: { events: { text: "", truncated: false }, native: { text: evidence.probes, truncated: false } } };
    await openPresentationFixture(page, native as unknown as NativeRecordingBundle);
    const scene = page.getByRole("region", { name: "Finding focus" });
    await expect(scene).toContainText("Historical wait report");
    await expect(scene).toContainText("lacks qualified mutex ownership");
    await expect(page.getByRole("figure", { name: "Observed wait cycle" })).toHaveCount(0);
    await scene.getByRole("button", { name: "Show context" }).click();
    await expect(page.getByText("Raw detector report")).toBeVisible();
  });
});

test("Graph zoom readout", async ({ page }) => {
  await blockCaptureRequests(page);
  await openApp(page);
  await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
  const scale = page.getByRole("region", { name: "Relationship map" }).getByLabel("Current zoom", { exact: true });
  await page.getByRole("button", { name: "100%" }).click();
  await expect(scale).toHaveText("100%");
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect(scale).toHaveText("120%");
});
