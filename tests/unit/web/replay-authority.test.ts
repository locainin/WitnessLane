// What: Checks replay and review share one validated evidence source (target ordering, diagnostics, selection persistence, replacement hygiene, jumps).
// Why: Protects the src/core/recording/index, src/core/review/check-registry, src/core/review/recording, and src/web/replay invariants against regressions.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright";
import { finding } from "../../../src/core/review/check-registry";
import type { RecordedFinding } from "../../../src/core/review/recording";
import { traceIndex } from "../../../src/core/trace/indexing";
import { contextRecording, setFixtureCPreflight, setFixtureProcessV2 } from "../../fixtures/core/native";
import { abstractRecording } from "../../fixtures/core/race";
import { fixture, journalFindingRecording, open, recordingJson } from "../../fixtures/core/trace";

let browser: Browser;
let page: Page;
let harness: string;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  const build = await Bun.build({ entrypoints: ["tests/fixtures/web/replay-authority-harness.ts"], target: "browser", format: "iife" });
  if (!build.success) throw new AggregateError(build.logs, "Could not build replay test harness");
  harness = await build.outputs[0]!.text();
  server = Bun.serve({ port: 0, fetch: () => new Response("<main></main>", { headers: { "content-type": "text/html" } }) });
  browser = await chromium.launch();
});
beforeEach(async () => {
  page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.addScriptTag({ content: harness });
});
afterEach(async () => { await page.close(); });
afterAll(async () => { await browser?.close(); await server?.stop(); });

async function inputs() {
  const { trace } = await contextRecording();
  trace.envelope.timeline.origin = "native-recording";
  const unproved = JSON.stringify(trace.envelope);
  await setFixtureCPreflight(trace.envelope);
  await setFixtureProcessV2(trace.envelope);
  return { unproved, qualified: JSON.stringify(trace.envelope),
    check: String(trace.orderedEvents.findIndex(({ id }) => id === "e10") + 1),
    access: String(trace.orderedEvents.findIndex(({ id }) => id === "e4") + 1) };
}

function journalItem(sequence: string) {
  return finding("invalid-mutex-operation", `journal-${sequence}`, "Rejected unlock", [], { siteIds: ["s1"], detail: {
    kind: "mutex", subtype: "rejected-unlock", instance: "1", mode: "pthread-errorcheck", address: "512", tid: "2",
    operationSite: "s1", creationSite: "g-c-pthread-1000001", statusCode: "1", sequence,
  } });
}

test("Orders review targets and labels unproved race diagnostic", async () => {
  const bundle = await fixture();
  const positions = traceIndex(await open(bundle)).eventPositions;
  const report = { kind: "detector", origin: "detector-report", reportId: "reported", index: 0,
    engine: "external-detector", family: "data-race" } as const;
  const check = (eventId: string): RecordedFinding => ({ kind: "check", origin: "recorded-check", engine: "witnesslane", eventId });
  const findings: RecordedFinding[] = [
    { kind: "retained-check", origin: "recorded-check", engine: "witnesslane", index: 2, qualification: "process-unproved" },
    finding("invalid-free", "unpositioned", "Unpositioned", [], { reportId: "other" }),
    check("e10"),
    finding("invalid-free", "later", "Later", ["e9"]),
    { ...report, cycleIndex: 1 },
    check("e5"),
    finding("invalid-free", "same", "Same position", ["e5"]),
    report,
  ];
  await page.evaluate((input) => window.replayAuthorityHarness.open(input), recordingJson(bundle));
  await page.evaluate((items) => window.replayAuthorityHarness.release(0, items), findings);
  const keys = await page.locator(".automatic-review button[data-finding-key]")
    .evaluateAll((btns) => btns.map((b) => JSON.parse((b as HTMLElement).dataset["findingKey"]!)));
  expect(keys).toEqual([
    ["report", 0, 1], ["report", 0, 0], ["event", positions.get("e5")],
    ["native", "invalid-free", "same"], ["native", "invalid-free", "later"], ["event", positions.get("e10")],
    ["retained", 2], ["native", "invalid-free", "unpositioned"],
  ]);

  const race = await abstractRecording();
  const diagnostic = { ...finding("data-race", "unproved-race", "Data race", ["child-write", "root-write"]), qualification: "process-unproved" as const };
  await page.evaluate((input) => window.replayAuthorityHarness.open(input), JSON.stringify(race));
  await page.evaluate((item) => window.replayAuthorityHarness.release(1, [item]), diagnostic);
  await page.getByRole("region", { name: "Automatic review" }).getByRole("button", { name: /Data race.*process-unproved$/ }).click();
  const panel = page.getByRole("region", { name: "Independent race diagnostic · process-unproved" });
  expect(await panel.textContent()).toContain("Diagnostic only: process identity was not proved");
});

test("Keeps event selection across review and resumes from cursor if removed", async () => {
  const bundle = await fixture();
  const positions = traceIndex(await open(bundle)).eventPositions;
  const pos10 = positions.get("e10")!;
  const pos5 = positions.get("e5")!;
  const check = (eventId: string): RecordedFinding => ({ kind: "check", origin: "recorded-check", engine: "witnesslane", eventId });
  await page.evaluate((input) => window.replayAuthorityHarness.open(input), recordingJson(bundle));
  await page.getByRole("region", { name: "Automatic review" })
    .getByRole("button", { name: `Recorded failed check · process-unproved · Event ${pos10}` })
    .evaluate((b: HTMLButtonElement) => b.click());
  await page.evaluate((items) => window.replayAuthorityHarness.release(0, items),
    [check("e5"), check("e10"), finding("invalid-free", "same-pos", "Same position", ["e10"])]);
  await page.getByText("More navigation", { exact: true }).click();
  await page.getByRole("button", { name: "Next finding", exact: true }).click();
  expect(await page.getByLabel("Replay position").inputValue()).toBe(String(pos10));
  expect(await page.getByRole("region", { name: "Interaction canvas" }).textContent()).toContain("Same position");

  await page.evaluate((input) => window.replayAuthorityHarness.open(input), recordingJson(bundle));
  await page.getByRole("region", { name: "Automatic review" })
    .getByRole("button", { name: `Recorded failed check · process-unproved · Event ${pos10}` })
    .evaluate((b: HTMLButtonElement) => b.click());
  await page.evaluate((items) => window.replayAuthorityHarness.release(1, items), [check("e5")]);
  await page.getByText("More navigation", { exact: true }).click();
  await page.getByRole("button", { name: "Previous finding", exact: true }).click();
  expect(await page.getByLabel("Replay position").inputValue()).toBe(String(pos5));
});

test("Ignores mismatched evidence and stale review results", async () => {
  const { unproved, qualified, check, access } = await inputs();
  await page.evaluate(({ input, other }) => window.replayAuthorityHarness.open(input, other), { input: unproved, other: qualified });
  await page.evaluate(() => window.replayAuthorityHarness.release(0));
  const detail = page.getByRole("region", { name: "Recorded event detail" });
  await page.getByLabel("Replay position").fill(access);
  expect(await detail.textContent()).toContain("Lock context is unavailable");
  await page.getByLabel("Replay position").fill(check);
  expect(await detail.textContent()).toContain("Recorded failure · process-unproved");

  await page.evaluate((input) => window.replayAuthorityHarness.open(input), qualified);
  await page.evaluate((input) => window.replayAuthorityHarness.open(input), unproved);
  await page.evaluate(() => window.replayAuthorityHarness.release(1));
  expect(await page.locator(".automatic-review").textContent()).toContain("Reviewing recorded evidence");
  await page.evaluate(() => window.replayAuthorityHarness.release(2));
  expect(await page.getByRole("button", { name: "Jump to first finding" }).isEnabled()).toBe(true);
});

test("Replacement clears filters, metadata, and retires graph observers", async () => {
  const first = await fixture();
  const second = await journalFindingRecording();
  await page.evaluate(() => {
    const active = new Set<ResizeObserver>();
    const Original = window.ResizeObserver;
    window.ResizeObserver = class extends Original {
      override observe(t: Element, o?: ResizeObserverOptions) { super.observe(t, o); if (t.matches(".graph-viewport")) active.add(this); }
      override disconnect() { super.disconnect(); active.delete(this); }
    };
    Object.defineProperty(window, "replayGraphObservers", { get: () => active.size });
  });
  await page.evaluate((input) => window.replayAuthorityHarness.open(input), recordingJson(first));
  expect(await page.evaluate(() => Reflect.get(window, "replayGraphObservers"))).toBe(1);
  await page.getByLabel("Replay position").fill("8");
  await page.getByLabel("Search recorded names and sites").evaluate((el: HTMLInputElement) => {
    el.value = "no matching event"; el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.evaluate((input) => window.replayAuthorityHarness.open(input), JSON.stringify(second));
  expect(await page.evaluate(() => Reflect.get(window, "replayGraphObservers"))).toBe(1);
  expect(await page.getByLabel("Replay position").inputValue()).toBe("0");
  expect(await page.getByLabel("Search recorded names and sites").inputValue()).toBe("");
});

test("Supports repeated check jumps, back-to-replay, and journal-only navigation", async () => {
  const bundle = await fixture();
  Object.assign(bundle.events.find((e) => e.id === "e5")!, { kind: "check", value: "0", expected: "1", passed: false });
  const findings: RecordedFinding[] = ["e5", "e10"].map((eventId) => ({ kind: "check", origin: "recorded-check", engine: "witnesslane", eventId }));
  await page.evaluate((input) => window.replayAuthorityHarness.open(input), recordingJson(bundle));
  await page.evaluate((items) => window.replayAuthorityHarness.release(0, items), findings);
  const slider = page.getByLabel("Replay position");
  await slider.fill("6");
  await page.getByRole("button", { name: "Jump to first finding" }).click();
  expect(await slider.inputValue()).toBe("4");
  await page.getByRole("group", { name: "Finding workspace" }).getByRole("button", { name: "Back to replay" }).click();
  expect(await slider.inputValue()).toBe("6");

  const journal = await journalFindingRecording();
  Object.assign(journal.timeline, { events: [], relations: [], calls: [], threads: [], resourceInstances: [] });
  journal.timeline.coverage.eventKinds = [];
  await page.evaluate((input) => window.replayAuthorityHarness.open(input), JSON.stringify(journal));
  await page.evaluate((items) => window.replayAuthorityHarness.release(1, items), ["2", "4"].map(journalItem));
  await page.getByRole("button", { name: "Jump to first finding" }).click();
  await page.getByRole("group", { name: "Finding workspace" }).getByRole("button", { name: "Journal evidence" }).click();
  const current = page.getByRole("region", { name: "Native mutex journal events" }).locator('[aria-current="true"]');
  expect(await current.textContent()).toContain("journal sequence 2");
  await page.getByText("More navigation", { exact: true }).click();
  await page.getByRole("button", { name: "Next finding", exact: true }).click();
  expect(await current.textContent()).toContain("journal sequence 4");
  expect(await page.locator(".replay-position").textContent()).toBe("No recorded events");
});
