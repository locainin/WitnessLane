// Exercise the combined picker and drop target through the normal file readers
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { blockCaptureRequests, expect, openApp, test } from "../fixtures/app";

test.beforeEach(async ({ page }) => {
  await blockCaptureRequests(page);
  await openApp(page);
});

async function drop(page: Page, ...names: string[]): Promise<void> {
  const dataTransfer = await page.evaluateHandle((names) => {
    const data = new DataTransfer();
    for (const name of names) data.items.add(new File(["int main(void) { return 0; }"], name));
    return data;
  }, names);
  await page.locator(".empty-workspace").dispatchEvent("drop", { dataTransfer });
  await dataTransfer.dispose();
}

test("Snippets loop only on Welcome", async ({ page }) => {
  const artwork = page.locator(".empty-workspace");
  const sequence = await artwork.evaluate((node) => {
    const animations = node.getAnimations({ subtree: true });
    animations.forEach((animation) => animation.pause());
    // Seek through a full cycle without sleeping through the fades
    const cards = [...node.querySelectorAll("pre")];
    return [600, 3400, 4400, 8400, 12400].map((time) => {
      for (const animation of animations) animation.currentTime = time;
      return cards.filter((card) => getComputedStyle(card).opacity !== "0")
        .map((card) => card.getAttribute("data-file"));
    });
  });
  expect(sequence).toEqual([["run.c"], ["run.c"], ["step.rs"], ["output.c"], ["run.c"]]);
  await page.getByRole("tab", { name: "Replay" }).click();
  expect(await artwork.evaluate((node) => node.getAnimations({ subtree: true }).length)).toBe(0);
});

test("Reduced motion skips snippets", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".empty-workspace pre").first()).toBeHidden();
  expect(await page.locator(".empty-workspace").evaluate((node) => node.getAnimations({ subtree: true }).length)).toBe(0);
  await expect(page.getByRole("button", { name: "Choose file" })).toBeEnabled();
});

test("Welcome command shortcuts", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const toggle = page.locator(".empty-workspace summary", { hasText: "Terminal commands" });
  const commands = page.locator(".terminal-commands code");
  await expect(toggle).toBeVisible();
  await expect(commands.first()).toBeHidden();
  await toggle.press("Enter");
  for (const command of ["wl main.c", "wl main.rs", "wl view"]) {
    await page.getByRole("button", { name: `Copy ${command}` }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);
  }
  await toggle.click();
  await expect(commands.first()).toBeHidden();
  await page.getByRole("tab", { name: "Replay" }).click();
  await expect(toggle).toBeHidden();
});

test("Clipboard denied selects the command", async ({ page }) => {
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.getByText("Terminal commands", { exact: true }).click();
  await page.getByRole("button", { name: "Copy wl view" }).click();
  await expect(page.getByText("Command selected. Use the copy shortcut.")).toBeVisible();
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("wl view");
});

test("Source drop and retry", async ({ page }) => {
  await drop(page, "main.c", "lib.rs");
  await expect(page.getByRole("alert")).toContainText("one file");
  await drop(page, "archive.zip");
  await expect(page.getByRole("alert")).toContainText(".json");
  await drop(page, "program.C");
  await expect(page.getByRole("status")).toContainText("Inspection complete");
  await expect(page.locator("#source")).toHaveText("int main(void) { return 0; }");
  await expect(page.locator(".empty-workspace")).toBeHidden();
});

test("Recording validation and retry", async ({ page }) => {
  await drop(page, "bad.json");
  await expect(page.getByRole("status")).toContainText("Recording could not be opened");
  const choose = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose file" }).click();
  await (await choose).setFiles({ name: "run.JSON", mimeType: "application/json",
    buffer: await readFile("tests/fixtures/recordings/c-host.json") });
  await expect(page.getByLabel("Replay position")).toBeEnabled();
  await expect(page.locator("#run-context")).toContainText("run.JSON");
});
