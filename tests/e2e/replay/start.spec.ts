// What: E2E tests for starting replay sessions, capture handoff, retry flows, and initial state.
// Why: Protects replay bootstrap, error presentation, pause-at-failure, and capture-to-replay transitions.
// Expected: Valid starts render exact state; expired inspections refresh, and malformed starts fail closed.

import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { readRecording } from "../../../src/core/recording/index";
import { type ValidatedTrace } from "../../../src/core/trace";
import { recordingJson, readFixtureTrace } from "../../fixtures/core/trace";
import { blockCaptureRequests, expect, openApp, test, uploadSource } from "../fixtures/app";

test.describe("Replay start", () => {
  interface RunRequest {
    inspectionId: string;
    expectedSourceHash: string;
    clientRequestId: string;
    expectedWorkerGeneration?: string;
  }

  interface Example {
    source: string;
    text: string;
    trace: ValidatedTrace;
  }

  function gate(): { waiting: Promise<void>; release: () => void } {
    let release = (): void => {};
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    return { waiting, release };
  }

  async function example(host: "c" | "rust" = "c"): Promise<Example> {
    const text = await readFile(`tests/fixtures/recordings/${host}-host.json`, "utf8");
    const { timeline: trace } = await readRecording(text);
    if (!trace) throw new Error("Expected timeline evidence");
    const source = trace.bundle.sources.find((item) => item.id === "original")?.text;
    if (source === undefined) throw new Error("Recording has no original source");
    return { source, text, trace };
  }

  function readyJob(input: RunRequest, fixture: Example) {
    return {
      id: fixture.trace.bundle.runId, inspectionId: input.inspectionId, sourceHash: input.expectedSourceHash,
      phase: "ready", outcome: { kind: "failed-check" }, error: null, recordingAvailable: true,
      workerGeneration: input.expectedWorkerGeneration, capturePlanId: "0bcfbbca-0d8c-4acf-9e2f-1f8b52e0a62a",
    };
  }

  test.beforeEach(async ({ page }) => {
    await page.route("**/api/worker/health", (route) => route.fulfill({
      json: { state: "ready", generation: "a".repeat(64), issues: [], canRepair: false },
    }));
    await blockCaptureRequests(page);
  });

  async function mockReadyCapture(page: Page, fixture: Example, hold?: Promise<void>): Promise<RunRequest[]> {
    const requests: RunRequest[] = [];
    await page.route("**/api/runs", async (route) => {
      const input = route.request().postDataJSON() as RunRequest;
      requests.push(input);
      await hold;
      await route.fulfill({ status: 202, json: readyJob(input, fixture) });
    });
    await page.route("**/api/runs/*/recording", (route) => route.fulfill({ body: fixture.text, contentType: "application/json" }));
    return requests;
  }

  test("Explicit capture action", async ({ page }) => {
    const fixture = await example();
    const earlier = "int earlier(void) { return 1; }";
    const held = gate();
    const firstInspection = gate();
    const inspected: string[] = [];
    await page.route("**/api/inspect", async (route) => {
      const text = (route.request().postDataJSON() as { text: string }).text;
      inspected.push(text);
      if (text === earlier) { firstInspection.release(); await held.waiting; }
      await route.continue();
    });
    const runs = await mockReadyCapture(page, fixture);
    await openApp(page);
    await uploadSource(page, earlier);
    await firstInspection.waiting;
    await uploadSource(page, fixture.source);
    await page.getByRole("tab", { name: "Replay", exact: true }).click();
    expect(runs).toHaveLength(0);
    held.release();
    await expect(page.getByRole("button", { name: "Analyze & Record", exact: true })).toBeEnabled();
    expect(runs).toHaveLength(0);
    await page.getByRole("button", { name: "Analyze & Record", exact: true }).click();
    await expect(page.locator(".recording-description")).toContainText(fixture.trace.bundle.runId);
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await expect(page.locator(".replay-position")).toHaveText(`0 / ${fixture.trace.orderedEvents.length} events`);
    expect(inspected).toEqual([earlier, fixture.source]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.expectedSourceHash).toBe(fixture.trace.bundle.sources.find((item) => item.id === "original")?.sha256);
  });

  test("Replay starts paused", async ({ page }) => {
    const fixture = await example();
    const runs = await mockReadyCapture(page, fixture);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
    await expect(page.locator(".recording-description")).toContainText(fixture.trace.bundle.runId);
    const total = fixture.trace.orderedEvents.length;
    await page.getByLabel("Replay position").fill(String(total));
    await expect(page.locator(".replay-position")).toHaveText(`${total} / ${total} events`);
    await page.getByRole("tab", { name: "Source", exact: true }).click();
    await page.getByRole("tab", { name: "Replay", exact: true }).click();
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await expect(page.locator(".replay-position")).toHaveText(`${total} / ${total} events`);
    expect(runs).toHaveLength(0);
  });

  test("Pause at failure", async ({ page }) => {
    const fixture = await example();
    const failed = fixture.trace.orderedEvents.findIndex((event) => event.kind === "check" && event.passed === false);
    expect(failed).toBeGreaterThanOrEqual(0);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
    await expect(page.locator(".recording-description")).toContainText(fixture.trace.bundle.runId);
    await page.getByLabel("Replay cadence").selectOption("100");
    await page.getByLabel("Replay position").fill(String(failed));
    await expect(page.locator(".replay-position")).toHaveText(`${failed} / ${fixture.trace.orderedEvents.length} events`);
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await expect(page.locator(".replay-position")).toHaveText(`${failed + 1} / ${fixture.trace.orderedEvents.length} events`);
    await page.getByLabel("Pause at finding").uncheck();
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect(page.locator(".replay-position")).toHaveText(`${fixture.trace.orderedEvents.length} / ${fixture.trace.orderedEvents.length} events`);
  });

  for (const failure of ["oversized", "invalid UTF-8"] as const) {
    test(`${failure === "oversized" ? "Oversized" : "Invalid UTF8"} source import`, async ({ page }) => {
      const fixture = await example();
      const runs = await mockReadyCapture(page, fixture);
      await openApp(page);
      await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
      await expect(page.locator(".recording-description")).toContainText(fixture.trace.bundle.runId);
      await page.getByRole("tab", { name: "Source", exact: true }).click();
      const buffer = failure === "oversized" ? Buffer.alloc(64 * 1024 + 1, 65) : Buffer.from([0xff]);
      await page.locator("#file").setInputFiles({ name: "source.c", mimeType: "text/plain", buffer });
      await expect(page.getByRole("status")).toContainText(failure === "oversized" ? /64 KiB/i : /valid UTF-8/i);
      await page.getByRole("tab", { name: "Replay", exact: true }).click();
      await expect(page.locator(".recording-description")).toContainText(fixture.trace.bundle.runId);
      await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
      expect(runs).toHaveLength(0);
    });
  }

  test("Expired inspection refresh", async ({ page }) => {
    const fixture = await example();
    const runs: RunRequest[] = [];
    await page.route("**/api/runs", async (route) => {
      const input = route.request().postDataJSON() as RunRequest;
      runs.push(input);
      if (runs.length === 1) {
        await route.fulfill({ status: 410, json: { error: { code: "INSPECTION_EXPIRED", message: "Inspection expired." } } });
      } else await route.fulfill({ status: 202, json: readyJob(input, fixture) });
    });
    await page.route("**/api/runs/*/recording", (route) => route.fulfill({ body: fixture.text, contentType: "application/json" }));
    await openApp(page);
    await uploadSource(page, fixture.source);
    await expect(page.getByRole("status")).toContainText(/inspection complete/i);
    await page.getByRole("button", { name: "Analyze & Record", exact: true }).click();
    await expect(page.locator(".recording-description")).toContainText(fixture.trace.bundle.runId);
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    expect(runs).toHaveLength(2);
    expect(runs[0]!.inspectionId).not.toBe(runs[1]!.inspectionId);
    expect(runs[0]!.clientRequestId).not.toBe(runs[1]!.clientRequestId);
    expect(runs[0]!.expectedSourceHash).toBe(runs[1]!.expectedSourceHash);
  });

  test("Retry canceled download", async ({ page }) => {
    const fixture = await example();
    const runs: RunRequest[] = [];
    const downloads: string[] = [];
    const firstDownload = gate();
    const releaseFirst = gate();
    await page.route("**/api/runs", async (route) => {
      const input = route.request().postDataJSON() as RunRequest;
      runs.push(input);
      await route.fulfill({ status: 202, json: readyJob(input, fixture) });
    });
    await page.route("**/api/runs/*/recording", async (route) => {
      downloads.push(new URL(route.request().url()).pathname);
      if (downloads.length === 1) { firstDownload.release(); await releaseFirst.waiting; }
      await route.fulfill({ body: fixture.text, contentType: "application/json" }).catch(() => {});
    });
    await openApp(page);
    await uploadSource(page, fixture.source);
    await expect(page.getByRole("status")).toContainText(/inspection complete/i);
    await page.getByRole("button", { name: "Analyze & Record", exact: true }).click();
    await firstDownload.waiting;
    await page.getByRole("button", { name: "Cancel capture", exact: true }).click();
    await expect(page.getByRole("button", { name: "Retry loading capture", exact: true })).toBeVisible();
    await expect(page.locator("#capture-status")).toContainText(/download canceled/i);
    await page.getByRole("button", { name: "Retry loading capture", exact: true }).click();
    await expect(page.locator(".recording-description")).toContainText(fixture.trace.bundle.runId);
    expect(runs).toHaveLength(1);
    expect(downloads).toEqual([`/api/runs/${fixture.trace.bundle.runId}/recording`, `/api/runs/${fixture.trace.bundle.runId}/recording`]);
    releaseFirst.release();
  });

  test("Empty recording", async ({ page }) => {
    const fixture = await example();
    const bundle = structuredClone(fixture.trace.bundle);
    bundle.events = [];
    bundle.relations = [];
    bundle.supervisor.completeness = "incomplete";
    const runs = await mockReadyCapture(page, fixture);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({ name: "empty.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    await expect(page.getByLabel("Replay position")).toBeDisabled();
    await page.getByRole("tab", { name: "Source", exact: true }).click();
    await page.getByRole("tab", { name: "Replay", exact: true }).click();
    await expect(page.locator(".replay-position")).toHaveText("No recorded events");
    await expect(page.getByRole("button", { name: "Go to event" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeDisabled();
    expect(runs).toHaveLength(0);
  });

  test("Inspection failure visibility", async ({ page }) => {
    const held = gate();
    const started = gate();
    let runs = 0;
    await page.route("**/api/inspect", async (route) => {
      started.release();
      await held.waiting;
      await route.fulfill({ status: 503, json: { error: { code: "PARSE_FAILED", message: "Analysis failed." } } });
    });
    page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/runs") runs += 1; });
    await openApp(page);
    await uploadSource(page, "int main(void) { return 0; }");
    await started.waiting;
    await page.getByRole("tab", { name: "Replay", exact: true }).click();
    held.release();
    await expect(page.getByRole("status")).toContainText(/inspection failed.*analysis failed/i);
    expect(runs).toBe(0);
  });

  test("Unsupported capture history", async ({ page }) => {
    const fixture = await example();
    const prior = await readFixtureTrace("tests/fixtures/recordings/follow-rust-host.json");
    let runs = 0;
    await page.route("**/api/runs", async (route) => {
      runs += 1;
      await route.fulfill({ status: 422, json: { error: { code: "UNSUPPORTED_SOURCE", message: "Source cannot be captured." } } });
    });
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-rust-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await page.getByRole("tab", { name: "Source", exact: true }).click();
    await uploadSource(page, fixture.source);
    await expect(page.getByRole("status")).toContainText(/inspection complete/i);
    await page.getByRole("button", { name: "Analyze & Record", exact: true }).click();
    await expect(page.locator("#capture-status")).toContainText("Source cannot be captured.");
    await page.getByRole("region", { name: "Run history" }).getByRole("button", { name: "Imported · follow-rust-host.json" }).click();
    await expect(page.locator(".recording-description")).toContainText(prior.bundle.runId);
    expect(runs).toBe(1);
  });
});
