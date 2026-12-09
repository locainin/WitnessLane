// Start the browser test application
// Provide shared helpers for source and capture actions
// Manage the test server for each worker
import { test as base, expect, type Page } from "@playwright/test";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";

let launchUrl = "";

async function serverUrl(server: ChildProcessWithoutNullStreams): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = "";
    const deadline = setTimeout(() => reject(new Error("Server startup timed out")), 10_000);
    const fail = (error: Error): void => { clearTimeout(deadline); reject(error); };
    server.once("error", fail);
    server.once("exit", (code) => fail(new Error(`Server exited during startup: ${code}`)));
    server.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/#token=[^\s]+/);
      if (match) { clearTimeout(deadline); resolve(match[0]); }
    });
  });
}

export const test = base.extend<{}, { appServer: string }>({
  appServer: [async ({}, use) => {
    if (process.env["WITNESS_E2E_SKIP_BUILD"] !== "1") {
      const build = spawnSync("bun", ["run", "build"], { encoding: "utf8" });
      if (build.status !== 0) throw new Error(`Browser build failed: ${build.stderr}`);
    }
    // The server chooses a free port without a listen-and-close race
    const entry = 'import { startServer } from "./src/server/main.ts"; const app = startServer({ port: 0 }); console.log("http://127.0.0.1:" + app.server.port + "/#token=" + app.token); process.on("SIGTERM", () => { void app.server.stop(true).then(() => process.exit(0)); });';
    const server = spawn("bun", ["--eval", entry], { stdio: ["pipe", "pipe", "pipe"] });
    try {
      launchUrl = await serverUrl(server);
      await use(launchUrl);
    } finally {
      if (server.exitCode === null && server.signalCode === null) {
        const stopped = new Promise<void>((resolve) => server.once("exit", () => resolve()));
        server.kill("SIGTERM");
        await stopped;
      }
      launchUrl = "";
    }
  }, { scope: "worker", auto: true }],
});

export { expect };

export async function blockCaptureRequests(page: Page): Promise<void> {
  // Read-only browser suites cannot accidentally launch a native capture
  await page.route("**/api/runs**", (route) => route.fulfill({
    status: 503, json: { error: { code: "TEST_GUARD", message: "Unexpected capture request" } },
  }));
}

export async function delayReview(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const OriginalWorker = window.Worker;
    const workers: { release: boolean; deliver: (() => void) | undefined; fail: () => void }[] = [];
    class DelayedWorker {
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      onmessageerror: ((event: MessageEvent) => void) | null = null;
      private readonly inner: Worker;
      constructor(url: string | URL, options?: WorkerOptions) {
        this.inner = new OriginalWorker(url, options);
        const state = { release: false, deliver: undefined as (() => void) | undefined,
          fail: () => this.onerror?.(new ErrorEvent("error")) };
        workers.push(state);
        // The worker still performs the real review; only its response is held
        this.inner.onmessage = (event) => {
          const deliver = () => this.onmessage?.(event);
          if (state.release) deliver(); else state.deliver = deliver;
        };
        this.inner.onerror = (event) => this.onerror?.(event);
        this.inner.onmessageerror = (event) => this.onmessageerror?.(event);
      }
      postMessage(work: unknown): void { this.inner.postMessage(work); }
      terminate(): void { this.inner.terminate(); }
    }
    Object.defineProperty(window, "Worker", { configurable: true, value: DelayedWorker });
    Reflect.set(window, "reviewGate", {
      received: (index: number) => !!workers[index]?.deliver,
      release: (index: number) => { const worker = workers[index]; if (worker) { worker.release = true; worker.deliver?.(); } },
      fail: (index: number) => workers[index]?.fail(),
    });
  });
}

export async function settleReview(page: Page, action: "release" | "fail", index = 0): Promise<void> {
  await page.evaluate(({ action, index }) => {
    const gate = Reflect.get(window, "reviewGate") as { release: (index: number) => void; fail: (index: number) => void };
    gate[action](index);
  }, { action, index });
}

export async function waitForReviewResult(page: Page, index = 0): Promise<void> {
  await expect.poll(() => page.evaluate((index) => {
    const gate = Reflect.get(window, "reviewGate") as { received: (index: number) => boolean };
    return gate.received(index);
  }, index)).toBe(true);
}

export function startupUrl(): string {
  if (!launchUrl) throw new Error("Browser server is not ready");
  return launchUrl;
}

export async function openApp(page: Page): Promise<void> {
  await page.goto(startupUrl());
  await expect(page.getByRole("heading", { name: "WitnessLane" })).toBeVisible();
}

export async function openAppWithEvents(page: Page): Promise<void> {
  await openApp(page);
  // These tests exercise the event pane with an explicit saved preference
  await page.evaluate(() => localStorage.setItem("witnesslane.workspace.replay-events", JSON.stringify({ size: 21, expanded: 21 })));
}

export async function openInspectorReview(page: Page): Promise<void> {
  await page.getByRole("tablist", { name: "Inspector views" }).getByRole("tab", { name: "Review", exact: true }).click();
}

export async function uploadSource(page: Page, text: string): Promise<void> {
  await page.locator("#file").setInputFiles({ name: "source.c", mimeType: "text/plain", buffer: Buffer.from(text) });
  await expect.poll(() => page.locator("#source").textContent()).toBe(text);
  await expect(page.getByRole("status")).not.toContainText("Opening source file");
}

export async function inspectSource(page: Page, text: string) {
  await uploadSource(page, text);
  await expect(page.getByRole("status")).toContainText(/inspection complete|partial inspection|source language unresolved/i);
  // Resting-layout checks begin after the source is loaded
  if (await page.locator("#source-drawer").evaluate((node: HTMLDetailsElement) => node.open)) await page.locator("#source-drawer > summary").click();
}

export const sourceFixtures = [
  { path: "tests/fixtures/samples/CinRust/lost_update/lost_update.c", entry: "C" },
  { path: "tests/fixtures/samples/RustInC/lost_update/lost_update.rs", entry: "Rust" },
];
