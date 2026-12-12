// Check the evidence shown to the reader, including the events behind each step
import { heapRecording } from "../../fixtures/core/heap";
import { recordingJson } from "../../fixtures/core/trace";
import { blockCaptureRequests, expect, openApp, test } from "../fixtures/app";

for (const kind of ["invalid-free", "double-free", "uaf"] as const) {
  test(`Allocation evidence for ${kind}`, async ({ page }) => {
    await blockCaptureRequests(page);
    await page.setViewportSize({ width: 2560, height: 1800 });
    await openApp(page);
    await page.locator("#recording-file").setInputFiles({
      name: "heap.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(await heapRecording(kind))),
    });
    await page.getByRole("button", { name: "Jump to first finding", exact: true }).click();
    const canvas = page.getByRole("region", { name: "Interaction canvas" });
    const map = canvas.getByRole("figure", { name: "Allocation range" });
    if (kind === "invalid-free") {
      await expect(map).toContainText("1 byte past the allocation base");
      await expect(map).toContainText("0x1000");
      await expect(map).toContainText("0x1001");
      await expect(map).toContainText("8 bytes");
      const lane = page.locator(".lane-thread").first();
      // A single lane should stay readable without an empty second row
      await expect(lane).toBeVisible();
      const freeSpace = await lane.evaluate((el) =>
        el.closest(".timeline")!.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom);
      expect(freeSpace).toBeLessThan(20);
      const divider = page.getByRole("separator", { name: "Timeline", exact: true });
      const height = (await page.locator(".timeline").boundingBox())!.height;
      await divider.press("ArrowUp");
      expect((await page.locator(".timeline").boundingBox())!.height).toBeGreaterThan(height);
      await divider.press("ArrowDown");
      await page.setViewportSize({ width: 1366, height: 768 });
      await expect(canvas.locator('[aria-current="step"].native-step-card')).toBeInViewport({ ratio: .98 });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "Finding evidence", exact: true }).click();
      await expect(map).toBeVisible();
      expect(await canvas.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    } else {
      await expect(map).toHaveCount(0);
      await expect(canvas.getByText("Release completed", { exact: true })).toBeVisible();
    }
    const steps = canvas.locator(".native-step-card");
    await expect(steps.first()).toContainText("Event 2");
    await expect(steps.last()).toHaveAttribute("aria-current", "step");
    await steps.first().click();
    await expect(page.getByLabel("Replay position")).toHaveValue("2");
    await expect(steps.first()).toHaveAttribute("aria-current", "step");
  });
}
