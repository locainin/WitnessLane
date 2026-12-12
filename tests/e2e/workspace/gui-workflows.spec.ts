// What: Tests core GUI workflows (read-only source, draft hiding, document header, persistent timeline scroll, export, splitters, playback pausing).
// Why: Verifies browser-visible workspace workflows and state isolation end to end so UI regressions are caught.
// Expected: Source inspection, replay transitions, splitter resizing, and exports preserve exact user state.

import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { readRecording } from "../../../src/core/recording/index";
import { raceNativeFixture } from "../../fixtures/core/native";
import { readFixtureTrace } from "../../fixtures/core/trace";
import { blockCaptureRequests, expect, openAppWithEvents, openInspectorReview, test, uploadSource } from "../fixtures/app";

test.describe("GUI workflow", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  async function inspectSourceFile(page: Page, text: string): Promise<void> {
    await uploadSource(page, text);
    await expect(page.getByRole("status")).toContainText(/inspection complete|partial inspection/i);
  }

  async function seek(page: Page, cursor: number, total: number): Promise<void> {
    await page.getByLabel("Replay position").fill(String(cursor));
    await expect(page.locator(".replay-position")).toHaveText(`${cursor} / ${total} events`);
  }

  test("Read-only source", async ({ page }) => {
    const text = "int example(void) { return 7; }\n";
    let captures = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/runs") captures++;
    });
    await openAppWithEvents(page);
    await expect(page.getByRole("button", { name: "Paste", exact: true })).toHaveCount(0);
    await expect(page.locator("textarea:not(#target-env)")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Open source", exact: true })).toBeVisible();
    await page.locator("#file").setInputFiles({ name: "example.c", mimeType: "text/plain", buffer: Buffer.from(text) });
    await expect(page.getByRole("status")).toContainText(/inspection complete|partial inspection/i);
    await page.locator("#source-drawer > summary").click();
    const source = page.getByLabel("Source file", { exact: true });
    await expect(source).toHaveText(text);
    await expect(source).not.toHaveAttribute("contenteditable", "true");
    await expect(page.getByLabel("Original source", { exact: true })).toHaveText(text);
    expect(captures).toBe(0);
  });

  test("Hides draft during replay", async ({ page }) => {
    const trace = await readFixtureTrace("tests/fixtures/recordings/follow-c-host.json");
    const read = trace.orderedEvents.find((event) => event.kind === "valueread")!;
    const site = trace.bundle.siteMap.find((item) => item.id === read.siteId)!;
    const original = trace.bundle.sources.find((item) => item.id === site.original!.sourceId)!;
    await openAppWithEvents(page);
    await inspectSourceFile(page, "int unrelated(void) { return 42; }\n");
    const drawer = page.locator("#source-drawer");
    await drawer.locator("summary").click();
    await expect(drawer).toHaveAttribute("open", "");
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await expect(drawer).toBeHidden();
    await seek(page, trace.orderedEvents.indexOf(read) + 1, trace.orderedEvents.length);
    await expect(page.getByLabel("Selected original mapping excerpt").locator("mark"))
      .toHaveText(original.text.slice(site.original!.range.start, site.original!.range.end));
    await page.getByRole("tab", { name: "Source", exact: true }).click();
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute("open", "");
    await page.getByRole("tab", { name: "Replay", exact: true }).click();
    await expect(drawer).toBeHidden();
  });

  test("Document header syncs imported source", async ({ page }) => {
    const source = await readFile("tests/fixtures/samples/RustInC/lost_update/lost_update.rs", "utf8");
    const trace = await readFixtureTrace("tests/fixtures/recordings/follow-c-host.json");
    const read = trace.orderedEvents.find((event) => event.kind === "valueread")!;
    const site = trace.bundle.siteMap.find((item) => item.id === read.siteId)!;
    const original = trace.bundle.sources.find((item) => item.id === site.original!.sourceId)!;
    const importedSource = trace.bundle.sources.find((item) => item.id === "original")!.text;
    await openAppWithEvents(page);
    await inspectSourceFile(page, source);
    await expect(page.getByLabel("Detection summary")).toContainText("Rust entry point");
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await seek(page, trace.orderedEvents.indexOf(read) + 1, trace.orderedEvents.length);
    await expect(page.getByLabel("Detection summary")).toBeHidden();
    await expect(page.getByRole("region", { name: "Selected run context" })).toContainText("follow-c-host.json");
    await expect(page.getByLabel("Selected original mapping excerpt").locator("mark"))
      .toHaveText(original.text.slice(site.original!.range.start, site.original!.range.end));
    await page.getByRole("tab", { name: "Source", exact: true }).click();
    await expect(page.getByLabel("Detection summary")).toContainText("C entry point");
    await expect(page.getByLabel("Original source", { exact: true })).toHaveText(importedSource);
    await page.getByRole("tab", { name: "Replay", exact: true }).click();
    await page.getByRole("region", { name: "Recorded event detail" }).getByRole("button", { name: /show instrumented source/i }).click();
    await expect(page.getByLabel("Recorded source", { exact: true })).toContainText("witness_");
  });

  test("Persistent timeline viewport", async ({ page }) => {
    const trace = await readFixtureTrace("tests/fixtures/recordings/follow-c-host.json");
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    const follow = page.getByLabel("Follow cursor", { exact: true });
    await follow.uncheck();
    await seek(page, 6, trace.orderedEvents.length);
    const scroll = page.locator(".lane-axis-scroll");
    const offset = await scroll.evaluate((node: HTMLElement) => {
      if (node.scrollWidth <= node.clientWidth + 50) throw new Error("Timeline must really overflow");
      node.dataset["viewportProbe"] = "persistent";
      node.scrollLeft = Math.min(137, node.scrollWidth - node.clientWidth - 5);
      return node.scrollLeft;
    });
    expect(offset).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(scroll).toHaveAttribute("data-viewport-probe", "persistent");
    expect(await scroll.evaluate((node: HTMLElement) => node.scrollLeft)).toBeCloseTo(offset, 0);
    await seek(page, trace.orderedEvents.length, trace.orderedEvents.length);
    await expect(page.locator(".lane-index-axis > span").first()).toHaveText("1");
    await follow.check();
    await expect(page.locator(".lane-index-axis > span").first()).not.toHaveText("1");
  });

  test("Inspection identity mismatch rejected", async ({ page }) => {
    await page.route("**/api/inspect", async (route) => {
      const response = await route.fetch({ postData: JSON.stringify({ text: "fn other() {}" }) });
      await route.fulfill({ response });
    });
    await openAppWithEvents(page);
    await uploadSource(page, "int visible(void) { return 7; }");
    await expect(page.getByRole("status")).toContainText(/does not match|different source|identity/i);
    await expect(page.getByRole("heading", { name: "Explore a program" })).toBeHidden();
    await expect(page.locator("#source-drawer")).toBeVisible();
    await expect(page.getByRole("button", { name: "Analyze & Record", exact: true })).toBeDisabled();
    await expect(page.getByRole("region", { name: "Relationship map" })).toHaveCount(0);
  });

  test("Filtered evidence export retains full bundle", async ({ page }) => {
    const path = "tests/fixtures/recordings/follow-c-host.json";
    const expected = await readFixtureTrace(path);
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles(path);
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await seek(page, 5, expected.orderedEvents.length);
    await page.locator('[data-filter="read"]').click();
    await expect(page.locator(".recorded-row")).toHaveCount(1);
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export recording", exact: true }).click();
    const download = await pending;
    const { timeline: actual } = await readRecording(await readFile((await download.path())!, "utf8"));
    expect(actual?.bundle).toEqual(expected.bundle);
    await page.locator("#recording-file").setInputFiles((await download.path())!);
    await expect(page.locator(".replay-position")).toHaveText(`0 / ${expected.orderedEvents.length} events`);
  });

  test("Workspace splitter controls", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    for (const name of ["Inspector", "Timeline", "Events"]) {
      const events = page.getByRole("separator", { name: "Events", exact: true });
      if (await events.getAttribute("aria-valuenow") === "0") {
        await events.focus();
        await page.keyboard.press("Enter");
      }
      const separator = page.getByRole("separator", { name, exact: true });
      const initial = Number(await separator.getAttribute("aria-valuenow"));
      await separator.focus();
      await page.keyboard.press(name === "Inspector" ? "ArrowLeft" : "ArrowUp");
      expect(Number(await separator.getAttribute("aria-valuenow"))).toBeGreaterThan(initial);
      await page.keyboard.press("Enter");
      await expect(separator).toHaveAttribute("aria-valuenow", "0");
      await page.keyboard.press("Enter");
      expect(Number(await separator.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
      const box = (await separator.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 - (name === "Inspector" ? 35 : 0), box.y + box.height / 2 - (name === "Inspector" ? 0 : 25), { steps: 4 });
      await page.mouse.up();
      expect(Number(await separator.getAttribute("aria-valuenow"))).toBeGreaterThan(initial);
      await page.getByRole("button", { name: "Reset workspace", exact: true }).click();
      await expect(separator).toHaveAttribute("aria-valuenow", name === "Events" ? "0" : String(initial));
    }
  });

  test("Report navigation pauses playback", async ({ page }) => {
    const { bundle } = await raceNativeFixture();
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles({ name: "race.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(bundle)) });
    const play = page.getByRole("button", { name: "Play", exact: true });
    const position = page.getByLabel("Replay position");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await play.click();
    await openInspectorReview(page);
    const scene = page.getByRole("region", { name: "Finding focus" });
    await scene.getByRole("button", { name: "Next step", exact: true }).click();
    await expect(play).toBeVisible();
    const afterStep = await position.inputValue();
    await page.waitForTimeout(700);
    await expect(position).toHaveValue(afterStep);
    await expect(scene.getByRole("status", { name: "Finding walkthrough step" })).toContainText("Step 2 of");
  });
});
