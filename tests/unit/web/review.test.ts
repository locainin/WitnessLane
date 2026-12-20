// What: Tests web review coverage, execution status, and analysis worker (Review coverage, Review execution, Review worker).
// Why: Protects the src/core/evidence/failed-checks, src/core/recording/index, src/core/review/check-registry, and src/web/review invariants.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import type { RetainedFailedCheck } from "../../../src/core/evidence/failed-checks";
import { readRecording } from "../../../src/core/recording/index";
import { checkOutcome, finding, systemChecks, unavailable } from "../../../src/core/review/check-registry";
import { reviewTimeline } from "../../../src/core/review/recording";
import { canonicalSiteMap, sha256 } from "../../../src/core/trace";
import { captureMetadata } from "../../../src/web/capture/metadata";
import { executeReview, executeWorkerReview } from "../../../src/web/review/execution";
import { startReview } from "../../../src/web/review/worker";
import { deadlockRecording, mutexRecording } from "../../fixtures/core/mutex";
import { addFixtureProcessProof, emptyNativeFixture, raceNativeFixture } from "../../fixtures/core/native";
import { companionFixture } from "../../fixtures/core/trace";

describe("Review coverage", () => {
  let browser: Browser;
  let page: Page;
  let harness: string;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    const build = await Bun.build({ entrypoints: ["tests/fixtures/web/review-coverage-harness.ts"], target: "browser", format: "iife" });
    if (!build.success) throw new AggregateError(build.logs, "Could not build review test harness");
    harness = await build.outputs[0]!.text();
    const worker = await Bun.build({ entrypoints: ["src/web/review/analysis-worker.ts"], target: "browser", format: "iife" });
    if (!worker.success) throw new AggregateError(worker.logs, "Could not build analysis worker");
    const workerScript = await worker.outputs[0]!.text();
    server = Bun.serve({ port: 0, fetch(req) {
      const path = new URL(req.url).pathname;
      const js = { headers: { "content-type": "text/javascript" } };
      if (path === "/analysis-worker.js" || path === "/demo/analysis-worker.js") return new Response(workerScript, js);
      if (path === "/app.js" || path === "/demo/app.js") return new Response(harness, js);
      const entry = path === "/demo/index.html" ? "./app.js" : "/app.js";
      return new Response(`<script type="module" src="${entry}"></script><main></main>`, { headers: { "content-type": "text/html" } });
    } });
    browser = await chromium.launch();
  });
  beforeEach(async () => {
    page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.port}/`);
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { try { await browser?.close(); } finally { await server?.stop(); } });

  async function baseline() {
    const recording = await readRecording(JSON.stringify(await emptyNativeFixture()));
    return { trace: recording.timeline!, evidence: recording.native!.envelope };
  }

  test("Review workers load beside the viewer on nested routes and static hosts", async () => {
    const fixture = JSON.stringify(await emptyNativeFixture());
    for (const [route, expected] of [
      ["/runs/123", "/analysis-worker.js"],
      ["/demo/index.html", "/demo/analysis-worker.js"],
    ] as const) {
      await page.goto(new URL(route, page.url()).href);
      const request = page.waitForRequest("**/analysis-worker.js", { timeout: 3000 });
      await page.evaluate((input) => window.reviewCoverageHarness.reviewRecording(input), fixture);
      expect(new URL((await request).url()).pathname).toBe(expected);
    }
  });

  test("Labels same-run TSan, disabled detector, and companion failure outcomes", async () => {
    const fixture = await emptyNativeFixture();
    fixture.timeline.supervisor.code = "0";
    const sameRun = { ...fixture, reports: [], observationProfile: "observe-tsan" as const,
      rawChannels: { events: { text: "", truncated: false }, native: { text: "", truncated: false }, tsan: { text: "", truncated: false } } };
    await addFixtureProcessProof(sameRun);
    await page.evaluate((v) => window.reviewCoverageHarness.coverageRecording(v), JSON.stringify(sameRun));
    expect(await page.locator(".analysis-summary").textContent()).toContain("ThreadSanitizer in this execution · incomplete");
    expect(captureMetadata({ profile: "observe-tsan" })).toContain("ThreadSanitizer in this execution · enabled");

    const input = await companionFixture();
    input.companion.recording.output.stderr += "FATAL: ThreadSanitizer: runtime initialization failed\n";
    input.companion.recording.rawChannels.tsan.truncated = true;
    Object.assign(input.companion.recording.timeline.supervisor, { termination: "timeout", code: null });
    await page.evaluate((v) => window.reviewCoverageHarness.reviewRecording(v), JSON.stringify(input));
    await page.waitForSelector(".review-result-lines", { timeout: 3000 });
    const outcome = "detector channel · runtime failure · output truncated · run timed out";
    expect(await page.locator(".review-result-lines").textContent()).toContain(outcome);
    expect(await page.getByRole("region", { name: "Separate ThreadSanitizer run" }).textContent()).toContain(outcome);
  });

  test("Shows collapsed check counts, ordered overlaps, sampled waits, and clickable coverage sources", async () => {
    const { trace } = await baseline();
    const sites = trace.bundle.siteMap.slice(0, 2);
    const checks = systemChecks({
      "heap-use-after-free": checkOutcome([finding("heap-use-after-free", "a", "A", []), finding("heap-use-after-free", "b", "B", [])], 3, "Partial."),
      "data-race": { ...unavailable("incomplete", "Unqualified.", 2), occurrenceKind: "ordered-address-pairs" as const, sourceSiteIds: sites.map(({ id }) => id) },
      "mutex-deadlock": { ...unavailable("incomplete", "Sampled.", 2), occurrenceKind: "sampled-mutex-wait-edges" as const },
    });
    await page.evaluate(({ trace, checks }) => window.reviewCoverageHarness.checks(trace, checks), { trace, checks });
    expect(await page.locator('[data-check-id="heap-use-after-free"] > summary').innerText()).toContain("2 findings · 3");
    expect(await page.locator('[data-check-id="data-race"] > summary').textContent()).toContain("2 ordered");
    expect(await page.locator('[data-check-id="mutex-deadlock"] summary small').textContent()).toBe("2 waits");

    const row = page.locator('[data-check-id="data-race"]');
    await row.locator("summary").click();
    await row.locator(".check-source-actions button").first().click();
    expect(await page.locator("main").getAttribute("data-selected-site")).toBe(sites[0]!.id);
  });

  test("Separates process-unproved counts, raw diagnostics, withheld compiler observations, and retained checks", async () => {
    const { bundle, report } = await raceNativeFixture();
    const check = bundle.timeline.events.find((e) => e.kind === "check")!;
    bundle.timeline.siteMap.find((s) => s.id === check.siteId)!.checkKind = "predicate";
    check.passed = false;
    bundle.timeline.instrumentation.siteMapHash = await sha256(canonicalSiteMap(bundle.timeline.siteMap));
    const input = JSON.stringify({ ...bundle, observationProfile: "observe-tsan", rawChannels: {
      events: { text: "", truncated: true }, native: { text: "invalid\n", truncated: false }, tsan: { text: report.raw, truncated: false },
    } });
    await page.evaluate((v) => window.reviewCoverageHarness.coverageRecording(v), input);
    const text = await page.locator(".recording-coverage").textContent();
    expect(text).toContain("Application checks · 0 passed · 1 failed · 0 unknown · process-unproved");
    expect(text).toMatch(/raw replay preview.*truncated/i);
    expect(text).toMatch(/raw native journal.*invalid.*invalid JSON/i);

    const mutex = await mutexRecording(false);
    delete mutex.compilerInventory!.processBoundaryProfilesV2;
    const rec = await readRecording(JSON.stringify(mutex));
    await page.evaluate(({ trace, evidence }) => window.reviewCoverageHarness.coverage(trace, evidence),
      { trace: rec.timeline!, evidence: rec.native!.envelope });
    expect(await page.locator(".recording-coverage").textContent()).toMatch(/Compiler sites · \d+ emitted · observations withheld/);
  });

  test("Shows imported provenance notice and groups focused capture review results", async () => {
    const { trace, evidence } = await baseline();
    await page.evaluate(({ trace, evidence }) => window.reviewCoverageHarness.review(trace, evidence, "imported"), { trace, evidence });
    const review = page.getByRole("region", { name: "Automatic review" });
    expect(await review.textContent()).toMatch(/imported.*producer.*not authenticated/i);
    await page.evaluate(({ trace, evidence }) => window.reviewCoverageHarness.review(trace, evidence, "captured"), { trace, evidence });
    expect(await review.textContent()).not.toMatch(/imported.*producer.*not authenticated/i);

    const { bundle, report } = await raceNativeFixture();
    const focused = { ...bundle, reports: [report], observationProfile: "observe-tsan" as const,
      captureOptions: { focus: { kind: "source-lines" as const, lines: [3, 8] } },
      rawChannels: { events: { text: "", truncated: false }, native: { text: "", truncated: false }, tsan: { text: report.raw, truncated: false } } };
    await addFixtureProcessProof(focused);
    await page.evaluate((v) => window.reviewCoverageHarness.reviewRecording(v), JSON.stringify(focused));
    await page.waitForSelector(".review-result-lines", { timeout: 1000 });
    expect(await review.locator(".review-capture-scope").textContent()).toContain("source lines 3, 8");
    const rows = await review.locator(".review-result-lines > *").allTextContents();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("1 recorded failed check · process-unproved");
  });
});

describe("Review execution & worker", () => {
  test("Freezes cloned review and revalidates cloned canonical wait snapshots", async () => {
    const recording = await readRecording(JSON.stringify(await emptyNativeFixture()));
    const work = structuredClone({ trace: recording.timeline!, evidence: recording.native!.envelope, checks: [] });
    expect(executeReview(work).kind).toBe("ready");
    expect(Object.isFrozen(work.trace)).toBe(true);
    expect(Object.isFrozen(work.evidence)).toBe(true);

    const input = await deadlockRecording([1, 0, null, null]);
    const report = input.reports[0]!;
    input.reports = [];
    input.waitSnapshot = { runId: input.timeline.runId, producer: "linux-futex-snapshot", producerVersion: "1", raw: report.raw, sha256: report.sha256 };
    const waitRec = await readRecording(JSON.stringify(input));
    const waitWork = structuredClone({ trace: waitRec.timeline!, evidence: waitRec.native!.envelope, checks: [] });
    const damaged = structuredClone(waitWork);
    damaged.evidence!.waitSnapshot!.raw += " ";
    expect((await executeWorkerReview(damaged)).kind).toBe("error");
    const reply = await executeWorkerReview(waitWork);
    expect(reply.kind).toBe("ready");
    if (reply.kind === "ready") {
      expect(reply.result.findings).toContainEqual(expect.objectContaining({ kind: "native", checkId: "mutex-deadlock", qualification: "process-unproved" }));
    }
  });

  test("Caches worker review by evidence identity and spawns fresh worker on evidence change", async () => {
    const recording = await readRecording(JSON.stringify(await emptyNativeFixture()));
    const trace = recording.timeline!;
    const evidence = recording.native!.envelope;
    const result = reviewTimeline(trace, evidence);
    const workers: FakeWorker[] = [];
    class FakeWorker {
      onmessage: ((e: { data: { kind: "ready"; result: typeof result } }) => void) | null = null;
      constructor() { workers.push(this); }
      postMessage(): void {} terminate(): void {}
      finish(): void { this.onmessage?.({ data: { kind: "ready", result } }); }
    }
    const oldLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
    const oldWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
    Object.defineProperty(globalThis, "location", { configurable: true, value: { protocol: "http:" } });
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: FakeWorker });
    try {
      const checks: RetainedFailedCheck[] = [];
      const work = { trace, evidence, checks };
      const replies: string[] = [];
      startReview(work, ({ kind }) => replies.push(kind));
      workers.at(-1)!.finish();
      startReview(work, ({ kind }) => replies.push(kind));
      await Promise.resolve();
      expect(workers).toHaveLength(1);
      expect(replies).toEqual(["ready", "ready"]);
      const cancel = startReview({ ...work, evidence: { ...evidence } }, ({ kind }) => replies.push(kind));
      expect(workers).toHaveLength(2);
      cancel();
    } finally {
      if (oldLoc) Object.defineProperty(globalThis, "location", oldLoc); else Reflect.deleteProperty(globalThis, "location");
      if (oldWorker) Object.defineProperty(globalThis, "Worker", oldWorker); else Reflect.deleteProperty(globalThis, "Worker");
    }
  });
});
