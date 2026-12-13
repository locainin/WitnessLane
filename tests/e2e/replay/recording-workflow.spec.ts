// What: E2E tests for end-to-end replay recording workflows, playback controls, and malformed import rejection.
// Why: Protects full recording-to-replay inspection, graph-port seeking, XSS safety, and error preservation.
// Expected: Recordings replay accurately across C/Rust hosts; hostile labels stay inert and invalid imports fail closed.

import { createHash } from "node:crypto";
import { canonicalSiteMap } from "../../../src/core/trace";
import { readFixtureData, readFixtureTrace, recordingJson } from "../../fixtures/core/trace";
import { blockCaptureRequests, expect, openAppWithEvents as open, test, uploadSource } from "../fixtures/app";

test.describe("Replay recording workflow", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Replay requires recording", async ({ page }) => {
    await open(page);
    await page.getByRole("tab", { name: "Replay", exact: true }).click();
    await expect(page.getByText(/no execution recording loaded/i)).toBeVisible();
    await page.getByText("More navigation", { exact: true }).click();
    for (const name of ["Previous", "Next", "Play", "Next crossing"]) {
      await expect(page.getByRole("button", { name, exact: true })).toBeDisabled();
    }
    const replay = page.locator("#replay-view");
    await expect(replay.getByRole("button", { name: "Import recording", exact: true })).toBeVisible();
    await expect(replay.getByRole("separator")).toHaveCount(0);
    await expect(replay).not.toContainText("bun run capture");
  });

  for (const host of ["c-host", "rust-host"]) {
    test(`Native replay ${host}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
      const path = `tests/fixtures/recordings/follow-${host}.json`;
      const trace = await readFixtureTrace(path);
      const check = trace.orderedEvents.find((event) => event.kind === "check" && event.passed === false)!;
      const checkPosition = trace.orderedEvents.indexOf(check) + 1;
      const checkSite = trace.bundle.siteMap.find((site) => site.id === check.siteId)!;
      const snapshot = trace.bundle.sources.find((source) => source.id === checkSite.sourceId)!;
      const recordedThread = trace.bundle.threads.find((thread) => thread.id === check.threadId)!;
      const read = trace.orderedEvents.find((event) => event.kind === "valueread" && event.resourceInstanceId)!;
      const instance = trace.bundle.resourceInstances.find((item) => item.id === read.resourceInstanceId)!;
      await open(page);
      await page.locator("#recording-file").setInputFiles(path);
      await expect(page.getByLabel("Replay position")).toBeEnabled();
      await expect(page.getByRole("tab", { name: "Replay" })).toHaveAttribute("aria-selected", "true");
      await expect(page.locator(".recording-description")).toContainText("Native recording");
      const graph = page.getByRole("region", { name: "Relationship map" });
      const key = graph.getByRole("group", { name: "Graph line key" });
      await expect(key).toContainText("Source site");
      await expect(key).toContainText("Recorded scope");
      const firstCard = graph.locator(".node-box").first();
      const initialPosition = await firstCard.evaluate((node) => [node.getAttribute("x"), node.getAttribute("y")]);
      await graph.locator(`.node-select[data-evidence-id="${instance.resourceId}"]`).focus();
      await page.keyboard.press("Enter");
      await page.getByRole("region", { name: "Recorded event detail" }).getByRole("button", { name: "Pin resource" }).click();
      await page.getByRole("button", { name: "Next access" }).click();
      await expect(page.getByRole("region", { name: "Recorded event detail" })).toContainText(`Retained value${read.value} · unverified`);
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await page.getByRole("button", { name: "Previous", exact: true }).click();
      await expect(page.getByRole("region", { name: "Recorded event detail" })).toContainText(`Retained value${read.value} · unverified`);
      await page.getByLabel("Pause at finding").uncheck();
      await page.getByLabel("Replay cadence").selectOption("100");
      await page.getByRole("button", { name: "Play", exact: true }).click();
      await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Pause", exact: true }).click();
      await page.getByRole("button", { name: "Play", exact: true }).click();
      await expect(page.locator(".replay-position")).toHaveText(`${trace.orderedEvents.length} / ${trace.orderedEvents.length} events`, { timeout: 15_000 });
      await expect(page.getByRole("button", { name: "Play", exact: true })).toBeDisabled();
      await page.locator(".recorded-row").filter({ hasText: checkSite.label }).last().click();
      const detail = page.getByRole("region", { name: "Recorded event detail" });
      await expect(detail).toContainText(`Retained value${check.value} · unverified`);
      await expect(detail).toContainText(`Retained expected value${check.expected} · unverified`);
      await expect(detail).toContainText("Recorded failure · process-unproved");
      await expect(detail).toContainText(`Thread ${recordedThread.nativeId}`);
      await detail.getByRole("button", { name: /show (?:recorded|instrumented) source/i }).click();
      await expect(page.getByLabel("Recorded source", { exact: true })).toHaveText(snapshot.text);
      await expect(page.getByLabel("Recorded source", { exact: true }).locator("mark")).toHaveText(snapshot.text.slice(checkSite.range.start, checkSite.range.end));
      if (checkSite.original) {
        const original = trace.bundle.sources.find((source) => source.id === checkSite.original!.sourceId)!;
        await detail.getByRole("button", { name: /show original mapping/i }).click();
        await expect(page.getByLabel("Original recorded source").locator("mark")).toHaveText(original.text.slice(checkSite.original.range.start, checkSite.original.range.end));
      }
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByLabel("Filter thread").selectOption(recordedThread.id);
      await page.getByRole("button", { name: "Follow resource" }).click();
      await expect(page.locator(".recorded-row").filter({ hasText: checkSite.label })).toBeVisible();
      expect(await firstCard.evaluate((node) => [node.getAttribute("x"), node.getAttribute("y")])).toEqual(initialPosition);
      await page.getByRole("button", { name: "Clear filters" }).click();

      await uploadSource(page, "int edited(void) { return 9; }");
      await page.getByRole("region", { name: "Run history" }).getByRole("button", { name: `Imported · follow-${host}.json` }).click();
      await page.getByLabel("Replay position").fill(String(checkPosition));
      await expect(page.locator(".replay-position")).toHaveText(`${checkPosition} / ${trace.orderedEvents.length} events`);
      expect(errors).toEqual([]);
    });
  }

  test("Hostile recording labels", async ({ page }) => {
    const trace = await readFixtureData("tests/fixtures/recordings/c-host.json");
    const site = trace.siteMap.find((item) => trace.events.some((event) => event.siteId === item.id))!;
    site.label = `<svg onload="window.injected=true">${"🦆".repeat(240)}`;
    trace.instrumentation.siteMapHash = createHash("sha256").update(canonicalSiteMap(trace.siteMap)).digest("hex");
    await open(page);
    await page.locator("#recording-file").setInputFiles({ name: "hostile.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(trace)) });
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await page.getByLabel("Pause at finding").uncheck();
    await page.getByLabel("Replay cadence").selectOption("100");
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect(page.locator(".replay-position")).toHaveText(`${trace.events.length} / ${trace.events.length} events`, { timeout: 15_000 });
    const row = page.locator(".recorded-row").filter({ hasText: "<svg onload=" }).first();
    await expect(row).toBeVisible();
    const displayed = await row.textContent();
    expect(displayed!.length).toBeLessThan(160);
    expect(displayed).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(await page.evaluate(() => (window as Window & { injected?: boolean }).injected)).toBeUndefined();
    await expect(page.locator("svg[onload], img, foreignObject")).toHaveCount(0);
  });

  test("Map pauses playback", async ({ page }) => {
    await open(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Source", exact: true }).click();
    const position = await page.locator(".replay-position").textContent();
    await page.waitForTimeout(800);
    expect(await page.locator(".replay-position").textContent()).toBe(position);
    await page.getByRole("tab", { name: "Replay", exact: true }).click();
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await expect(page.locator(".replay-position")).toHaveText(position!);
  });

  test("Recorded ports select", async ({ page }) => {
    const trace = await readFixtureTrace("tests/fixtures/recordings/c-host.json");
    const check = trace.orderedEvents.find((event) => event.kind === "check")!;
    await open(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    await page.getByLabel("Pause at finding").uncheck();
    await page.getByLabel("Replay cadence").selectOption("100");
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect(page.locator(".replay-position")).toHaveText(`${trace.orderedEvents.length} / ${trace.orderedEvents.length} events`, { timeout: 15_000 });
    const port = page.getByRole("region", { name: "Relationship map" }).locator(`.graph-port[data-evidence-id="${check.siteId}"]`).first();
    // The empty end of the row should select the same evidence as its label
    await port.scrollIntoViewIfNeeded();
    expect(await port.evaluate((row) => {
      const box = row.getBoundingClientRect();
      return row.contains(document.elementFromPoint(box.right - 18, box.top + box.height / 2));
    })).toBe(true);
    await port.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".replay-position")).toHaveText(`${trace.orderedEvents.indexOf(check) + 1} / ${trace.orderedEvents.length} events`);
    await expect(page.getByRole("region", { name: "Recorded event detail" })).toContainText(`Retained value${check.value} · unverified`);
  });

  test("Manual controls pause", async ({ page }) => {
    const trace = await readFixtureTrace("tests/fixtures/recordings/c-host.json");
    await open(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    const position = page.locator(".replay-position");
    const seek = page.getByLabel("Replay position");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await page.getByRole("button", { name: "Next", exact: true }).click();
    for (const action of ["Previous", "Next", "scrub"]) {
      await page.getByRole("button", { name: "Play", exact: true }).click();
      if (action === "scrub") {
        await seek.fill("1");
        await expect(position).toHaveText(`1 / ${trace.orderedEvents.length} events`);
      } else await page.getByRole("button", { name: action, exact: true }).click();
      await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
      const current = await position.textContent();
      await page.waitForTimeout(650);
      await expect(position).toHaveText(current!);
    }
    await expect(position).toHaveText(`1 / ${trace.orderedEvents.length} events`);
  });

  test("Replacement error state", async ({ page }) => {
    const trace = await readFixtureData("tests/fixtures/recordings/follow-c-host.json");
    const schema = structuredClone(trace); schema.schemaVersion = 2 as 1;
    const reference = structuredClone(trace); reference.events[0]!.threadId = "missing-thread";
    const hash = structuredClone(trace); hash.sources[0]!.sha256 = "0".repeat(64);
    const ordering = structuredClone(trace);
    const thread = ordering.events[0]!.threadId;
    const sameThread = ordering.events.filter((event) => event.threadId === thread)
      .sort((a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1);
    ordering.relations.push({ beforeId: sameThread.at(-1)!.id, afterId: sameThread[0]!.id, kind: "order" });
    const cases: { name: string; buffer: Buffer; error: RegExp }[] = [
      { name: "invalid.json", buffer: Buffer.from("{"), error: /not valid JSON/i },
      { name: "oversize.json", buffer: Buffer.alloc(8 * 1024 * 1024 + 1), error: /8 MiB/ },
      { name: "utf8.json", buffer: Buffer.from([0xff]), error: /UTF-8/i },
      { name: "schema.json", buffer: Buffer.from(recordingJson(schema)), error: /supported version|schema version/i },
      { name: "reference.json", buffer: Buffer.from(recordingJson(reference)), error: /unknown event thread/i },
      { name: "hash.json", buffer: Buffer.from(recordingJson(hash)), error: /source hash mismatch/i },
      { name: "ordering.json", buffer: Buffer.from(recordingJson(ordering)), error: /ordering relations contain a cycle/i },
    ];
    await open(page);
    await page.locator("#recording-file").setInputFiles("tests/fixtures/recordings/follow-c-host.json");
    await expect(page.getByLabel("Replay position")).toBeEnabled();
    for (const item of cases) {
      await page.locator("#recording-file").setInputFiles({ name: item.name, mimeType: "application/json", buffer: item.buffer });
      await expect(page.locator("#status")).toContainText(item.error);
      await expect(page.locator(".recording-description")).toContainText(trace.runId);
    }
  });
});
