// Check navigation and filtering against a real multi-thread recording
import { event, fixture, readFixtureTrace, recordingJson } from "../../fixtures/core/trace";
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

test("Search and advance through matches", async ({ page }) => {
  await page.getByRole("button", { name: "Show events", exact: true }).click();
  const search = page.getByLabel("Search recorded names and sites");
  const slider = page.getByLabel("Replay position");
  const trace = await readFixtureTrace(recording);
  const thread = trace.bundle.threads[1]!;
  const matches = trace.orderedEvents.flatMap((event, i) => event.threadId === thread.id ? [i + 1] : []);
  await search.fill(thread.nativeId);
  const jump = page.getByRole("button", { name: `Jump to event ${matches[0]}`, exact: true });
  await expect(jump).toBeVisible();
  await expect(page.locator(".recorded-columns")).toBeHidden();
  await jump.click();
  await expect(slider).toHaveValue(String(matches[0]));
  await expect(page.locator('.recorded-row[aria-selected="true"]')).toBeFocused();
  await search.press("Enter");
  await expect(slider).toHaveValue(String(matches[1]));
  await expect(search).toBeFocused();
  await search.fill("no such site");
  await search.press("Enter");
  await expect(slider).toHaveValue(String(matches[1]));
  await expect(page.getByText(/No events match/)).toBeVisible();
  await expect(jump).toBeHidden();
});

test("Zero-count filters stay keyboard accessible", async ({ page }) => {
  await page.getByLabel("Replay position").fill("12");
  await page.getByRole("button", { name: "Show events", exact: true }).click();
  const filters = page.getByRole("group", { name: "Recorded prefix filters" });
  const disclosure = filters.getByText(/Other filters/, { exact: false });
  const atomic = filters.locator('[data-filter="atomic"]');
  await expect(atomic).toBeHidden();
  await disclosure.focus();
  await disclosure.press("Enter");
  await expect(atomic).toBeVisible();
  await atomic.focus();
  await atomic.press("Space");
  await expect(atomic).toHaveAttribute("aria-pressed", "true");
  await expect(atomic).toBeFocused();
  await disclosure.press("Enter");
  await expect(atomic).toBeVisible();
  await atomic.focus();
  await atomic.press("Space");
  await expect(atomic).toBeHidden();
  await expect(disclosure).toBeFocused();
});

test("Large recording keeps bounded windows", async ({ page }) => {
  const trace = await fixture();
  trace.threads = [trace.threads[0]!];
  trace.calls = [];
  trace.relations = [];
  trace.supervisor.completeness = "incomplete";
  trace.events = Array.from({ length: 520 }, (_, index) => event(`large-${index + 1}`, trace.threads[0]!.id,
    String(index + 1), String(index + 1), "valueread", "s1", null, { value: String(index) }));
  await page.locator("#recording-file").setInputFiles({ name: "large.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(trace)) });
  const slider = page.getByLabel("Replay position");
  await expect(slider).toHaveAttribute("max", "520");
  await slider.fill("520");
  await page.getByRole("button", { name: "Show events", exact: true }).click();
  const rows = page.locator(".recorded-row");
  await expect(rows).toHaveCount(500);
  await expect(page.locator(".recorded-head")).toContainText("Latest 500 shown");
  await expect(rows.first()).toHaveAttribute("data-event-index", "21");
  await expect(rows.last()).toHaveAttribute("data-event-index", "520");
  await expect(page.locator(".lane-index-axis > span")).toHaveCount(16);
  expect(await page.locator(".lane-event").count()).toBeLessThanOrEqual(16);
  // Stepping through a full window must leave unrelated rows untouched
  const untouched = await rows.nth(200).evaluateHandle((row) => {
    const changes: MutationRecord[] = [];
    new MutationObserver((batch) => changes.push(...batch)).observe(row, { attributes: true });
    return { row, changes };
  });
  await slider.press("ArrowLeft");
  await expect(rows.last()).toHaveAttribute("data-event-index", "519");
  expect(await untouched.evaluate(({ row, changes }) => row.isConnected && changes.length === 0)).toBe(true);
  await slider.fill("10");
  await expect(rows).toHaveCount(10);
  await expect(rows.first()).toHaveAttribute("data-event-index", "1");
});
