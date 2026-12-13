// What: Tests six-check summary, captured/pending reviews, and detector reports end to end.
// Why: Verifies browser-visible review outcomes, worker pending/failure handling, and detector provenance.
// Expected: Valid recordings render exact check states and detector reports; untrusted channels remain inert.

import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { heapChecks } from "../../../src/core/heap/recorded/checks";
import { readRecording } from "../../../src/core/recording/index";
import { systemChecks } from "../../../src/core/review/check-registry";
import { reviewRecording, reviewTimeline } from "../../../src/core/review/recording";
import { traceIndex } from "../../../src/core/trace/indexing";
import { reusedHeapTrace } from "../../fixtures/core/heap";
import { emptyNativeFixture, raceNativeFixture } from "../../fixtures/core/native";
import { recordingJson } from "../../fixtures/core/trace";
import { qualifyWaitPresentation, twoWaitRecording } from "../../fixtures/core/waits";
import { blockCaptureRequests, delayReview, expect, openApp, openAppWithEvents, openInspectorReview, settleReview, test, waitForReviewResult } from "../fixtures/app";

test.describe("Six checks", () => {
  const checkIds = ["heap-use-after-free", "double-free", "invalid-free", "data-race", "invalid-mutex-operation", "mutex-deadlock"];

  test("Shows separate reused allocation", async ({ page }) => {
    await blockCaptureRequests(page);
    const bundle = await reusedHeapTrace();
    const recording = await readRecording(recordingJson(bundle));
    if (!recording.timeline) throw new Error("Expected a validated timeline");
    const checks = heapChecks(recording.timeline);
    const outcome = checks["heap-use-after-free"];
    if (!outcome || outcome.status !== "finding") throw new Error("Expected the synthetic UAF witness");
    const review = reviewTimeline(recording.timeline);
    const result = { ...review, findings: [...outcome.findings], checks: systemChecks(checks) };
    await page.addInitScript((reply) => {
      class ReviewWorker {
        onmessage: ((event: { data: { kind: string; result: unknown } }) => void) | null = null;
        postMessage(): void { queueMicrotask(() => this.onmessage?.({ data: { kind: "ready", result: reply } })); }
        terminate(): void {}
      }
      Object.defineProperty(window, "Worker", { configurable: true, value: ReviewWorker });
    }, result);
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "synthetic-reuse.json", mimeType: "application/json",
      buffer: Buffer.from(recordingJson(bundle)) });
    const cursor = page.getByRole("slider", { name: "Replay position" });
    await cursor.fill("2");
    await openInspectorReview(page);
    await page.getByRole("region", { name: "Automatic review" }).getByRole("button", { name: "Use after free", exact: true }).click();
    const scene = page.getByRole("region", { name: "Interaction canvas" });
    await expect(scene.locator(".flow-object").first()).toContainText("Allocation generation alloc");
    const reused = scene.locator(".flow-related-object");
    await expect(reused).toContainText("Same-address allocation · generation reused");
    await expect(reused).toContainText("0x1000 to 0x1008 (exclusive)");
    await expect(reused).toContainText("Current occupancy is not established");
    await expect(scene).toContainText("Recorded pointer origin at the access: generation alloc");
    await reused.getByRole("button", { name: "Show allocation event" }).click();
    await expect(page.getByRole("region", { name: "Recorded event detail" })).toContainText("Heap allocation");
    await expect(scene.getByRole("heading", { name: "Use after free" })).toBeVisible();
    await page.getByRole("button", { name: "Back to replay", exact: true }).click();
    await expect(cursor).toHaveValue("2");
  });

  test("Shows six check states", async ({ page }) => {
    await blockCaptureRequests(page);
    const bundle = await emptyNativeFixture();
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "recording.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    const review = page.getByRole("region", { name: "Automatic review" });
    await expect(review.locator("[data-check-id]")).toHaveCount(6);
    for (const id of checkIds) {
      const row = review.locator(`[data-check-id="${id}"]`);
      await expect(row).toHaveCount(1);
      await expect(row).not.toHaveAttribute("data-status", "no-counterexample");
      await expect(row).not.toHaveAttribute("data-status", "finding");
      const reason = row.locator(".check-reason");
      await expect(reason).toBeHidden();
      await row.locator(":scope > summary").click();
      await expect(reason).toBeVisible();
      await expect(reason).not.toBeEmpty();
      await row.locator(":scope > summary").click();
    }
    await expect(page.getByText("Advanced · define a property")).toHaveCount(0);
    await expect(page.getByText("Saved operation models")).toHaveCount(0);
  });

  test("Explains failed wait sample", async ({ page }) => {
    await blockCaptureRequests(page);
    const bundle = await emptyNativeFixture();
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "recording.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ ...bundle, waitSamplingFailure: "sample-failed" })) });
    const row = page.getByRole("region", { name: "Automatic review" }).locator('[data-check-id="mutex-deadlock"]');
    await expect(row).toHaveAttribute("data-status", "incomplete");
    await expect(row).toContainText("Stopped-state sampling failed");
    await expect(row).not.toContainText("Finding");
  });
});

test.describe("Review captured recording", () => {
  test("Reviews captured imports without executing", async ({ page }) => {
    const paths = [
      "tests/fixtures/recordings/native-findings/c-lost-update-recording.json",
      "tests/fixtures/recordings/native-findings/rust-data-race-recording.json",
    ];
    let captures = 0;
    await page.route("**/api/runs**", (route) => {
      if (route.request().method() === "POST") captures++;
      return route.fulfill({ status: 503, json: { error: { code: "TEST_GUARD", message: "No target started." } } });
    });
    await openApp(page);
    for (const [index, path] of paths.entries()) {
      const text = await readFile(path, "utf8");
      const recording = await readRecording(text);
      const checks = reviewRecording(recording).checks;
      await page.locator("#recording-file").setInputFiles({ name: `captured-${index}.json`, mimeType: "application/json", buffer: Buffer.from(text) });
      const review = page.getByRole("region", { name: "Automatic review" });
      await expect(review.locator("[data-check-id]")).toHaveCount(6);
      for (const check of checks) {
        const row = review.locator(`[data-check-id="${check.id}"]`);
        await expect(row).toHaveAttribute("data-status", check.status);
        await expect(row.locator(":scope > summary small")).toContainText(String(check.evaluatedOccurrences));
      }
      await expect(page.getByLabel("Replay position")).toHaveValue("0");
      await expect(page.getByRole("group", { name: "Finding workspace" })).toBeHidden();
      if (index === 0) {
        await page.getByRole("button", { name: "Jump to first finding" }).click();
        await expect(page.getByRole("group", { name: "Finding workspace" })).toBeVisible();
      }
    }
    expect(captures).toBe(0);
  });
});

test.describe("Review pending", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); await delayReview(page); });

  test("Pending review holds first jump", async ({ page }) => {
    const bundle = await twoWaitRecording();
    await qualifyWaitPresentation(bundle);
    const recording = await readRecording(recordingJson(bundle));
    if (!recording.timeline) throw new Error("Expected a timeline");
    const check = recording.timeline.orderedEvents.find((event) => event.kind === "check" && event.passed === false);
    if (!check) throw new Error("Expected a failed check");
    const position = traceIndex(recording.timeline).eventPositions.get(check.id);
    if (position === undefined) throw new Error("Missing check position");
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "wait.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    const jump = page.getByRole("button", { name: "Jump to first finding" });
    const slider = page.getByLabel("Replay position");
    const review = page.getByRole("region", { name: "Automatic review" });
    await expect(review).toContainText("Reviewing recorded evidence");
    await expect(jump).toBeDisabled();
    await expect(jump).toHaveAccessibleDescription("Review in progress");
    const triangle = jump.locator("svg");
    await expect(triangle).toHaveCSS("color", await jump.evaluate(el => getComputedStyle(el).color));
    await slider.fill("5");
    await page.getByRole("tab", { name: "Review", exact: true }).click();
    await review.getByRole("button", { name: `Recorded failed check · process-unproved · Event ${position}` }).click();
    await expect(slider).toHaveValue(String(position));
    await page.getByRole("group", { name: "Finding workspace" }).getByRole("button", { name: "Back to replay" }).click();
    await expect(slider).toHaveValue("5");
    await waitForReviewResult(page);
    await settleReview(page, "release");
    await expect(jump).toBeEnabled();
    await expect(jump).not.toHaveAccessibleDescription("Review in progress");
    // Only an actionable finding gets a red triangle
    const [red, green, blue] = await triangle.evaluate(el => getComputedStyle(el).color.match(/\d+/g)!.map(Number));
    expect(red).toBeGreaterThan(Math.max(green!, blue!));
    await slider.fill("1");
    await jump.click();
    await expect(slider).toHaveValue(String(bundle.timeline.events.length));
    await expect(page.getByRole("status", { name: "Finding replay context" })).toContainText("snapshot is separate");
  });

  test("Failed review retains check navigation", async ({ page }) => {
    const bundle = await twoWaitRecording();
    await qualifyWaitPresentation(bundle);
    const recording = await readRecording(recordingJson(bundle));
    if (!recording.timeline) throw new Error("Expected a timeline");
    const check = recording.timeline.orderedEvents.find((event) => event.kind === "check" && event.passed === false);
    if (!check) throw new Error("Expected a failed check");
    const position = traceIndex(recording.timeline).eventPositions.get(check.id);
    if (position === undefined) throw new Error("Missing check position");
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "wait.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    const jump = page.getByRole("button", { name: "Jump to first finding" });
    await expect(jump).toBeDisabled();
    await settleReview(page, "fail");
    await expect(page.locator(".automatic-review-status")).toHaveText("The analysis worker stopped unexpectedly.");
    await expect(jump).toBeEnabled();
    await page.getByLabel("Replay position").fill("2");
    await jump.click();
    await expect(page.getByLabel("Replay position")).toHaveValue(String(position));
  });
});

test.describe("Detector report", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  async function showFindingContext(page: Page): Promise<void> {
    await page.getByRole("region", { name: "Finding focus" }).getByRole("button", { name: "Show context", exact: true }).click();
  }

  test("Detector thread namespace and caller source", async ({ page }) => {
    const { bundle } = await raceNativeFixture();
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "race.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    const canvas = page.getByRole("region", { name: "Interaction canvas", exact: true });
    const lanes = canvas.locator(".flow-lane");
    await expect(lanes).toHaveCount(2);
    await expect(lanes.nth(0)).toHaveClass(/detector-thread-/);
    await expect(lanes.nth(1)).toHaveClass(/detector-thread-/);
    // T1 and main previously hashed to the same color
    const colors = await lanes.evaluateAll((rows) => rows.map((row) => getComputedStyle(row).getPropertyValue("--thread-ink")));
    expect(new Set(colors).size).toBe(2);
    await expect(lanes.nth(0)).toContainText("NON-ATOMIC WRITE");
    await expect(canvas).toContainText("Detector thread colors are separate from native threads");

    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/native-findings/rust-data-race-recording.json");
    const second = canvas.locator(".flow-lane").nth(1);
    await expect(second).toContainText("write_volatile");
    await second.getByRole("button", { name: "Caller source", exact: true }).click();
    await expect(page.getByLabel("Selected recorded excerpt").locator("mark")).not.toBeEmpty();
    await expect(page.getByLabel("Replay position")).toHaveValue("0");
  });

  test("Retains race report configuration", async ({ page }) => {
    const { bundle, report } = await raceNativeFixture();
    const raw = { text: "", truncated: false };
    const builds = [["clang", "-fsanitize=thread", "source.c", "-o", "target"], ["rustc", "-Zsanitizer=thread", "source.rs"]];
    bundle.timeline.commandAudit = { scope: "directly-supervised", runId: bundle.timeline.runId, commands: [
      ...builds.map((argv) => ({ phase: "build" as const, argv })), { phase: "record", argv: ["target"] },
    ] };
    const evidence = { ...bundle, observationProfile: "observe-tsan", captureOptions: { profile: "observe-tsan", deadlineMs: 5000 },
      targetEnv: [["WL_CASE", "sample"]], rawChannels: { events: raw, native: raw, tsan: { text: report.raw, truncated: false } } };
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "report.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(evidence)) });
    await page.getByRole("button", { name: "Jump to first finding", exact: true }).click();
    await showFindingContext(page);
    const panel = page.getByRole("region", { name: "Detector reports" });
    await expect(panel).toContainText("worker");
    const configuration = panel.getByText("Recorded tool configuration", { exact: true }).locator("..");
    await expect(configuration).not.toHaveAttribute("open", "");
    await configuration.locator("summary").click();
    await expect(configuration).toContainText("Capture profile · observe-tsan");
    await expect(configuration).toContainText(bundle.timeline.toolchain);
    await expect(configuration.locator("pre")).toHaveText(JSON.stringify(builds, null, 2));
    const rawReport = panel.getByText("Raw detector report", { exact: true }).locator("..");
    await rawReport.locator("summary").click();
    await expect(rawReport.locator("pre")).toHaveText(report.raw);
    await page.getByText("Recording details", { exact: true }).click();
    await expect(page.locator(".recording-metadata")).toContainText("ThreadSanitizer in this execution · enabled");
    await expect(page.locator(".recording-metadata")).toContainText("WL_CASE=sample");
  });

  test("Detector channel provenance and inert raw channels", async ({ page }) => {
    const { bundle, report } = await raceNativeFixture();
    const rawChannels = {
      events: { text: "<img src=x onerror=alert(1)>\n", truncated: false },
      native: { text: "partial native observation", truncated: true },
      tsan: { text: report.raw, truncated: false },
    };
    bundle.output.stderr = "Application error output\n";
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "dedicated-channel.json", mimeType: "application/json", buffer: Buffer.from(recordingJson({ ...bundle, rawChannels })) });
    const scene = page.getByRole("region", { name: "Finding focus" });
    await expect(scene).toContainText("separate detector channel");
    await expect(scene).toContainText("not authenticated");
    await page.getByRole("button", { name: "Jump to first finding", exact: true }).click();
    await showFindingContext(page);
    const panel = page.getByRole("region", { name: "Detector reports" });
    await expect(panel).toContainText("captured separately from standard error");
    await panel.getByText("Recorded channels", { exact: true }).click();
    const native = panel.getByText("Raw lock observations · entire capture · partial", { exact: true }).locator("..");
    await expect(native).not.toHaveAttribute("open", "");
    await native.locator("summary").click();
    await expect(native).toContainText(/untrusted/i);
    await expect(native.locator("pre")).toHaveText("partial native observation");
    const events = panel.getByText("Raw event stream · entire capture", { exact: true }).locator("..");
    await events.locator("summary").click();
    await expect(events.locator("pre")).toContainText("<img src=x onerror=alert(1)>");
    await expect(events.locator("img")).toHaveCount(0);
  });

  test("Access frames first", async ({ page }) => {
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/native-findings/rust-data-race-recording.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await page.getByRole("button", { name: "Jump to first finding", exact: true }).click();
    const scene = page.getByRole("region", { name: "Finding focus" });
    const context = scene.getByRole("button", { name: "Show context" });
    await expect(scene.getByRole("heading", { name: "Reported data race", exact: true })).toBeInViewport({ ratio: 1 });
    await context.click();
    const panel = page.getByRole("region", { name: "Detector reports" });
    const stacks = panel.getByRole("region", { name: /stack frames$/ });
    await expect(stacks.nth(0).locator("ul > li")).toHaveCount(2);
    await expect(stacks.nth(0).locator("ul > li").nth(0)).toContainText("mx_race_c");
    await expect(stacks.nth(1).locator("ul > li").nth(0)).toContainText("write_volatile");
    const full = stacks.nth(1).getByText("All 26 stack frames", { exact: true }).locator("..");
    await expect(full).not.toHaveAttribute("open", "");
    await full.locator("summary").click();
    await expect(full.locator("ol > li")).toHaveCount(26);
    await expect(full.locator("ol > li").first()).toContainText("write_volatile");
    await expect(full.locator("ol > li").last()).toContainText("main");
  });
});
