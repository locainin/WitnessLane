// What: Tests live KVM capture workflows and representative corpus captures end to end.
// Why: Verifies browser-driven native capture, cancellation, export/re-import parity, and detector reporting.
// Expected: Real C/Rust samples compile, record, and open cleanly; spoofed diagnostics stay in program output.

import type { Page } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type CaptureJob, CaptureJobSchema } from "../../../src/core/capture/index";
import { validateRecording } from "../../../src/core/recording/index";
import { type NativeRecordingBundle, type ValidatedNativeTrace, assessRetainedNativeWaitSample } from "../../../src/core/recording/native";
import { reviewTimeline } from "../../../src/core/review/recording";
import { canonicalize } from "../../../src/core/source/input";
import { sha256 } from "../../../src/core/trace";
import { expect, openApp, openAppWithEvents, openInspectorReview, test, uploadSource } from "../fixtures/app";

type Host = "c" | "rust";
type Category = "failed-check" | "race" | "lock-cycle" | "correct";

interface CorpusCase {
  name: string;
  path: string;
  host: Host;
  category: Category;
  output?: RegExp;
}

async function startCapture(page: Page): Promise<CaptureJob> {
  const response = page.waitForResponse((item) => new URL(item.url()).pathname === "/api/runs" && item.request().method() === "POST");
  await page.getByRole("button", { name: "Analyze & Record", exact: true }).click();
  const created = await response;
  const body: unknown = await created.json().catch(() => null);
  expect(created.status(), JSON.stringify(body)).toBe(202);
  return CaptureJobSchema.parse(body);
}

async function finishedCapture(page: Page, job: CaptureJob): Promise<CaptureJob> {
  if (["ready", "failed", "canceled"].includes(job.phase)) return job;
  const response = await page.waitForResponse(async (item) => {
    if (new URL(item.url()).pathname !== `/api/runs/${job.id}` || item.request().method() !== "GET" || item.status() !== 200) return false;
    const parsed = CaptureJobSchema.safeParse(await item.json().catch(() => null));
    return parsed.success && ["ready", "failed", "canceled"].includes(parsed.data.phase);
  }, { timeout: 150_000 });
  return CaptureJobSchema.parse(await response.json());
}

async function exportRecording(page: Page, destination?: string): Promise<string> {
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export recording", exact: true }).click();
  const download = await pending;
  if (destination) { await download.saveAs(destination); return destination; }
  const path = await download.path();
  if (!path) throw new Error("Export did not produce a file");
  return path;
}

test.describe("Live capture workflow", () => {
  test.setTimeout(180_000);

  async function inspect(page: Page, source: string): Promise<void> {
    await uploadSource(page, source);
    await expect(page.getByRole("status")).toContainText(/inspection complete|partial inspection/i);
    await expect(page.getByRole("button", { name: "Analyze & Record", exact: true })).toBeEnabled();
  }

  test("Printed diagnostic remains output", async ({ page }) => {
    const source = await readFile("tests/fixtures/native/review/printed-diagnostic.c", "utf8");
    await openApp(page);
    await inspect(page, source);
    const terminal = await finishedCapture(page, await startCapture(page));
    expect(terminal.phase).toBe("ready");
    expect(terminal.outcome?.kind).not.toBe("witnessed");
    const reports = page.getByRole("region", { name: "Detector reports" });
    await expect(reports).toContainText("Detector results are withheld; raw diagnostics remain available.", { timeout: 30_000 });
    await expect(reports.getByRole("heading", { name: /Reported data race/ })).toHaveCount(0);
    await reports.getByText("Program output", { exact: true }).click();
    await expect(reports).toContainText("WARNING: ThreadSanitizer: data race");
    const recording = await validateRecording(await readFile(await exportRecording(page), "utf8"));
    expect(recording.kind).toBe("native");
    if (recording.kind !== "native") throw new Error("Expected a native recording");
    expect(recording.trace.reports).toEqual([]);
    expect(recording.trace.envelope.observationProfile).toBe("observe");
    expect(recording.trace.envelope.rawChannels?.tsan).toBeUndefined();
  });

  test("Cancellation releases capacity", async ({ page }, testInfo) => {
    const source = await readFile("tests/fixtures/samples/CinRust/lost_update/lost_update.c", "utf8");
    await openApp(page);
    await inspect(page, source);
    const created = await startCapture(page);
    const destination = testInfo.outputPath(created.id);
    await mkdir(destination, { recursive: true });
    const stopped = finishedCapture(page, created);
    const canceled = page.waitForResponse((item) => new URL(item.url()).pathname === `/api/runs/${created.id}/cancel` && item.request().method() === "POST");
    await page.getByRole("button", { name: "Cancel capture", exact: true }).click();
    expect((await canceled).status()).toBe(200);
    expect((await stopped).phase).toBe("canceled");
    await expect(page.locator("#capture-status")).toContainText(/capture canceled/i, { timeout: 120_000 });
    await expect(page.getByRole("button", { name: "Analyze & Record", exact: true })).toBeEnabled();
    const next = await startCapture(page);
    const terminal = await finishedCapture(page, next);
    expect(terminal.phase).toBe("ready");
    const captured = await validateRecording(await readFile(await exportRecording(page, join(destination, "trace.json")), "utf8"));
    expect(captured.kind).toBe("native");
    expect(captured.trace.bundle.runId).toBe(next.id);
  });
});

test.describe("Corpus capture", () => {
  test.setTimeout(210_000);

  // Representative live-KVM browser smoke matrix (full 16-sample corpus runs in tests/native/kvm/kvm-core.test.ts)
  const cases: CorpusCase[] = [
    { name: "c-lost_update", path: "tests/fixtures/samples/CinRust/lost_update/lost_update.c", host: "c", category: "failed-check", output: /completed=1 expected=2/ },
    { name: "rust-data_race", path: "tests/fixtures/samples/RustInC/data_race/data_race.rs", host: "rust", category: "race" },
    { name: "rust-lock_order", path: "tests/fixtures/samples/RustInC/lock_order/lock_order.rs", host: "rust", category: "lock-cycle" },
    { name: "rust-correct", path: "tests/fixtures/native/mixed/atomic-control.rs", host: "rust", category: "correct" },
  ];

  function expectBuildReceipt(envelope: NativeRecordingBundle, runId: string, companion: boolean): void {
    expect(envelope.timeline.runId).toBe(runId);
    expect(envelope.timeline.commandAudit).toBeUndefined();
    expect(envelope.observationProfile).toBe(companion ? "observe-tsan" : "observe");
    const receipt = envelope.buildReceipt;
    if (!receipt || receipt.version !== 2) throw new Error("Expected v2 build receipt");
    expect(receipt.executableSha256).toBe(envelope.binarySha256 ?? null);
    expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.units.map(({ language }) => language)).toEqual(["c", "rust"]);
  }

  function verifyFacts(item: CorpusCase, trace: ValidatedNativeTrace, terminal: CaptureJob): void {
    if (item.output) {
      const output = item.host === "rust" ? trace.output.stderr : trace.output.stdout;
      expect(output).toMatch(item.output);
    }
    expect(trace.output.truncated).toEqual({ stdout: false, stderr: false });
    if (item.category === "failed-check" || item.category === "correct") {
      const passed = item.category === "correct";
      expect(terminal.outcome?.kind).toBe("incomplete");
      expect(trace.bundle.supervisor.code).toBe(passed ? "0" : item.host === "c" ? "1" : "101");
      const check = trace.bundle.events.find((event) => event.kind === "check" && event.passed === passed);
      expect(check).toBeDefined();
      expect(trace.reports).toHaveLength(0);
    } else if (item.category === "race") {
      const report = trace.reports.find((entry) => entry.kind === "data-race");
      if (!report || report.kind !== "data-race") throw new Error("Expected a ThreadSanitizer report");
      expect(report.producer).toBe("ThreadSanitizer");
      expect(trace.envelope.rawChannels?.tsan?.text).toContain(report.raw);
      expect(trace.bundle.supervisor.code).toBe("66");
    } else {
      const snapshot = trace.envelope.waitSnapshot;
      const sample = assessRetainedNativeWaitSample(trace.envelope);
      if (!snapshot || sample?.kind !== "cycle" || sample.cycles.length !== 1) throw new Error("Expected an observed wait cycle");
      expect(sample.cycles[0]!.edges).toHaveLength(2);
      const review = reviewTimeline(trace, trace.envelope);
      expect(review.checks.find(({ id }) => id === "mutex-deadlock")).toMatchObject({ status: "incomplete", findings: [] });
    }
  }

  async function showOutcome(page: Page, item: CorpusCase, trace: ValidatedNativeTrace): Promise<void> {
    const firstFinding = page.getByRole("button", { name: "Jump to first finding", exact: true });
    if (item.category === "correct") {
      await expect(firstFinding).toBeDisabled();
    } else {
      await firstFinding.click();
      if (item.category === "failed-check") {
        const index = trace.orderedEvents.findIndex((event) => event.kind === "check" && event.passed === false);
        await expect(page.locator(".replay-position")).toHaveText(`${index + 1} / ${trace.orderedEvents.length} events`);
        await expect(page.getByRole("region", { name: "Recorded event detail" })).toContainText("Recorded failure · process-unproved");
      } else if (item.category === "race") {
        await page.getByRole("region", { name: "Finding focus" }).getByRole("button", { name: "Show context", exact: true }).click();
        const reports = page.getByRole("region", { name: "Detector reports" });
        await expect(reports).toContainText("Reported data race");
        await expect(reports).toContainText("ThreadSanitizer");
      } else {
        const canvas = page.getByRole("region", { name: "Interaction canvas" });
        await expect(canvas).toContainText("Current mutex wait cycle · process-unproved");
        await canvas.getByRole("button", { name: /Pending mutex request/ }).first().click();
        await expect(page.getByLabel("Selected original mapping excerpt").locator("mark")).not.toBeEmpty();
      }
    }
    if (item.output) {
      const workspace = page.getByRole("group", { name: "Finding workspace" });
      if (await workspace.isVisible()) await workspace.getByRole("button", { name: "Back to replay" }).click();
      await openInspectorReview(page);
      const reports = page.getByRole("region", { name: "Detector reports" });
      await reports.getByText("Program output", { exact: true }).click();
      await expect(reports).toContainText(item.output);
    }
  }

  for (const item of cases) {
    test(`Capture ${item.name}`, async ({ page }, testInfo) => {
      const source = await readFile(item.path, "utf8");
      await page.setViewportSize({ width: 1440, height: 900 });
      await openAppWithEvents(page);
      await page.locator("#file").setInputFiles({ name: `${item.name}.${item.host === "c" ? "c" : "rs"}`, mimeType: "text/plain", buffer: Buffer.from(source) });
      await expect(page.getByRole("status")).toContainText(/inspection complete|partial inspection/i);
      await expect(page.getByLabel("Detection summary")).toContainText(item.host === "c" ? "C entry point" : "Rust entry point");
      if (item.category === "race") {
        await page.locator(".more-actions > summary").click();
        await page.locator("#capture-settings > summary").click();
        await page.getByLabel("Enable ThreadSanitizer for this capture").check();
        await page.locator(".more-actions > summary").click();
      }
      const created = await startCapture(page);
      const destination = testInfo.outputPath(created.id);
      await mkdir(destination, { recursive: true });
      expect(created.sourceHash).toBe(await sha256(canonicalize(source)));
      const terminal = await finishedCapture(page, created);
      expect(terminal.phase, JSON.stringify(terminal)).toBe("ready");
      expect(terminal.recordingAvailable).toBe(true);
      await expect(page.getByRole("region", { name: "Selected run context" })).toContainText("Captured here", { timeout: 30_000 });
      const exportedPath = await exportRecording(page, join(destination, "trace.json"));
      const recording = await validateRecording(await readFile(exportedPath, "utf8"), "supervised");
      if (recording.kind !== "native") throw new Error("Expected a native recording");
      const trace = recording.trace;
      expect(trace.bundle.runId).toBe(created.id);
      expect(trace.bundle.origin).toBe("native-recording");
      expect(trace.bundle.sources.find((entry) => entry.id === "original")?.text).toBe(canonicalize(source));
      expectBuildReceipt(trace.envelope, created.id, item.category === "race");
      verifyFacts(item, trace, terminal);
      await expect(page.getByLabel("Replay position")).toHaveValue("0");
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await expect(page.locator(".replay-position")).toHaveText(`1 / ${trace.orderedEvents.length} events`);
      await page.getByRole("button", { name: "Previous", exact: true }).click();
      await showOutcome(page, item, trace);
      await page.locator("#recording-file").setInputFiles(exportedPath);
      await expect(page.locator(".recording-description")).toContainText("Native recording claim (imported)");
      const reopened = await validateRecording(await readFile(await exportRecording(page), "utf8"));
      if (reopened.kind !== "native") throw new Error("Expected a native recording");
      expect(reopened.trace.envelope).toEqual(trace.envelope);
      await writeFile(join(destination, "capture.json"), JSON.stringify({
        source: item.path, jobId: created.id, phase: terminal.phase, events: trace.orderedEvents.length,
      }, null, 2) + "\n");
    });
  }
});
