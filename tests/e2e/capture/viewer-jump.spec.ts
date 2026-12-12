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
const wlBin = join(repoRoot, "target", "release", "wl");

// The final stdout line identifies the artifact even when the CLI prints a status first
function runWl(home: string, ...args: string[]): string {
  const result = spawnSync(wlBin, args, { cwd: repoRoot, encoding: "utf8", env: {
    ...process.env, XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
    DISPLAY: "", WAYLAND_DISPLAY: "",
  } });
  expect(result.status, result.stderr).toBe(0);
  const path = result.stdout.trim().split("\n").at(-1)!;
  expect(existsSync(path)).toBe(true);
  return path;
}

test("Empty CLI launch and import", async ({ page }, info) => {
  const path = runWl(info.outputDir);
  await page.goto(pathToFileURL(path).href);
  const welcome = page.getByRole("heading", { name: "Explore a program" });
  await expect(welcome).toBeVisible();
  await page.locator(".empty-workspace input").setInputFiles("tests/fixtures/recordings/c-host.json");
  await expect(page.getByLabel("Replay position")).toBeEnabled();
  await expect(welcome).toBeHidden();
  await expect(page.getByRole("tablist", { name: "Workspace views" })).toBeHidden();
  await expect(page.getByRole("region", { name: "Selected run context" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Replay", exact: true })).toBeVisible();
});

test.describe("Jump to first finding — real viewer and upload gates", () => {
  for (const example of ["data-race/cross_language_write.c", "deadlock/rust_std_three_way_ffi.rs"]) {
    test(`Offline finding · ${example}`, async ({ page }) => {
      const scratch = mkdtempSync(join(tmpdir(), "wl-e2e-viewer-"));
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));

      try {
        const trace = runWl(scratch, "--no-open", "--deadline", "3", join(repoRoot, "examples", example));
        // Bare wl must still start fresh after a successful capture
        await page.goto(pathToFileURL(runWl(scratch)).href);
        await expect(page.getByRole("heading", { name: "Explore a program" })).toBeVisible();
        const htmlPath = runWl(scratch, "view", trace);
        expect(readFileSync(htmlPath, "utf8")).toContain('data-provenance="supervised"');

        await page.goto(pathToFileURL(htmlPath).href, { waitUntil: "domcontentloaded" });

        const jump = page.getByRole("button", { name: "Jump to first finding", exact: true });
        await expect(jump).toBeEnabled({ timeout: 15_000 });
        await expect(page.getByRole("heading", { name: "Explore a program" })).toBeHidden();
        await expect(page.getByRole("region", { name: "Run history" })).toBeHidden();
        await expect(page.locator(".replay-inspector")).not.toContainText("Findings withheld");
        await jump.click();

        const canvas = page.getByRole("region", { name: "Interaction canvas" });
        await expect(canvas).toHaveAttribute("data-finding", "true");

        // Snapshot sites have no current invocation, even at a nonzero replay position
        const currentCall = page.locator('.graph-node .node-select[aria-current="true"]');
        // The root stays T1 even when only the workers appear in the cycle
        if (example.startsWith("deadlock/")) {
          await expect(currentCall).toHaveCount(0);
          await expect(canvas.locator(".mutex-thread-card.thread-1 strong").first()).toContainText("T2 · Thread");
        } else {
          await expect(currentCall).toHaveCount(1);
          await expect(canvas.locator(".race-thread-box.thread-0 .race-actor-top strong")).toHaveText("T1");
        }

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
  }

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
