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
  await expect(page.locator('.lane-index-axis [aria-current="step"]')).toHaveText("12");
  await jump.click();
  await number.fill("1");
  await number.press("Escape");
  await expect(jump).toBeFocused();
  await expect(slider).toHaveValue("12");
});

test("Thread isolation and restore", async ({ page }) => {
  const slider = page.getByLabel("Replay position");
  await slider.fill("12");
  const lane = page.getByRole("button", { name: "Filter by T2", exact: true });
  await lane.press("Enter");
  await expect(lane).toBeFocused();
  await expect(lane).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".lane-event.thread-0")).toHaveCount(0);
  await expect(page.locator(".lane-event.thread-1").first()).toBeVisible();
  await expect(slider).toHaveValue("12");
  await page.getByRole("button", { name: "Show events", exact: true }).click();
  const filter = page.getByLabel("Filter thread", { exact: true });
  await expect(filter.locator("option:checked")).toContainText("T2");
  await filter.selectOption({ index: 1 });
  await expect(lane).toHaveAttribute("aria-pressed", "false");
  await slider.fill("0");
  await page.getByRole("button", { name: "Show all threads" }).click();
  await expect(filter).toHaveValue("");
  await expect(slider).toHaveValue("0");
});

test("Thread overview navigation", async ({ page }) => {
  const trace = await readFixtureTrace(recording);
  const thread = trace.bundle.threads[1]!;
  const events = trace.orderedEvents.filter((event) => event.threadId === thread.id);
  const row = page.getByRole("button", { name: /First event for T2/ });
  await expect(row).toContainText(`${events.length} events`);
  // One strip per thread keeps the number of elements independent of the event count
  await expect(row.locator(".thread-marks")).toBeVisible();
  expect(await row.locator(".thread-marks *").count()).toBeLessThanOrEqual(1);
  await expect(page.locator(".lane-event")).toHaveCount(0);
  await row.click();
  await expect(page.getByLabel("Replay position")).toHaveValue(String(trace.orderedEvents.indexOf(events[0]!) + 1));
  await expect(page.locator(".lane-event.thread-1[aria-pressed=true]")).toHaveCount(1);
  await expect(row).toBeHidden();
});

test("Event and ruler alignment", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 820 });
  await page.getByLabel("Replay position").fill("12");
  const tick = page.locator('.lane-index-axis [aria-current="step"]');
  const event = page.locator(".lane-event[aria-pressed=true]");
  await expect(tick).toBeInViewport({ ratio: 1 });
  const column = (await tick.boundingBox())!;
  const selected = (await event.boundingBox())!;
  expect(Math.abs(column.x + column.width / 2 - selected.x - selected.width / 2)).toBeLessThan(1);
  const header = await page.locator(".lane-window").boundingBox();
  expect(column.y).toBeGreaterThanOrEqual(header!.y + header!.height - 1);
});

test("Rewind restores the first window", async ({ page }) => {
  const slider = page.getByLabel("Replay position");
  await slider.press("End");
  await expect(page.getByRole("button", { name: "Earlier window" })).toBeEnabled();
  await slider.press("Home");
  await expect(page.locator(".lane-index-axis > span").first()).toHaveText("1");
  await expect(page.locator(".lane-axis-scroll")).toHaveJSProperty("scrollLeft", 0);
});

test("Selected row on expansion", async ({ page }) => {
  await page.getByLabel("Replay position").fill("12");
  await page.getByRole("button", { name: "Show events", exact: true }).click();
  await expect(page.locator(".lane-event[aria-pressed=true]")).toBeInViewport({ ratio: .98 });
  await expect(page.locator('.recorded-row[aria-selected="true"]')).toBeInViewport({ ratio: .98 });
  await expect(page.getByRole("group", { name: "Recorded prefix filters" })).toContainText(/unverified/i);
});

test("Follow across compact views", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("Replay position").fill("12");
  await page.getByRole("group", { name: "Compact replay views" }).getByRole("button", { name: "Events", exact: true }).click();
  await expect(page.locator(".lane-event[aria-pressed=true]")).toBeInViewport({ ratio: .98 });
  const line = (await page.locator(".lane-cursor").boundingBox())!;
  const tick = (await page.locator('.lane-index-axis [aria-current="step"]').boundingBox())!;
  expect(Math.abs(line.x + line.width / 2 - tick.x - tick.width / 2)).toBeLessThan(1);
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

test("Cursor spans visible lanes", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 820 });
  await page.getByLabel("Replay position").fill("12");
  const cursor = page.locator(".lane-cursor");
  const tick = page.locator('.lane-index-axis [aria-current="step"]');
  const lanes = page.locator(".thread-lane");
  await expect(lanes).toHaveCount(2);
  await expect(cursor).toBeVisible();
  // Scrolled events must pass behind the thread filter
  await page.locator(".lane-axis-scroll").evaluate((el) => { el.scrollLeft = 110; el.scrollTop = 0; });
  const heading = page.locator(".lane-thread").first();
  expect(await heading.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })).toBe(true);
  await expect(cursor).toHaveAttribute("aria-hidden", "true");
  const line = (await cursor.boundingBox())!;
  const ruler = (await tick.boundingBox())!;
  const first = (await lanes.first().boundingBox())!;
  const last = (await lanes.last().boundingBox())!;
  expect(Math.abs(line.x + line.width / 2 - ruler.x - ruler.width / 2)).toBeLessThan(1);
  expect(line.y).toBeLessThanOrEqual(first.y);
  expect(line.y + line.height).toBeGreaterThanOrEqual(last.y + last.height - 1);
  await page.getByRole("button", { name: "Later window" }).click();
  await expect(cursor).toHaveCount(0);
  // A later window can offer a jump without revealing events ahead of the cursor
  await expect(page.locator(".lane-event")).toHaveCount(0);
  await page.getByRole("button", { name: "Show nearest match" }).click();
  await expect(tick).toHaveText("12");
});

test("Event columns and linked selection", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 820 });
  const trace = await readFixtureTrace(recording);
  const read = trace.orderedEvents.findIndex((event) => event.kind === "valueread") + 1;
  const write = trace.orderedEvents.findIndex((event) => event.kind === "valuewrite") + 1;
  expect(read).toBeGreaterThan(0);
  expect(write).toBeGreaterThan(read);
  const slider = page.getByLabel("Replay position");
  await slider.fill(String(write));
  await page.getByRole("button", { name: "Show events", exact: true }).click();
  const rows = page.getByRole("listbox", { name: "Recorded events" });
  const headers = rows.locator(".recorded-columns > span");
  await expect(headers).toHaveText(["Event", "Thread", "Operation", "Context", "Value"]);
  const readRow = rows.locator(`.recorded-row[data-event-index="${read}"]`);
  const writeRow = rows.locator(`.recorded-row[data-event-index="${write}"]`);
  const thread = trace.bundle.threads.find((item) => item.id === trace.orderedEvents[read - 1]!.threadId)!;
  await expect(readRow).toHaveAccessibleName(new RegExp(`Thread ${thread.nativeId}.*Read.*Context.*Value`));
  await expect(readRow.locator(".event-mark")).toHaveText("●");
  await expect(writeRow.locator(".event-mark")).toHaveText("■");
  const columnPositions = await headers.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().x));
  const rowPositions = await writeRow.locator(":scope > *").evaluateAll((items) => items.map((item) => item.getBoundingClientRect().x));
  expect(rowPositions).toHaveLength(5);
  for (const [index, x] of rowPositions.entries()) expect(Math.abs(x - columnPositions[index]!)).toBeLessThan(1);
  await writeRow.focus();
  await writeRow.press("Home");
  const first = rows.locator(".recorded-row").first();
  await expect(first).toBeFocused();
  const firstBounds = (await first.boundingBox())!;
  const headerBounds = (await rows.locator(".recorded-columns").boundingBox())!;
  expect(firstBounds.y).toBeGreaterThanOrEqual(headerBounds.y + headerBounds.height - 1);
  await readRow.click();
  await expect(slider).toHaveValue(String(read));
  const readLane = page.locator(`.lane-event[data-event-index="${read}"]`);
  await expect(readLane).toHaveAttribute("aria-pressed", "true");
  await expect(readLane).toHaveAccessibleName(/Read/);
  await expect(readRow).toHaveAttribute("aria-selected", "true");
  const otherLane = page.locator('.lane-event:not([aria-pressed="true"])').first();
  const otherIndex = await otherLane.getAttribute("data-event-index");
  await otherLane.click();
  await expect(slider).toHaveValue(otherIndex!);
  await expect(rows.locator(`.recorded-row[data-event-index="${otherIndex}"]`)).toHaveAttribute("aria-selected", "true");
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
