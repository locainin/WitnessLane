// What: Tests opening findings, finding scenes, byte-range comparisons, and wait-cycle lower panes.
// Why: Verifies browser-visible finding presentation, multi-finding navigation, and snapshot wait matrices end to end.
// Expected: Race and wait-cycle findings open cleanly, map to source, and restore replay state on exit.

import { sha256 } from "../../../src/core/trace";
import { recordingJson } from "../../fixtures/core/trace";
import { raceNativeFixture, waitNativeFixture } from "../../fixtures/core/native";
import { futexCall, qualifyWaitPresentation, twoWaitRecording } from "../../fixtures/core/waits";
import { blockCaptureRequests, expect, openApp, openAppWithEvents as open, test } from "../fixtures/app";

test.describe("Finding opening", () => {
  test("Race report opens at heading", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await blockCaptureRequests(page);
    await open(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/native-findings/rust-data-race-recording.json");
    const scene = page.getByRole("region", { name: "Finding focus" });
    const heading = scene.getByRole("heading", { name: "Reported data race", exact: true });
    const context = scene.getByRole("button", { name: "Show context", exact: true });
    const position = page.getByLabel("Replay position");
    await expect(heading).toBeVisible();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await scene.evaluate((node) => node.scrollTop)).toBe(0);
    await expect(heading).toBeInViewport({ ratio: 1 });
    await expect(context).toBeInViewport({ ratio: 1 });

    await scene.getByRole("button", { name: "Next step", exact: true }).click();
    await expect(scene.getByRole("status", { name: "Finding walkthrough step" })).toContainText("Step 2 of");
    const target = scene.locator(".finding-access[aria-current=step]");
    const bounds = await scene.evaluate((node) => {
      const item = node.querySelector<HTMLElement>(".finding-access[aria-current=step]")!.getBoundingClientRect();
      const controls = node.querySelector<HTMLElement>(".finding-walkthrough")!.getBoundingClientRect();
      const pane = node.getBoundingClientRect();
      return { top: item.top, bottom: item.bottom, controlsBottom: controls.bottom, paneBottom: pane.bottom };
    });
    await expect(target).toBeVisible();
    expect(bounds.top).toBeGreaterThanOrEqual(bounds.controlsBottom - 1);
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.paneBottom + 1);
    await expect(position).toHaveValue("0");
  });
});

test.describe("Finding scene", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Unresolved report correlation", async ({ page }) => {
    const { bundle } = await raceNativeFixture();
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({ name: "race.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    const scene = page.getByRole("region", { name: "Finding focus" });
    await expect(scene).toBeVisible();
    await expect(scene).toContainText("Reported data race");
    await expect(scene).toContainText("0x1234–0x1238");
    await expect(scene).toContainText("Object identity unresolved");
    await expect(scene).toContainText("Occurrence unresolved");
    await expect(scene).toContainText("Write · 4 bytes · detector thread T1");
    await expect(scene).toContainText("Read · 4 bytes · detector thread main");
    await expect(scene).toContainText("worker · source.c:1:1");
    await expect(scene).toContainText("Application source unavailable");
    await expect(scene.getByText("Compare byte ranges", { exact: true })).toBeVisible();
    await expect(scene.getByRole("figure", { name: "Conflicting memory accesses" })).toHaveCount(0);
    await expect(page.locator(".replay-position")).toHaveText(`0 / ${bundle.timeline.events.length} events`);
    await scene.getByRole("button", { name: /Show source.*T1/ }).click();
    await expect(page.getByLabel("Selected recorded excerpt").locator("mark")).toHaveText(bundle.timeline.sources[0]!.text.split("\n")[0]!);
    await expect(page.locator(".replay-position")).toHaveText(`0 / ${bundle.timeline.events.length} events`);
    await scene.getByRole("button", { name: "Show context" }).click();
    await expect(page.getByRole("region", { name: "Detector reports" })).toContainText("Raw detector report");
  });

  test("Report focus without playback", async ({ page }) => {
    const { bundle } = await raceNativeFixture();
    bundle.timeline.events = [];
    bundle.timeline.relations = [];
    bundle.timeline.calls = [];
    bundle.timeline.threads = [];
    bundle.timeline.resourceInstances = [];
    bundle.timeline.coverage.eventKinds = [];
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({ name: "report-only.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    await expect(page.getByRole("region", { name: "Finding focus" })).toContainText("Reported data race");
    await expect(page.locator(".replay-position")).toHaveText("No recorded events");
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeDisabled();
    await expect(page.getByLabel("Replay position")).toBeDisabled();
  });

  test("Finding preserves cursor", async ({ page }) => {
    const { bundle, report } = await raceNativeFixture();
    bundle.reports.push({ ...report, id: "race-2" });
    bundle.output.stderr += report.raw;
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({ name: "reports.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    const scene = page.getByRole("region", { name: "Finding focus" });
    await expect(scene).toContainText("1 / 2");
    await scene.getByRole("button", { name: "Next step", exact: true }).click();
    await expect(scene.getByRole("status", { name: "Finding walkthrough step" })).toContainText("Step 2 of");
    const menu = page.getByText("More navigation", { exact: true });
    const previous = page.getByRole("button", { name: /previous finding/i });
    const next = page.getByRole("button", { name: /next finding/i });
    await menu.click();
    await expect(previous).toBeDisabled();
    await next.click();
    await expect(previous).toBeHidden();
    await expect(next).toBeHidden();
    await expect(scene).toContainText("2 / 2");
    await expect(scene.getByRole("status", { name: "Finding walkthrough step" })).toContainText("Step 1 of");
    await expect(page.locator(".replay-position")).toHaveText(`0 / ${bundle.timeline.events.length} events`);
    await menu.click();
    await previous.click();
    await expect(scene).toContainText("1 / 2");
    await expect(scene.getByRole("status", { name: "Finding walkthrough step" })).toContainText("Step 2 of");
  });

  test("Wide overlap axis", async ({ page }) => {
    const { bundle, report } = await raceNativeFixture();
    const [write, read] = report.accesses;
    write!.address = "0xfffffffffffffffa";
    read!.address = "0xfffffffffffffffc";
    report.raw = report.raw.replace("0x1234", write!.address).replace("0x1234", read!.address);
    bundle.output.stderr = report.raw;
    report.sha256 = await sha256(report.raw);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({ name: "partial.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    await page.getByText("Compare byte ranges", { exact: true }).click();
    const plot = page.getByRole("figure", { name: "Conflicting memory accesses" });
    await expect(plot).toContainText("2 shared bytes");
    await expect(plot.locator(".race-track")).toHaveCount(2);
    const left = (await plot.locator(".race-access-bar").first().boundingBox())!;
    const right = (await plot.locator(".race-access-bar").last().boundingBox())!;
    const shared = (await plot.locator(".race-shared-bar").first().boundingBox())!;
    expect(Math.abs(shared.width * 2 - left.width)).toBeLessThan(1);
    expect(Math.abs(right.x - shared.x)).toBeLessThan(1);
    expect(Math.abs(left.x + left.width - shared.x - shared.width)).toBeLessThan(1);
    await expect(plot).toContainText("0xffffffffffffffff");
  });

  test("Conflict source links", async ({ page }) => {
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/native-findings/rust-data-race-recording.json");
    await page.getByText("Compare byte ranges", { exact: true }).click();
    const plot = page.getByRole("figure", { name: "Conflicting memory accesses" });
    for (const [language, symbol, operation] of [
      ["C", "mx_race_c", "++completed"],
      ["Rust", "witness_instrumented::main::{closure#0}", "write_volatile"],
    ] as const) {
      const link = plot.getByRole("button").filter({ hasText: symbol }).first();
      await expect(link).toContainText(`${language} · ${symbol}`);
      await link.click();
      await expect(page.getByLabel("Selected recorded excerpt").locator("mark")).toContainText(operation);
    }
    await expect(page.getByLabel("Replay position")).toHaveValue("0");
  });
});

test.describe("Finding lower panes", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Snapshot finding shows four wait edges", async ({ page }) => {
    const { bundle, evidence, report } = await waitNativeFixture();
    const site = bundle.timeline.siteMap[0]!.id;
    const lock = (kind: string, index: number, seq: number, target: number) => ({ kind, site, pid: "100", tid: String(101 + index),
      seq: String(seq), lockId: String(target + 1), address: String((target + 1) * 4096), size: "4", status: "0",
      ...(kind === "lock-created" ? { mode: "rust-std-mutex" } : {}) });
    const probes = Array.from({ length: 4 }, (_, index) => [lock("lock-created", index, 1, index),
      lock("lock-request", index, 2, index), lock("lock-acquired", index, 3, index)]).flat();
    probes.push(...Array.from({ length: 4 }, (_, index) => lock("lock-request", index, 4, (index + 1) % 4)));
    evidence.probes = probes.map((item) => JSON.stringify(item)).join("\n") + "\n";
    evidence.snapshot.tasks = [{ pid: 100, tid: 100, state: "T", wchan: "do_signal_stop", syscall: "running" },
      ...Array.from({ length: 4 }, (_, index) => ({ pid: 100, tid: 101 + index, state: "T", wchan: "do_signal_stop",
        syscall: futexCall(`0x${(((index + 1) % 4 + 1) * 4096).toString(16)}`) }))];
    evidence.snapshot.before = evidence.snapshot.tasks.map((task) => ({ ...task, state: "S", wchan: "futex_wait_queue" }));
    evidence.futexWords = Array.from({ length: 4 }, (_, index) => ({ pid: 100, tid: 101 + index,
      address: String(((index + 1) % 4 + 1) * 4096), word: 2 }));
    report.raw = JSON.stringify(evidence);
    report.sha256 = await sha256(report.raw);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({ name: "wait.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    const lanes = page.getByRole("region", { name: "Supervisor snapshot lanes" });
    const events = page.getByRole("region", { name: "Supervisor snapshot events" });
    await expect(lanes).toBeVisible();
    await lanes.getByRole("button", { name: "Show replay timeline" }).click();
    await expect(lanes).toBeHidden();
    await page.getByRole("button", { name: "Jump to first finding" }).click();
    const workspace = page.getByRole("group", { name: "Finding workspace" });
    const matrix = workspace.getByRole("button", { name: "Wait matrix" });
    await expect(matrix).toHaveAttribute("aria-expanded", "false");
    await matrix.click();
    await expect(events).toBeVisible();
    const laneButtons = lanes.locator("button.snapshot-lane");
    const tabs = events.locator("button.snapshot-edge-tab");
    const details = events.locator(".snapshot-edge-detail");
    await expect(laneButtons).toHaveCount(4);
    await expect(tabs).toHaveCount(4);
    await expect(details).toHaveCount(5);
    for (let index = 0; index < 4; index++) {
      await expect(laneButtons.nth(index)).toHaveAccessibleName(
        `Thread ${101 + index} holds lock ${index + 1}; waits for lock ${(index + 1) % 4 + 1} owned by thread ${101 + (index + 1) % 4}`);
    }
    const scene = page.getByRole("region", { name: "Finding focus" });
    const status = scene.getByRole("status", { name: "Finding walkthrough step" });
    const snapshotSlider = lanes.getByLabel("Snapshot evidence step");
    await expect(snapshotSlider).toHaveValue("1");
    await expect(page.getByRole("status", { name: "Finding replay context" })).toContainText("snapshot is separate");
    await snapshotSlider.fill("3");
    await expect(status).toContainText("Step 3 of 5");
    await expect(tabs.nth(2)).toHaveAttribute("aria-current", "step");
    await expect(scene.locator('.wait-cycle-edge[aria-current="step"] .wait-cycle-waiter')).toHaveText("Thread 103");
    await tabs.nth(1).click();
    await expect(status).toContainText("Step 2 of 5");
    await expect(laneButtons.nth(1)).toHaveAttribute("aria-current", "step");
    await details.nth(1).getByRole("button", { name: /Acquisition source/ }).click();
    await expect(page.getByLabel("Selected original mapping excerpt").locator("mark")).toBeVisible();
    await expect(page.getByLabel("Replay position")).toHaveValue(String(bundle.timeline.events.length));
    await workspace.getByRole("button", { name: "Back to replay" }).click();
    await expect(lanes).toBeHidden();
    await expect(page.getByLabel("Replay position")).toHaveValue("0");
    await expect(page.getByRole("status", { name: "Finding replay context" })).toBeHidden();
  });

  test("Self wait shows one combined mutex cell", async ({ page }) => {
    const bundle = await twoWaitRecording();
    await qualifyWaitPresentation(bundle);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({ name: "self-wait.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(bundle)) });
    await expect(page.getByRole("button", { name: "Jump to first finding" })).toBeEnabled();
    await page.getByRole("region", { name: "Automatic review" })
      .getByRole("button", { name: "Wait cycle diagnostic · process-unproved · 1 of 2", exact: true }).click();
    await page.getByText("More navigation", { exact: true }).click();
    await page.getByRole("button", { name: "Next finding", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("group", { name: "Finding workspace" }).getByRole("button", { name: "Wait matrix" }).click();
    const row = page.getByRole("region", { name: "Supervisor snapshot lanes" }).locator("button.snapshot-lane");
    await expect(row).toHaveCount(1);
    await expect(row).toHaveAccessibleName("Thread 103 holds lock 3; waits for lock 3 owned by thread 103");
    await expect(row.locator(".mutex-self")).toHaveText("Held + waiting");
    await expect(row.locator(".mutex-held, .mutex-waiting")).toHaveCount(0);
    await expect(page.getByLabel("Replay position")).toHaveValue("0");
  });
});
