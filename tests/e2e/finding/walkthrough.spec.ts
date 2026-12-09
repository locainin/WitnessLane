// What: Tests guided finding walkthroughs across native recordings (wait cycles, race reports, narrow viewports, negative cases).
// Why: Verifies browser-visible walkthrough controls, step navigation, cursor preservation, and error handling end to end.
// Expected: Every walkthrough matches its documented contract and fails closed on invalid or missing reports.

import { readFile } from "node:fs/promises";
import { validateRecording } from "../../../src/core/recording/index";
import { parseNativeWaitReport } from "../../../src/core/wait/native/analysis";
import { emptyNativeFixture, raceNativeFixture } from "../../fixtures/core/native";
import { recordingJson } from "../../fixtures/core/trace";
import { twoWaitRecording } from "../../fixtures/core/waits";
import { blockCaptureRequests, expect, openAppWithEvents as openApp, test } from "../fixtures/app";

const racePath = "tests/fixtures/recordings/native-findings/rust-data-race-recording.json";

test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

for (const viewport of [{ width: 1366, height: 768 }, { width: 390, height: 844 }]) {
  test(`Wait steps keep controls in place ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const bundle = await twoWaitRecording();
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({ name: "qualified-wait.json", mimeType: "application/json",
      buffer: Buffer.from(recordingJson(bundle)) });
    const scene = page.getByRole("region", { name: "Finding focus" });
    const controls = scene.getByRole("group", { name: "Finding walkthrough controls" });
    const next = controls.getByRole("button", { name: "Next step" });
    const previous = controls.getByRole("button", { name: "Previous step" });
    const position = page.getByRole("slider", { name: "Replay position" });
    await controls.scrollIntoViewIfNeeded();
    await expect(controls).toBeInViewport({ ratio: 1 });
    const initial = await controls.boundingBox();
    for (const [button, step] of [[next, 2], [next, 3], [previous, 2], [previous, 1]] as const) {
      await expect(button).toBeInViewport({ ratio: 1 });
      await button.click();
      await expect(scene.getByRole("status", { name: "Finding walkthrough step" })).toContainText(`Step ${step} of 3`);
      await expect(controls).toBeInViewport({ ratio: 1 });
      expect(Math.abs((await controls.boundingBox())!.y - initial!.y)).toBeLessThanOrEqual(1);
      await expect(position).toHaveValue("0");
    }
    await expect(next).toBeFocused();
  });
}

test("Wait finding opens in focus", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  const bundle = await twoWaitRecording();
  await openApp(page);
  await page.locator("#recording-file").setInputFiles({ name: "qualified-wait.json", mimeType: "application/json",
    buffer: Buffer.from(recordingJson(bundle)) });
  const scene = page.getByRole("region", { name: "Finding focus" });
  const review = page.getByRole("region", { name: "Automatic review" });
  const heading = scene.getByRole("heading", { name: "Wait cycle diagnostic · process-unproved", exact: true });
  const next = scene.getByRole("button", { name: "Next step", exact: true });
  const position = page.getByLabel("Replay position");

  await expect(heading).toBeInViewport({ ratio: 1 });
  await expect(scene).toContainText("Supervisor snapshot · process-unproved");
  await expect(next).toBeInViewport({ ratio: 1 });
  const edges = scene.locator(".wait-cycle-edge");
  await expect(edges).toHaveCount(2);
  await expect(edges.first()).toHaveAttribute("aria-current", "step");

  await next.click();
  await review.getByRole("button", { name: "Wait cycle diagnostic · process-unproved · 1 of 2", exact: true }).click();
  await expect(heading).toBeFocused();
  await expect(scene.getByRole("status", { name: "Finding walkthrough step" })).toContainText("Step 2 of");
  await expect(position).toHaveValue("0");

  await scene.getByRole("button", { name: "Show context" }).click();
  await expect(page.getByText("Raw detector report", { exact: true })).toBeVisible();
  await expect(position).toHaveValue("0");
});

test("Wait focus fits a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("witnesslane.theme", "light"));
  const bundle = await twoWaitRecording();
  await openApp(page);
  await page.locator("#recording-file").setInputFiles({ name: "qualified-wait.json", mimeType: "application/json",
    buffer: Buffer.from(recordingJson(bundle)) });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const scene = page.getByRole("region", { name: "Finding focus" });
  await scene.scrollIntoViewIfNeeded();
  await expect(scene.getByRole("heading", { name: "Wait cycle diagnostic · process-unproved", exact: true })).toBeInViewport({ ratio: 1 });
  await expect(scene.getByRole("group", { name: "Finding walkthrough controls" })).toBeInViewport({ ratio: 1 });
  expect(await scene.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(await scene.evaluate((node) => node.clientWidth));
});

test("Restore report step", async ({ page }) => {
  await openApp(page);
  await page.locator("#recording-file").setInputFiles(racePath);
  const scene = page.getByRole("region", { name: "Finding focus" });
  const canvas = page.getByRole("region", { name: "Interaction canvas", exact: true });
  const status = scene.getByRole("status", { name: "Finding walkthrough step" });
  await scene.getByRole("button", { name: "Next step", exact: true }).click();
  await expect(status).toContainText("Step 2 of");
  await expect(canvas).toContainText("Reported data race");
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(canvas).toContainText("Diagnostic replay");
  const position = await page.getByLabel("Replay position").inputValue();
  await page.getByRole("button", { name: "Jump to first finding", exact: true }).click();
  await expect(status).toContainText("Step 2 of");
  await expect(canvas).toContainText("Reported data race");
  await expect(page.getByLabel("Replay position")).toHaveValue(position);
});

test("Report preserves cursor", async ({ page }) => {
  const recording = await validateRecording(await readFile(racePath, "utf8"));
  if (recording.kind !== "native") throw new Error("Expected a native recording");
  const report = recording.trace.reports.find((item) => item.kind === "data-race");
  if (!report || report.kind !== "data-race") throw new Error("Missing race report");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openApp(page);
  await page.locator("#recording-file").setInputFiles(racePath);
  await expect(page.getByRole("region", { name: "Finding focus" })).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  const position = page.getByLabel("Replay position");
  const originalPosition = await position.inputValue();
  await page.getByRole("tablist", { name: "Inspector views" }).getByRole("tab", { name: "Review" }).click();
  const scene = page.getByRole("region", { name: "Finding focus" });
  const status = scene.getByRole("status", { name: "Finding walkthrough step" });
  const previous = scene.getByRole("button", { name: "Previous step", exact: true });
  const next = scene.getByRole("button", { name: "Next step", exact: true });
  const diagram = scene.locator(".finding-accesses");
  const rows = diagram.locator(".finding-access");
  await expect(scene).toContainText("Reported data race");
  await expect(status).toContainText(`Step 1 of ${report.accesses.length + 1}`);
  await expect(previous).toBeDisabled();
  await expect(rows.nth(0)).toHaveAttribute("aria-current", "step");
  await next.focus();
  await page.keyboard.press("ArrowRight");
  await expect(status).toContainText(`Step 2 of ${report.accesses.length + 1}`);
  await expect(rows.nth(1)).toHaveAttribute("aria-current", "step");
  await rows.first().getByRole("button").click();
  await expect(page.getByLabel("Selected recorded excerpt").locator("mark")).not.toBeEmpty();
  for (let step = 2; step < report.accesses.length; step++) await next.click();
  await next.click();
  await expect(status).toContainText(`Step ${report.accesses.length + 1} of ${report.accesses.length + 1}`);
  await expect(diagram).toHaveAttribute("data-step", "shared");
  await expect(next).toBeDisabled();
  await expect(position).toHaveValue(originalPosition);
  await previous.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(rows.last()).toHaveAttribute("aria-current", "step");
  const { bundle: replacementRace } = await raceNativeFixture();
  await page.locator("#recording-file").setInputFiles({ name: "second-race.json", mimeType: "application/json",
    buffer: Buffer.from(recordingJson(replacementRace)) });
  await expect(status).toContainText("Step 1 of");
  await expect(previous).toBeDisabled();
});

test("Qualified wait walkthrough", async ({ page }) => {
  const bundle = await twoWaitRecording();
  const recording = await validateRecording(JSON.stringify(bundle));
  if (recording.kind !== "native") throw new Error("Expected a native recording");
  const report = recording.trace.reports.find((item) => item.kind === "active-wait-cycle");
  if (!report || report.kind !== "active-wait-cycle") throw new Error("Missing wait report");
  const cycle = parseNativeWaitReport(report.raw, new Set(recording.trace.bundle.siteMap.map((site) => site.id)),
    recording.trace.envelope.rawChannels?.native.text);
  if (!cycle) throw new Error("Missing wait cycle");
  await openApp(page);
  await page.locator("#recording-file").setInputFiles({ name: "qualified-wait.json", mimeType: "application/json",
    buffer: Buffer.from(recordingJson(bundle)) });
  const scene = page.getByRole("region", { name: "Finding focus" });
  const status = scene.getByRole("status", { name: "Finding walkthrough step" });
  const next = scene.getByRole("button", { name: "Next step", exact: true });
  const previous = scene.getByRole("button", { name: "Previous step", exact: true });
  const diagram = scene.getByRole("figure", { name: "Observed wait cycle" });
  const rows = diagram.locator(".wait-cycle-edge");
  for (const [index, edge] of cycle.edges.entries()) {
    await expect(status).toContainText(`Step ${index + 1} of ${cycle.edges.length + 1}`);
    await expect(rows.nth(index)).toHaveAttribute("aria-current", "step");
    await expect(status).toContainText(`Thread ${edge.waiterTid}`);
    if (index === 0) {
      await rows.first().getByRole("button", { name: /Show request source/ }).click();
      await expect(page.getByLabel("Selected recorded excerpt").locator("mark")).not.toBeEmpty();
    }
    await next.click();
  }
  await expect(status).toContainText(`Step ${cycle.edges.length + 1} of ${cycle.edges.length + 1}`);
  await expect(diagram).toHaveAttribute("data-step", "cycle");
  await expect(next).toBeDisabled();
  await expect(page.getByLabel("Replay position")).toHaveValue("0");
  await previous.click();
  await expect(rows.last()).toHaveAttribute("aria-current", "step");
});

test("Missing report steps", async ({ page }) => {
  await openApp(page);
  const empty = await emptyNativeFixture();
  for (const input of [
    { name: "empty-native.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(empty)) },
    "tests/fixtures/recordings/native-findings/c-lost-update-recording.json",
  ]) {
    await page.locator("#recording-file").setInputFiles(input);
    await expect(page.getByRole("region", { name: "Detector reports" }))
      .toContainText("Detector results are withheld; raw diagnostics remain available.");
    await expect(page.getByRole("button", { name: "Next step", exact: true })).toHaveCount(0);
  }
  const invalid = JSON.parse(await readFile(racePath, "utf8"));
  invalid.reports[0].sha256 = "0".repeat(64);
  await page.locator("#recording-file").setInputFiles({ name: "invalid-report.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(invalid)) });
  await expect(page.locator("#status")).toContainText(/recording could not be opened|invalid/i);
  await expect(page.getByRole("button", { name: "Next step", exact: true })).toHaveCount(0);
});
