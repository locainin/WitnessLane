// Checks graph card controls and readable labels in the browser
// Keeps interaction and selected-state coverage close to the graph

import { fixture, recordingJson } from "../../fixtures/core/trace";
import { blockCaptureRequests, expect, openApp, test } from "../fixtures/app";

test("Map detail follows zoom", async ({ page }) => {
  await blockCaptureRequests(page);
  await openApp(page);
  await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
  const graph = page.getByRole("region", { name: "Relationship map" });
  const card = graph.locator(".node-callable").filter({ has: page.locator(".node-row") }).first();
  const zoom = (name: string) => graph.getByRole("button", { name, exact: true }).click();
  await zoom("100%");
  const bounds = () => card.locator(".node-box").evaluate(node => (node as SVGGraphicsElement).getBBox().width);
  const width = await bounds();
  const titleSize = () => card.locator(".node-title").evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  const fullSize = await titleSize();
  await expect(card.locator(".node-detail")).toBeVisible();
  await zoom("Zoom out");
  await zoom("Zoom out");
  await expect(card.locator(".node-detail")).toBeHidden();
  await expect(card.locator(".node-row").first()).toBeVisible();
  expect(await titleSize()).toBeGreaterThan(fullSize);
  await zoom("Zoom out");
  await zoom("Zoom out");
  await expect(card.locator(".node-summary")).toBeVisible();
  await expect(card.locator(".node-row").first()).toBeHidden();
  await expect(card.locator(".language-badge")).toBeVisible();
  await expect(card.locator(".position-lock")).toBeVisible();
  expect(await bounds()).toBe(width);
  await zoom("100%");
  await expect(card.locator(".node-summary")).toBeHidden();
  await expect(card.locator(".node-detail")).toBeVisible();
});

test("Card controls and long names", async ({ page }) => {
  const trace = await fixture();
  const name = "function_with_a_long_descriptive_name";
  trace.callables[0]!.name = name;
  const wideName = "長い関数名の確認".repeat(4);
  trace.callables[1]!.name = wideName;
  await blockCaptureRequests(page);
  await openApp(page);
  await page.locator("#recording-file").setInputFiles({ name: "long-name.json", mimeType: "application/json",
    buffer: Buffer.from(recordingJson(trace)) });
  const graph = page.getByRole("region", { name: "Relationship map" });
  await graph.getByRole("button", { name: "100%" }).click();
  const card = graph.locator('.graph-node[data-node-id="trace-callable:main"]');
  const head = card.locator(".node-select");
  const title = head.locator(".node-title");
  await expect(title.locator("title")).toHaveText(name);
  await expect(title.locator("tspan")).toHaveCount(2);
  expect((await title.locator("tspan").allTextContents()).join("")).toBe(name);
  const positions = await title.locator("tspan").evaluateAll((lines) => lines.map((line) => (line as SVGGraphicsElement).getBoundingClientRect()));
  const badge = await head.locator(".language-badge").boundingBox();
  expect(positions[0]!.right).toBeLessThan(badge!.x);
  const heading = (await head.locator(".node-heading").boundingBox())!;
  expect(positions[1]!.right).toBeLessThan(heading.x + heading.width);
  const wideHead = graph.locator('.graph-node[data-node-id="trace-callable:worker"] .node-select');
  await expect(wideHead.locator(".node-title title")).toHaveText(wideName);
  const wideLines = await wideHead.locator(".node-title tspan").evaluateAll((lines) => lines.map((line) => (line as SVGGraphicsElement).getBoundingClientRect()));
  expect(wideLines[0]!.right).toBeLessThan((await wideHead.locator(".language-badge").boundingBox())!.x);
  const wideHeading = (await wideHead.locator(".node-heading").boundingBox())!;
  expect(wideLines[1]!.right).toBeLessThan(wideHeading.x + wideHeading.width);
  for (let i = 0; i < 4; i++) await graph.getByRole("button", { name: "Zoom out" }).click();
  const summary = wideHead.locator(".node-summary");
  await expect(summary.locator("title")).toHaveText(wideName);
  await summary.hover();
  const short = (await summary.boundingBox())!;
  expect(short.x + short.width).toBeLessThan((await wideHead.locator(".language-badge").boundingBox())!.x);
  await graph.getByRole("button", { name: "100%" }).click();

  const pin = card.getByRole("button", { name: `Choose pin for ${name}` });
  const lock = card.getByRole("button", { name: `Fix position of ${name}` });
  for (const control of [pin, lock]) {
    await expect(control.locator("title")).toHaveText(await control.getAttribute("aria-label") as string);
    await expect(control.locator("path")).not.toHaveCount(0);
    await expect(control.locator("text")).toHaveCount(0);
    const hit = control.locator("rect").first();
    expect(Number(await hit.getAttribute("width"))).toBeGreaterThanOrEqual(42);
    expect(Number(await hit.getAttribute("height"))).toBeGreaterThanOrEqual(22);
  }
  const normalFill = await pin.locator(".action-face").evaluate((node) => getComputedStyle(node).fill);
  await pin.hover();
  await expect(pin.locator(".action-face")).not.toHaveCSS("fill", normalFill);
  const openLock = await lock.locator(".action-icon").getAttribute("d");
  await pin.press("j");
  await expect(lock).toBeFocused();
  await expect(lock.locator(".action-face")).not.toHaveCSS("stroke", "rgba(0, 0, 0, 0)");
  await page.keyboard.press("Space");
  const release = card.getByRole("button", { name: `Release position of ${name}` });
  await expect(release).toHaveAttribute("aria-pressed", "true");
  expect(await release.locator(".action-icon").getAttribute("d")).not.toBe(openLock);
  await expect(release.locator("title")).toHaveText(`Release position of ${name}`);
  await page.keyboard.press("Enter");
  await expect(lock).toHaveAttribute("aria-pressed", "false");
  await expect(lock.locator(".action-icon")).toHaveAttribute("d", openLock!);

  await pin.click();
  await page.getByRole("region", { name: "Recorded event detail" }).getByRole("button", { name: "Pin all invocations (no descendants)" }).click();
  const unpin = card.getByRole("button", { name: `Unpin ${name}` });
  await expect(unpin).toHaveAttribute("aria-pressed", "true");
  await expect(unpin.locator("title")).toHaveText(`Unpin ${name}`);
  await unpin.click();
  await expect(pin).toHaveAttribute("aria-pressed", "false");

  const resource = graph.locator('.graph-node[data-node-id="trace-resource:counter"]');
  await resource.getByRole("button", { name: "Pin counter" }).click();
  await expect(resource.getByRole("button", { name: "Unpin counter" })).toHaveAttribute("aria-pressed", "true");
  await resource.getByRole("button", { name: "Unpin counter" }).click();

  await head.locator(".node-heading").click();
  await expect(head).toHaveAttribute("aria-pressed", "true");
  const colors = await head.evaluate((node) => ({
    heading: getComputedStyle(node.querySelector(".node-heading")!).fill,
    unselected: getComputedStyle(node.closest("svg")!.querySelector(".node-select:not(.selected) .node-heading")!).fill,
  }));
  expect(colors.heading).not.toBe(colors.unselected);
  await expect(graph.locator(".execution-path")).toHaveCount(0);
});

test("Multiple instances require a choice", async ({ page }) => {
  const trace = await fixture();
  trace.resourceInstances.push({ ...trace.resourceInstances[0]!, id: "r2", address: "7" });
  await blockCaptureRequests(page);
  await openApp(page);
  await page.locator("#recording-file").setInputFiles({ name: "instances.json", mimeType: "application/json",
    buffer: Buffer.from(recordingJson(trace)) });
  const card = page.getByRole("region", { name: "Relationship map" }).locator('.graph-node[data-node-id="trace-resource:counter"]');
  const choose = card.getByRole("button", { name: "Choose pin for counter" });
  await expect(choose.locator("title")).toHaveText("Choose pin for counter");
  await choose.click();
  const detail = page.getByRole("region", { name: "Recorded event detail" });
  await expect(detail.getByRole("button", { name: "Pin resource" })).toBeDisabled();
  await detail.getByLabel("Resource instance").selectOption("r2");
  await detail.getByRole("button", { name: "Pin resource" }).click();
  await expect(card.getByRole("button", { name: "Unpin counter" })).toHaveAttribute("aria-pressed", "true");
});
