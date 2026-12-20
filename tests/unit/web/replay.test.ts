// What: Tests replay playback, frame seek, inspector, event lanes, and event display (Frame seek, Replay inspector, Replay playback, Event lanes, Event display).
// Why: Protects the src/core/replay/index, src/web/event-display, src/web/replay/events/lanes invariants against regressions.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import type { ReplayThread } from "../../../src/core/replay/index";
import { eventName } from "../../../src/web/event-display";
import { laneThreads } from "../../../src/web/replay/events/lanes";
import { windowJumpTarget } from "../../../src/web/replay/events/window";
import { FrameSeek } from "../../../src/web/replay/frame-seek";
import { PlaybackController, type PlaybackRange } from "../../../src/web/replay/playback";
import { buildStyles } from "../../../tools/build-styles";
import { provenanceRecording } from "../../fixtures/core/heap";
import { emptyNativeFixture } from "../../fixtures/core/native";

describe("Frame seek", () => {
  test("Coalesces, flushes, and cancels frame seeks", () => {
    const origReq = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    let scheduled: FrameRequestCallback | undefined;
    let requests = 0;
    const canceled: number[] = [];
    globalThis.requestAnimationFrame = (cb) => { scheduled = cb; return ++requests; };
    globalThis.cancelAnimationFrame = (id) => { canceled.push(id); };
    try {
      const moved: number[] = [];
      const seek = new FrameSeek((pos) => moved.push(pos));
      seek.schedule(1); seek.schedule(2); seek.schedule(3);
      expect(moved).toEqual([1]);
      scheduled!(0);
      expect(moved).toEqual([1, 3]);
      seek.schedule(7); seek.schedule(9); seek.flush();
      expect(moved).toEqual([1, 3, 7, 9]);
      seek.schedule(4); seek.schedule(10); seek.cancel();
      scheduled!(0);
      expect(moved).toEqual([1, 3, 7, 9, 4]);
      expect(canceled.length).toBeGreaterThanOrEqual(2);
    } finally {
      if (origReq) globalThis.requestAnimationFrame = origReq; else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
      if (origCancel) globalThis.cancelAnimationFrame = origCancel; else Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
    }
  });
});

describe("Replay inspector", () => {
  let browser: Browser;
  let page: Page;
  let harness: string;
  let styles: string;

  beforeAll(async () => {
    const build = await Bun.build({ entrypoints: ["tests/fixtures/web/inspector-harness.ts"], target: "browser", format: "iife" });
    if (!build.success) throw new AggregateError(build.logs, "Could not build inspector test harness");
    harness = await build.outputs[0]!.text();
    styles = (await buildStyles()).toString("utf8");
    browser = await chromium.launch();
  });
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.setContent('<button id="outside">Outside</button><div style="height: 1000px"></div><div id="mount"></div><div style="height: 1400px"></div>');
    await page.addStyleTag({ content: styles + '\nbody { display: block; height: auto; overflow: auto; } #inspector-under-test { width: 300px; height: 220px; }' });
    await page.addScriptTag({ content: harness });
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser?.close(); });

  const inspector = () => page.locator("#inspector-under-test");
  const tab = (name: string) => inspector().getByRole("tab", { name });
  const panel = (name: string) => inspector().getByRole("tabpanel", { name, includeHidden: true });

  test("Links accessible tabs, supports keyboard navigation, and uses unique IDs", async () => {
    expect(await tab("Review").getAttribute("aria-selected")).toBe("true");
    expect(await tab("Selected").getAttribute("aria-controls")).toBe(await panel("Selected").getAttribute("id"));
    await tab("Selected").click();
    expect(await panel("Selected").isVisible()).toBe(true);
    await page.keyboard.press("ArrowRight");
    expect(await tab("Review").getAttribute("aria-selected")).toBe("true");
    await page.keyboard.press("Home");
    expect(await tab("Selected").getAttribute("aria-selected")).toBe("true");

    await page.evaluate(() => window.inspectorHarness.addSecond());
    const ids = await page.locator("#mount [id]").evaluateAll((nodes) => nodes.map((n) => n.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("Preserves, restores, and resets scroll positions including hidden workspaces without scrolling page", async () => {
    await panel("Review").evaluate((n) => { n.scrollTop = 160; });
    await page.evaluate(() => window.inspectorHarness.show("selected"));
    await panel("Selected").evaluate((n) => { n.scrollTop = 85; });
    await page.evaluate(() => window.inspectorHarness.save());
    await panel("Selected").evaluate((n) => { n.scrollTop = 300; });
    await page.evaluate(() => {
      document.querySelector<HTMLElement>("#mount")!.hidden = true;
      window.inspectorHarness.restore();
      document.querySelector<HTMLElement>("#mount")!.hidden = false;
    });
    await page.waitForFunction(() => document.querySelector<HTMLElement>('#inspector-under-test [role=tabpanel]:not([hidden])')?.scrollTop === 85,
      null, { timeout: 1000 });
    await page.evaluate(() => window.inspectorHarness.show("review"));
    expect(await panel("Review").evaluate((n) => n.scrollTop)).toBe(160);

    await page.locator("#outside").focus();
    await page.evaluate(() => { window.scrollTo(0, 0); window.inspectorHarness.show("selected"); });
    expect(await page.locator("#outside").evaluate((n) => n === document.activeElement)).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });
});

describe("Replay playback", () => {
  type Tick = () => void;
  function withClock(check: (clock: { tick(): void; stale(): void; active(): boolean; capture(): Tick | undefined }) => void): void {
    const prevSet = globalThis.setInterval, prevClear = globalThis.clearInterval;
    let current: Tick | undefined, last: Tick | undefined;
    globalThis.setInterval = ((cb: Tick) => { current = cb; last = cb; return 1 as unknown as ReturnType<typeof setInterval>; }) as typeof setInterval;
    globalThis.clearInterval = (() => { current = undefined; }) as typeof clearInterval;
    try { check({ tick: () => current?.(), stale: () => last?.(), active: () => !!current, capture: () => current }); }
    finally { globalThis.setInterval = prevSet; globalThis.clearInterval = prevClear; }
  }

  function harness(length: number, findings: number[] = []) {
    let cursor = 0;
    const moves: { cursor: number; instant: boolean }[] = [];
    const phases: string[] = [];
    const playback = new PlaybackController({
      length: () => length, cursor: () => cursor,
      move: (v, instant) => { cursor = v; moves.push({ cursor, instant }); },
      isFinding: (v) => findings.includes(v), pauseAtFinding: () => true,
      cadence: () => 100, onPhase: (p) => phases.push(p), onChange: () => {},
    });
    return { playback, moves, phases, position: () => cursor };
  }

  test("Handles recording end, range/recording loops, and invalid ranges", () => withClock((clock) => {
    const h = harness(2);
    h.playback.start(); clock.tick(); clock.tick();
    expect([h.position(), h.playback.playing]).toEqual([2, false]);
    expect(h.phases).toEqual(["playing", "ended"]);
    h.playback.reset();
    expect(h.phases).toEqual(["playing", "ended", "paused"]);
    h.playback.setLoop("recording");
    h.playback.start(); clock.tick();
    expect(h.position()).toBe(1);
    h.playback.dispose();

    const r = harness(7);
    expect(r.playback.setLoop("range", { start: 2, end: 4 })).toBe(true);
    r.playback.start(); clock.tick(); clock.tick(); clock.tick();
    expect(r.position()).toBe(2);
    for (const bad of [{ start: 0, end: 0 }, { start: 2, end: 1 }, { start: -1, end: 1 }] as PlaybackRange[]) {
      expect(r.playback.setLoop("range", bad)).toBe(false);
    }
    r.playback.dispose();
  }));

  test("Pauses at findings, advances on resume, pauses on seek, and ignores stale timers", () => withClock((clock) => {
    const h = harness(5, [2]);
    h.playback.start(); clock.tick(); clock.tick();
    expect([h.position(), h.playback.playing]).toEqual([2, false]);
    h.playback.start(); clock.tick();
    expect([h.position(), h.playback.playing]).toEqual([3, true]);
    const old = clock.capture();
    h.playback.seek(0);
    expect(clock.active()).toBe(false);
    h.playback.start();
    old?.();
    expect(h.position()).toBe(0);
    h.playback.changeSpeed(); clock.tick();
    expect(h.position()).toBe(1);
    h.playback.dispose();
  }));
});

describe("Event lanes & display", () => {
  const threads: ReplayThread[] = Array.from({ length: 42 }, (_, i) => ({
    id: `thread-${i + 1}`, context: [], contextUncertain: false, started: true, ended: false,
  }));

  test("Enforces 40-lane limit with selected/window priority and computes window jumps", () => {
    const all = threads.slice(0, 41).map((t) => ({ threadId: t.id }));
    const selected = laneThreads(threads.slice(0, 41), all, "thread-41");
    expect(selected).toHaveLength(40);
    expect(selected.map((t) => t.id)).toContain("thread-41");
    expect(selected.map((t) => t.id)).not.toContain("thread-40");

    const events = ["a", "b", "c", "d"].map((id) => ({ id }));
    const pos = new Map(events.map((item, i) => [item.id, i + 1]));
    expect(windowJumpTarget(events, [events[3]!], pos, { start: 2, end: 4 }, 1)).toEqual({ event: events[3]!, matching: true });
    // A filter with no match in the current window still allows the next recorded event
    expect(windowJumpTarget(events, [events[3]!], pos, { start: 1, end: 3 }, 1)).toEqual({ event: events[1]!, matching: false });
    expect(windowJumpTarget(events, events, pos, { start: 2, end: 4 }, 4)).toBeNull();
  });

  test("Formats indirect calls, diagnostic provenance phases, and free(NULL)", async () => {
    const bundle = await emptyNativeFixture();
    const base = bundle.timeline.events[0]!;
    expect(eventName({ ...base, kind: "callsite", indirectCall: { target: "0" } })).toBe("Indirect call attempt");
    expect(eventName({ ...base, kind: "heapfreeattempt", heap: { allocator: "c-malloc", address: "0", allocationId: null } }))
      .toBe("free(NULL) · no-op");
    expect(eventName({ ...base, kind: "heapfreecomplete", heap: { attemptId: base.id } })).toBe("Deallocation call returned");

    const recording = await provenanceRecording();
    expect(recording.timeline.events.filter((e) => e.kind === "provenance").map(eventName)).toEqual([
      "Storage lifetime begins · diagnostic", "Pointer store attempt · diagnostic", "Pointer effect · diagnostic",
      "Pointer operation returned · diagnostic", "Pointer load attempt · diagnostic", "Pointer operation error · diagnostic",
      "Storage lifetime ends · diagnostic",
    ]);
  });
});
