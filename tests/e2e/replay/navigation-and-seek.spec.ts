// What: Tests replay seek cancellation, event navigation, snapshot jumps, pinned resources, and unproved replay gates.
// Why: Verifies keyboard/mouse event navigation, pinned resource history, snapshot jumps, and provenance boundaries.
// Expected: Navigation stays deterministic, pinned resources track accesses accurately, and unproved proofs fail closed.

import { validateTrace } from "../../../src/core/trace";
import { contextRecording, raceNativeFixture, setFixtureCPreflight, setFixtureProcessV2 } from "../../fixtures/core/native";
import { journalFindingRecording, readFixtureData, readFixtureTrace, recordingJson } from "../../fixtures/core/trace";
import { qualifyWaitPresentation, twoWaitRecording } from "../../fixtures/core/waits";
import { blockCaptureRequests, expect, openApp, openAppWithEvents, test } from "../fixtures/app";

test.describe("Frame seek", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Keyboard cancels seek", async ({ page }) => {
    const path = "tests/fixtures/recordings/follow-c-host.json";
    const trace = await readFixtureTrace(path);
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles(path);
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await page.getByRole("button", { name: "Next", exact: true }).click();
    const focused = await page.evaluate((last) => {
      const slider = document.querySelector<HTMLInputElement>('input[aria-label="Replay position"]')!;
      const tracked = window as Window & { pendingSeekFrame?: FrameRequestCallback };
      const original = window.requestAnimationFrame;
      window.requestAnimationFrame = (callback) => { tracked.pendingSeekFrame = callback; return 2147483647; };
      try {
        for (const position of [2, last]) {
          slider.value = String(position);
          slider.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } finally {
        window.requestAnimationFrame = original;
      }
      const lane = document.querySelector<HTMLButtonElement>('.lane-event[data-event-index="2"]');
      if (!lane) return false;
      lane.focus();
      return true;
    }, trace.orderedEvents.length);
    expect(focused).toBe(true);
    await page.keyboard.press("Enter");
    await page.evaluate(() => {
      const tracked = window as Window & { pendingSeekFrame?: FrameRequestCallback };
      tracked.pendingSeekFrame?.(performance.now());
      delete tracked.pendingSeekFrame;
    });
    await expect(page.locator(".replay-position")).toHaveText(`2 / ${trace.orderedEvents.length} events`);
    await expect(page.locator('.lane-event[data-event-index="2"]')).toBeFocused();
  });
});

test.describe("Replay event navigation", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  const eventFile = "tests/fixtures/recordings/follow-c-host.json";

  test("value event keyboard navigation", async ({ page }) => {
    await openApp(page);
    await page.locator("#recording-file").setInputFiles(eventFile);
    const cursor = page.getByLabel("Replay position");
    await expect(cursor).toBeEnabled();
    await cursor.fill("7");
    await page.getByRole("button", { name: "Show events" }).click();
    const rows = page.getByRole("listbox", { name: "Recorded events" });
    const row = (index: number) => rows.locator(`.recorded-row[data-event-index="${index}"]`);
    await expect(row(7)).toHaveAttribute("aria-selected", "true");
    await row(7).focus();
    await page.keyboard.press("ArrowUp");
    await expect(row(6)).toBeFocused();
    await expect(cursor).toHaveValue("7");
    await expect(rows.locator('.recorded-row[tabindex="0"]')).toHaveCount(1);
    await page.keyboard.press("ArrowDown");
    await expect(row(7)).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect(cursor).toHaveValue("6");
    await expect(row(6)).toBeFocused();
    await expect(row(7)).toHaveCount(0);
  });

  test("value reveal after opening and filtering", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await openApp(page);
    await page.locator("#recording-file").setInputFiles(eventFile);
    const cursor = page.getByLabel("Replay position");
    await expect(cursor).toBeEnabled();
    const end = await cursor.getAttribute("max");
    await cursor.fill(end!);
    await page.getByRole("button", { name: "Show events" }).click();
    const rows = page.getByRole("listbox", { name: "Recorded events" });
    const selected = rows.locator('.recorded-row[aria-selected="true"]');
    const fullyVisible = () => selected.evaluate((node) => {
      const parent = node.parentElement!.getBoundingClientRect();
      const row = node.getBoundingClientRect();
      const header = node.parentElement!.querySelector(".recorded-columns")!.getBoundingClientRect();
      return row.top >= header.bottom - 1 && row.bottom <= parent.bottom + 1;
    });
    await expect(selected).toHaveAttribute("data-event-index", end!);
    await expect.poll(fullyVisible).toBe(true);
    await rows.evaluate((node) => { node.scrollTop = 0; });
    const search = page.getByLabel("Search recorded names and sites");
    await search.fill("no matching recorded event");
    await expect(selected).toHaveCount(0);
    await search.fill("");
    await expect(selected).toHaveCount(1);
    await expect.poll(fullyVisible).toBe(true);
  });

  test("Next finding after manual seek", async ({ page }) => {
    const { bundle } = await raceNativeFixture();
    const failed = bundle.timeline.events.findIndex((event) => event.kind === "check" && event.passed === false) + 1;
    expect(failed).toBeGreaterThan(5);
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "mixed-findings.json", mimeType: "application/json",
      buffer: Buffer.from(recordingJson(bundle)) });
    await expect(page.getByRole("region", { name: "Automatic review" })).toContainText("recorded failed check · process-unproved");
    const cursor = page.getByLabel("Replay position");
    await cursor.fill("5");
    await page.getByText("More navigation", { exact: true }).click();
    await page.getByRole("button", { name: "Next finding", exact: true }).click();
    await expect(cursor).toHaveValue(String(failed));
    await expect(page.locator(".replay-more-body")).toBeHidden();
  });

  test("Keeps source open across replay controls", async ({ page }) => {
    const bundle = await journalFindingRecording();
    const trace = await validateTrace(JSON.stringify(bundle.timeline));
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "journal.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(bundle)) });
    await page.getByRole("region", { name: "Automatic review" }).getByRole("button", { name: /Mutex unlock rejected for missing ownership/ }).first().click();
    const sourceEvent = trace.orderedEvents.findIndex((event) => event.siteId === "s1") + 1;
    expect(Number(await page.getByLabel("Replay position").inputValue())).toBeGreaterThanOrEqual(sourceEvent);
    const detail = page.getByRole("region", { name: "Recorded event detail" });
    await detail.getByRole("button", { name: /Show recorded source/ }).click();
    const excerpt = page.getByLabel("Selected recorded excerpt").locator("mark");
    const source = page.getByLabel("Recorded source", { exact: true });
    await expect(excerpt).toBeVisible();
    await expect(source).toBeVisible();
    const sourceText = await excerpt.textContent();
    await page.getByLabel("Follow cursor").uncheck();
    await expect(source).toBeVisible();
    await expect(excerpt).toHaveText(sourceText!);
    await page.getByLabel("Follow cursor").check();
    await expect(excerpt).toBeVisible();
  });
});

test.describe("Snapshot jump", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Snapshot jump at timeout restores cursor", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    const bundle = await twoWaitRecording();
    bundle.timeline.supervisor = { termination: "timeout", code: null, completeness: "incomplete", reason: null };
    await qualifyWaitPresentation(bundle);
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "wait.json", mimeType: "application/json",
      buffer: Buffer.from(recordingJson(bundle)) });
    await expect(page.getByRole("region", { name: "Automatic review" }).locator('[data-check-id="mutex-deadlock"]'))
      .toHaveAttribute("data-status", "incomplete");
    const replay = page.getByLabel("Replay position");
    const lanes = page.getByRole("region", { name: "Supervisor snapshot lanes" });
    const step = lanes.getByLabel("Snapshot evidence step");
    const scene = page.getByRole("region", { name: "Finding focus" });
    const status = page.getByRole("status", { name: "Finding replay context" });
    const jump = page.getByRole("button", { name: "Jump to first finding", exact: true });
    const workspace = page.getByRole("group", { name: "Finding workspace" });
    const matrix = workspace.getByRole("button", { name: "Wait matrix" });
    const boundary = String(bundle.timeline.events.length);

    await expect(replay).toHaveValue("0");
    await expect(workspace).toBeHidden();
    await lanes.getByRole("button", { name: "Show replay timeline" }).click();
    await replay.fill("5");
    await jump.click();
    await expect(replay).toHaveValue(boundary);
    await expect(lanes).toBeHidden();
    await matrix.click();
    await expect(step).toHaveValue("1");
    await expect(status).toContainText(`Event ${boundary} is the last retained replay event`);
    await expect(status).toContainText("snapshot is separate");
    await step.fill("2");
    await jump.click();
    await expect(step).toHaveValue("1");
    await expect(scene.getByRole("heading", { name: "Wait cycle diagnostic · process-unproved", exact: true })).toBeFocused();
    await workspace.getByRole("button", { name: "Back to replay" }).click();
    await expect(replay).toHaveValue("5");
  });
});

test.describe("Replay recorded focus", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Pinned resource history", async ({ page }) => {
    const path = "tests/fixtures/recordings/follow-c-host.json";
    const trace = await readFixtureTrace(path);
    const first = trace.orderedEvents.find((event) => event.kind === "valueread" && event.resourceInstanceId)!;
    const instance = trace.bundle.resourceInstances.find((item) => item.id === first.resourceInstanceId)!;
    const resource = trace.bundle.resources.find((item) => item.id === instance.resourceId)!;
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles(path);
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    const graph = page.getByRole("region", { name: "Relationship map" });
    await graph.locator(`.node-select[data-evidence-id="${resource.id}"]`).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("region", { name: "Recorded event detail" }).getByRole("button", { name: "Pin resource" }).click();
    const history = page.getByRole("region", { name: "Pinned subject" });
    await expect(history).toContainText(resource.name);
    await expect(history).toContainText(instance.id);
    await expect(history).toContainText(/no observations at this cursor/i);
    const nextAccess = page.getByRole("button", { name: "Next access" });
    await nextAccess.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".replay-position")).toHaveText(`${trace.orderedEvents.indexOf(first) + 1} / ${trace.orderedEvents.length} events`);
    await expect(nextAccess).toBeFocused();
    await page.keyboard.press("Enter");
    const second = trace.orderedEvents.find((event, index) => index > trace.orderedEvents.indexOf(first) && event.resourceInstanceId === instance.id && ["valueread", "valuewrite"].includes(event.kind))!;
    await expect(page.locator(".replay-position")).toHaveText(`${trace.orderedEvents.indexOf(second) + 1} / ${trace.orderedEvents.length} events`);
    await page.getByRole("button", { name: "Previous access" }).click();
    await expect(page.locator(".replay-position")).toHaveText(`${trace.orderedEvents.indexOf(first) + 1} / ${trace.orderedEvents.length} events`);
    await expect(history).toContainText(first.value!);
    await history.getByRole("button", { name: "Unpin" }).click();
    await expect(page.locator('.pinned-subject[aria-label="Pinned subject"]')).toBeHidden();
  });

  test("Resource instance selection", async ({ page }) => {
    const raw = await readFixtureData("tests/fixtures/recordings/follow-c-host.json");
    const instance = raw.resourceInstances.find((item) => raw.events.some((event) => event.resourceInstanceId === item.id && event.kind === "valueread"))!;
    raw.resourceInstances.push({ ...instance, id: "second-instance" });
    await validateTrace(JSON.stringify(raw));
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "multiple.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(raw)) });
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await page.getByRole("region", { name: "Relationship map" }).locator(`.node-select[data-evidence-id="${instance.resourceId}"]`).focus();
    await page.keyboard.press("Enter");
    const detail = page.getByRole("region", { name: "Recorded event detail" });
    await expect(detail.getByRole("button", { name: "Pin resource" })).toBeDisabled();
    await detail.getByLabel("Resource instance").selectOption("second-instance");
    await detail.getByRole("button", { name: "Pin resource" }).click();
    const history = page.getByRole("region", { name: "Pinned subject" });
    await expect(history).toContainText("second-instance");
    await expect(history).toContainText(/not captured in this recording/i);
    await expect(page.getByRole("button", { name: "Next access" })).toBeDisabled();
  });
});

test.describe("Replay unproved", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Unproved imported replay", async ({ page }) => {
    const { trace } = await contextRecording();
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({
      name: "unproved.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(trace.envelope)),
    });
    const replay = page.locator(".replay-workspace:visible");
    const position = (id: string) => String(trace.orderedEvents.findIndex((event) => event.id === id) + 1);
    const slider = replay.getByLabel("Replay position");
    const detail = replay.getByRole("region", { name: "Recorded event detail" });
    const diagnostic = replay.getByRole("status", { name: "Replay evidence" });
    await expect(diagnostic).toContainText("Diagnostic replay · process coverage is unproved");
    await expect(diagnostic).not.toContainText("Producer-consistent");
    await replay.getByRole("button", { name: "Next", exact: true }).click();
    await expect(slider).toHaveValue("1");
    await expect(replay.locator('[data-filter="crossing"]')).toBeDisabled();
    await slider.fill(position("e4"));
    await expect(detail).toContainText("Lock context is unavailable");
    await expect(replay.getByRole("button", { name: "Follow interaction" })).toBeDisabled();
    await slider.fill(position("e10"));
    await expect(detail).toContainText("Recorded failure · process-unproved");
    const filter = replay.locator('[data-filter="finding"]');
    await filter.click();
    await expect(replay.locator(".recorded-row")).toHaveCount(1);
    await filter.click();
    const jump = page.getByRole("button", { name: "Jump to first finding" });
    await slider.fill("1");
    await jump.click();
    await expect(slider).toHaveValue(position("e10"));
    await expect(replay.locator(".edge-recorded-call, .node-role, .transfer-token")).toHaveCount(0);
  });

  test("Mismatched proof is not called consistent", async ({ page }) => {
    const { trace } = await contextRecording();
    trace.envelope.timeline.origin = "native-recording";
    await setFixtureCPreflight(trace.envelope);
    await setFixtureProcessV2(trace.envelope);
    trace.envelope.buildProofV2!.manifest.launch = "f".repeat(64);
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({
      name: "mismatched.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(trace.envelope)),
    });
    const diagnostic = page.getByRole("status", { name: "Replay evidence" });
    await expect(diagnostic).toContainText("process coverage is unproved");
    await expect(diagnostic).not.toContainText("Producer-consistent");
  });
});
