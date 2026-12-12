// Check navigation and filtering against a real multi-thread recording
import { blockCaptureRequests, expect, openApp, test } from "../fixtures/app";

const recording = "tests/fixtures/recordings/c-host.json";

test.beforeEach(async ({ page }) => {
  await blockCaptureRequests(page);
  await openApp(page);
  await page.locator("#recording-file").setInputFiles(recording);
  await expect(page.getByLabel("Replay position")).toBeEnabled();
});

test("Event jump bounds and cancel", async ({ page }) => {
  const slider = page.getByLabel("Replay position");
  const jump = page.getByRole("button", { name: "Go to event" });
  const number = page.getByRole("spinbutton", { name: "Event number" });
  await jump.click();
  await expect(number).toBeFocused();
  await number.fill("99999");
  await number.press("Enter");
  await expect(slider).toHaveValue("0");
  await number.fill("12");
  await number.press("Enter");
  await expect(slider).toHaveValue("12");
  await expect(jump).toBeFocused();
  await jump.click();
  await number.fill("1");
  await number.press("Escape");
  await expect(jump).toBeFocused();
  await expect(slider).toHaveValue("12");
});

test("Compact menus dismiss one level at a time", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const options = page.getByText("Replay options", { exact: true });
  const loop = page.getByText("Loop: Off", { exact: true });
  await options.click();
  await loop.click();
  await page.getByLabel("Loop mode").press("Escape");
  await expect(loop).toBeFocused();
  await expect(page.getByLabel("Loop mode")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(options).toBeFocused();
  await expect(loop).toBeHidden();
});

test("Consistent playback controls", async ({ page }) => {
  const controls = page.getByRole("group", { name: "Playback", exact: true });
  const step = controls.getByRole("button", { name: "Next", exact: true });
  const slider = page.getByLabel("Replay position");
  await controls.getByRole("button", { name: "Play", exact: true }).press("ArrowRight");
  await expect(slider).toHaveValue("0");
  const color = await step.evaluate(node => getComputedStyle(node).color);
  for (const name of ["Play", "Pause"]) {
    const button = controls.getByRole("button", { name, exact: true });
    await expect(button).toHaveCSS("color", color);
    await button.click();
  }
});

test("Laptop playback toolbar", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 730 });
  const options = page.getByText("Replay options", { exact: true });
  await expect(options).toBeVisible();
  const bar = page.locator(".replay-controls");
  const play = await page.getByRole("button", { name: "Play", exact: true }).boundingBox();
  expect((await bar.boundingBox())!.height).toBeLessThan(play!.height * 2);
  const graph = page.getByRole("region", { name: "Relationship map" });
  const zoom = await graph.getByLabel("Current zoom").boundingBox();
  const fit = await graph.getByRole("button", { name: "Fit graph" }).boundingBox();
  expect(zoom!.y).toBeLessThan(fit!.y + fit!.height);
  expect(zoom!.y).toBeGreaterThanOrEqual(fit!.y);
  await expect(page.getByRole("heading", { name: "Thread activity", level: 2 })).toBeVisible();
  await options.click();
  const follow = page.getByLabel("Follow cursor");
  await follow.uncheck();
  await page.setViewportSize({ width: 1200, height: 800 });
  await expect(follow).toBeFocused();
  await expect(follow).not.toBeChecked();
});
