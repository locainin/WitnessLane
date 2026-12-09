// What: End-to-end Jump-to-first-finding verification across real offline viewer.html, uploaded recordings, all finding kinds, and companion-only TSan reports
// Why: Guards against regressions where Jump to first finding opens no scene, fails after tab switching, throws errors, or breaks under real Worker execution
// Expected: Every finding kind and companion-only recording navigates cleanly via Jump to first finding with zero page errors and re-opens after switching to Functions

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { heapRecording } from "../../fixtures/core/heap";
import { deadlockRecording, mutexRecording } from "../../fixtures/core/mutex";
import { addFixtureProcessProof, raceNativeFixture } from "../../fixtures/core/native";
import { companionFixture, recordingJson } from "../../fixtures/core/trace";
import { blockCaptureRequests, expect, openAppWithEvents, test } from "../fixtures/app";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

test.describe("Jump to first finding — real viewer and upload gates", () => {
  test("Real generated offline viewer.html (file://) jumps to first finding and re-jumps after Functions", async ({ page }) => {
    const wlBin = join(repoRoot, "target", "release", "wl");
    expect(existsSync(wlBin), "Release wl binary must be built").toBe(true);

    const scratch = mkdtempSync(join(tmpdir(), "wl-e2e-viewer-"));
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    try {
      const env = {
        ...process.env,
        XDG_STATE_HOME: join(scratch, "state"),
        XDG_CACHE_HOME: join(scratch, "cache"),
        DISPLAY: "",
        WAYLAND_DISPLAY: "",
      };
      const capture = spawnSync(
        wlBin,
        ["--no-open", "--deadline", "3", join(repoRoot, "examples/data-race/cross_language_write.c")],
        { cwd: repoRoot, env, encoding: "utf8" },
      );
      expect(capture.status).toBe(0);

      const runsDir = join(scratch, "state", "witnesslane", "runs");
      const files = spawnSync("find", [runsDir, "-maxdepth", "2", "-name", "trace.json"], { encoding: "utf8" })
        .stdout.trim()
        .split("\n")
        .filter(Boolean);
      expect(files.length).toBeGreaterThan(0);

      const view = spawnSync(wlBin, ["view", files[0]!], { cwd: repoRoot, env, encoding: "utf8" });
      expect(view.status).toBe(0);
      const htmlPath = view.stdout.trim();
      expect(existsSync(htmlPath)).toBe(true);
      expect(readFileSync(htmlPath, "utf8")).toContain('data-provenance="supervised"');

      await page.goto(pathToFileURL(htmlPath).href, { waitUntil: "domcontentloaded" });

      const jump = page.getByRole("button", { name: "Jump to first finding", exact: true });
      await expect(jump).toBeEnabled({ timeout: 15_000 });
      await jump.click();

      const canvas = page.getByRole("region", { name: "Interaction canvas" });
      await expect(canvas).toHaveAttribute("data-finding", "true");

      // Switch to Functions mode, then re-click Jump to first finding — must reopen the finding scene cleanly
      const functionsTab = page.getByRole("button", { name: "Functions", exact: true });
      if (await functionsTab.isVisible()) {
        await functionsTab.click();
        await jump.click();
        await expect(canvas).toHaveAttribute("data-finding", "true");
      }

      expect(pageErrors).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("Upload recordings across heap, race, mutex misuse, deadlock, and companion-only TSan all jump cleanly", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await blockCaptureRequests(page);
    await openAppWithEvents(page);

    const uaf = await heapRecording("uaf");
    const race = (await raceNativeFixture()).bundle;
    await addFixtureProcessProof(race);
    const misuse = await mutexRecording(true);
    const deadlock = await deadlockRecording([1, 0, null, null]);
    const companionBundle = await companionFixture();
    // Clear the primary trace's failed check so ONLY the separate TSan companion report exists
    for (const event of companionBundle.primary.timeline.events) {
      if (event.kind === "check") {
        event.passed = true;
        event.value = event.expected;
      }
    }

    const cases = [
      { name: "uaf.json", payload: recordingJson(uaf), expectCanvasFinding: true },
      { name: "race.json", payload: recordingJson(race), expectCanvasFinding: true },
      { name: "misuse.json", payload: recordingJson(misuse), expectCanvasFinding: true },
      { name: "deadlock.json", payload: recordingJson(deadlock), expectCanvasFinding: true },
      { name: "companion-only.json", payload: JSON.stringify(companionBundle), expectCanvasFinding: false },
    ];

    for (const item of cases) {
      await page.locator("#recording-file").setInputFiles({
        name: item.name,
        mimeType: "application/json",
        buffer: Buffer.from(item.payload),
      });

      const jump = page.getByRole("button", { name: "Jump to first finding", exact: true });
      await expect(jump, `${item.name}: Jump to first finding enabled`).toBeEnabled({ timeout: 15_000 });
      await jump.click();

      if (item.expectCanvasFinding) {
        const canvas = page.getByRole("region", { name: "Interaction canvas" });
        await expect(canvas, `${item.name}: canvas shows finding`).toHaveAttribute("data-finding", "true");
        const functionsTab = page.getByRole("button", { name: "Functions", exact: true });
        if (await functionsTab.isVisible()) {
          await functionsTab.click();
          await jump.click();
          await expect(canvas, `${item.name}: re-jump after Functions`).toHaveAttribute("data-finding", "true");
        }
      } else {
        const separate = page.getByRole("region", { name: "Separate ThreadSanitizer run" });
        await expect(separate, `${item.name}: opens separate TSan companion report`).toContainText("WARNING: ThreadSanitizer: data race");
      }
    }

    expect(pageErrors).toEqual([]);
  });
});
