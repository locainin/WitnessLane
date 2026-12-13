// What: Tests workspace sizing, shell accessibility, capture form validation, run history, theme switching, and responsive layout.
// Why: Verifies browser-visible shell accessibility, theme contrast/persistence, validation feedback, and responsive recovery.
// Expected: Controls stay within bounds, themes meet WCAG contrast, validation focuses fields, and compact panes recover.

import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { readFixtureTrace } from "../../fixtures/core/trace";
import { blockCaptureRequests, expect, openApp, openAppWithEvents, test, uploadSource } from "../fixtures/app";

test.describe("Workspace sizing and history", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Fit lanes value and accessible recording counts", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
    await expect(page.locator('[data-filter="read"]')).toHaveAttribute("aria-label", /through cursor.*in recording/i);
    await page.getByLabel("Replay position").fill("2");
    const timeline = page.getByRole("separator", { name: "Timeline", exact: true });
    await timeline.focus();
    await page.keyboard.press("End");
    await expect(timeline).toHaveAttribute("aria-valuenow", "75");
    const inspector = await page.getByRole("separator", { name: "Inspector", exact: true }).getAttribute("aria-valuenow");
    await page.getByRole("button", { name: "Fit lanes", exact: true }).click();
    expect(Number(await timeline.getAttribute("aria-valuenow"))).toBeLessThan(75);
    await expect(page.getByLabel("Replay position")).toHaveValue("2");
    await expect(page.getByRole("separator", { name: "Inspector", exact: true })).toHaveAttribute("aria-valuenow", inspector!);
  });

  test("Resized source reachability", async ({ page }) => {
    const trace = await readFixtureTrace("tests/fixtures/recordings/c-host.json");
    const event = trace.orderedEvents.find((item) => item.siteId && item.kind === "valueread")!;
    await page.setViewportSize({ width: 1366, height: 768 });
    await openAppWithEvents(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    const context = page.getByRole("region", { name: "Selected run context" });
    await expect(context).toContainText("c-host.json");
    await page.getByLabel("Replay position").fill(String(trace.orderedEvents.indexOf(event) + 1));
    await page.getByRole("region", { name: "Recorded event detail" }).getByRole("button", { name: /Show original mapping/ }).click();
    const source = page.getByLabel("Original recorded source", { exact: true });
    await expect(source).toBeVisible();
    await page.setViewportSize({ width: 320, height: 720 });
    await expect(context).toBeVisible();
    await expect(source).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.setViewportSize({ width: 1440, height: 900 });
    await source.locator("..").getByRole("button", { name: "Close", exact: true }).click();
    const canvas = page.getByRole("region", { name: "Relationship map" }).locator(".graph-viewport");
    await expect.poll(async () => (await canvas.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(240);
  });
});

test.describe("Shell accessibility", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Settings menu bounds and keyboard dismiss", async ({ page }) => {
    const viewport = { width: 800, height: 551 };
    await page.setViewportSize(viewport);
    await openApp(page);
    const trigger = page.locator(".more-actions > summary");
    const menu = page.locator(".more-menu");
    await trigger.click();
    await page.getByText("Capture settings", { exact: true }).click();
    const bounds = await menu.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: document.documentElement.scrollWidth };
    });
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(viewport.width);
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.bottom).toBeLessThanOrEqual(viewport.height);
    expect(bounds.width).toBeLessThanOrEqual(viewport.width);
    await page.getByLabel("Theme", { exact: true }).focus();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await page.keyboard.press("Shift+Tab");
    await expect(menu).toBeHidden();
    await trigger.click();
    await page.mouse.click(1, 1);
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("Capture validation focuses its field", async ({ page }) => {
    let requests = 0;
    await page.route("**/api/worker/health", (route) => route.fulfill({
      json: { state: "ready", generation: "a".repeat(64), issues: [], canRepair: false },
    }));
    await page.route("**/api/runs**", (route) => {
      requests++;
      return route.fulfill({ status: 503, json: { error: { code: "TEST_GUARD", message: "No target started." } } });
    });
    await openApp(page);
    await uploadSource(page, "int main(void) { return 0; }\n");
    const capture = page.getByRole("button", { name: "Analyze & Record" });
    await expect(capture).toBeEnabled();
    await page.locator(".more-actions > summary").click();
    const env = page.getByLabel("Target environment", { exact: true });
    await env.fill("BAD_NAME=value");
    await capture.click();
    await expect(env).toBeFocused();
    await expect(env).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("#target-env-error")).toBeVisible();
    await env.fill("");
    await expect(page.locator("#target-env-error")).toBeHidden();

    await page.getByText("Capture settings", { exact: true }).click();
    const deadline = page.getByLabel("Target deadline", { exact: true });
    await deadline.fill("61");
    await capture.click();
    await expect(deadline).toBeFocused();
    await expect(deadline).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("#capture-deadline-error")).toBeVisible();
    await deadline.fill("30");

    const archive = page.getByLabel("Raw event archive", { exact: true });
    await archive.fill("257");
    await capture.click();
    await expect(archive).toBeFocused();
    await expect(page.locator("#capture-archive-error")).toBeVisible();
    await archive.fill("0");

    await page.getByLabel("Observe", { exact: true }).selectOption("source-lines");
    const lines = page.getByLabel("Source lines", { exact: true });
    await lines.fill("2, 2");
    await capture.click();
    await expect(lines).toBeFocused();
    await expect(page.locator("#capture-lines-error")).toBeVisible();
    expect(requests).toBe(0);
  });

  test("History names, focus, and exact export", async ({ page }) => {
    const original = await readFile("tests/fixtures/recordings/c-host.json", "utf8");
    const artifacts = [original, `${original}\n`, `${original}\n\n`];
    await openApp(page);
    for (const [index, name] of ["alpha.json", "beta.json", "alpha.json"].entries()) {
      await page.locator("#recording-file").setInputFiles({ name, mimeType: "application/json", buffer: Buffer.from(artifacts[index]!) });
      await expect(page.locator("#run-list button")).toHaveCount(index + 1);
    }
    const items = page.locator("#run-list button");
    expect(await items.nth(0).innerText()).not.toBe(await items.nth(2).innerText());
    await items.nth(0).click();
    await expect(items.nth(0)).toBeFocused();
    await expect(items.nth(0)).toHaveAttribute("aria-pressed", "true");
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export recording", exact: true }).click();
    expect(await readFile((await (await pending).path())!, "utf8")).toBe(artifacts[0]);
    await items.nth(1).click();
    await expect(items.nth(1)).toHaveAttribute("aria-pressed", "true");
    const next = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export recording", exact: true }).click();
    expect(await readFile((await (await next).path())!, "utf8")).toBe(artifacts[1]);
  });
});

test.describe("Theme switching", () => {
  async function themeControl(page: Page) {
    const more = page.locator(".more-actions");
    if (!await more.evaluate((node: HTMLDetailsElement) => node.open)) await more.locator(":scope > summary").click();
    return page.getByLabel("Theme", { exact: true });
  }

  function contrast(foreground: string, background: string): number {
    const luminance = (value: string): number => {
      const channels = value.match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number);
      if (!channels || channels.length !== 3) throw new Error(`Unexpected color ${value}`);
      const linear = channels.map((channel) => {
        const normalized = channel / 255;
        return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
    };
    const a = luminance(foreground);
    const b = luminance(background);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Default and system theme persistence", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await openApp(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    const control = await themeControl(page);
    await control.selectOption("light");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await (await themeControl(page)).selectOption("system");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });

  for (const choice of ["dark", "light"] as const) {
    test(`${choice} readable theme`, async ({ page }) => {
      await openApp(page);
      await (await themeControl(page)).selectOption(choice);
      const emptyColors = await page.evaluate(() => ({
        text: getComputedStyle(document.querySelector(".empty-workspace")!).color,
        background: getComputedStyle(document.querySelector(".empty-workspace")!).backgroundColor,
      }));
      await uploadSource(page, "int main(void) { return 0; }\n");
      await page.locator("#source-drawer > summary").click();
      await expect(page.getByLabel("Source file")).toBeVisible();
      const colors = await page.evaluate(() => ({
        heading: getComputedStyle(document.querySelector("h1")!).color,
        topbar: getComputedStyle(document.querySelector(".topbar")!).backgroundColor,
        source: getComputedStyle(document.querySelector("#source")!).color,
        sourceBackground: getComputedStyle(document.querySelector("#source")!).backgroundColor,
      }));
      expect(contrast(colors.heading, colors.topbar)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(colors.source, colors.sourceBackground)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(emptyColors.text, emptyColors.background)).toBeGreaterThanOrEqual(4.5);
    });
  }

  test("Theme preserves cursor", async ({ page }) => {
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    const position = await page.locator(".replay-position").innerText();
    const theme = await themeControl(page);
    for (const mode of ["dark", "light"]) {
      await theme.selectOption(mode);
      await expect(page.locator(".replay-position")).toHaveText(position);
      const tick = page.locator('.lane-index-axis [aria-current="step"]');
      const colors = await tick.evaluate((node) => [getComputedStyle(node).color, getComputedStyle(node).backgroundColor] as const);
      expect(contrast(...colors)).toBeGreaterThanOrEqual(4.5);
    }
    await expect(page.locator(".recording-description")).toContainText("Native recording claim (imported)");
  });
});

test.describe("Responsive evidence", () => {
  test("Recover collapsed compact panes", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await blockCaptureRequests(page);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
    for (const label of ["Timeline", "Inspector"]) {
      const splitter = page.getByRole("separator", { name: label, exact: true });
      await splitter.press("Enter");
      await expect(splitter).toHaveAttribute("aria-valuetext", "Collapsed");
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const views = page.getByRole("group", { name: "Compact replay views" });
    for (const [label, panel, view] of [["inspector", "#workspace-replay-inspector", "Review"], ["timeline", "#workspace-replay-timeline", "Events"]] as const) {
      if (view === "Events") await views.getByRole("button", { name: view, exact: true }).press("Enter");
      await expect(page.locator(panel)).toBeHidden();
      await page.getByRole("button", { name: `Show ${label}`, exact: true }).press("Enter");
      await expect(page.locator(panel)).toBeVisible();
      await expect(page.getByRole("button", { name: `Hide ${label}`, exact: true })).toBeFocused();
    }
    await page.getByRole("button", { name: "Jump to event 1", exact: true }).click();
    await expect(page.getByRole("listbox", { name: "Recorded events", exact: true })).toBeVisible();
  });

  test("Touch graph controls have room", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await blockCaptureRequests(page);
    await openApp(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    await page.getByRole("group", { name: "Compact replay views" }).getByRole("button", { name: "Functions", exact: true }).click();
    for (const name of ["Zoom in", "Zoom out"]) {
      const bounds = await page.getByRole("button", { name, exact: true }).boundingBox();
      expect(bounds?.width).toBeGreaterThanOrEqual(32);
      expect(bounds?.height).toBeGreaterThanOrEqual(32);
    }
    const workspace = page.getByRole("region", { name: "Inspection workspace" });
    expect(await workspace.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  });
});
