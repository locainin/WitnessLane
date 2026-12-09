// What: Tests source inspection, auth/session handling, desktop/mobile layout, and source evidence input.
// Why: Verifies C/Rust source inspection, error handling, XSS safety, Unicode offsets, and location lookup end to end.
// Expected: Valid sources inspect cleanly and map to exact excerpts; invalid inputs report errors without corrupting state.

import { readFile } from "node:fs/promises";
import { blockCaptureRequests, expect, inspectSource as inspect, openApp, openAppWithEvents as open, sourceFixtures as fixtures, startupUrl, test, uploadSource } from "../fixtures/app";

test.describe("Source inspection", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  for (const fixture of fixtures) {
    test(`Source inspection ${fixture.entry}`, async ({ page }) => {
      const source = await readFile(fixture.path, "utf8");
      let requestBody: unknown;
      await page.route("**/api/inspect", async (route) => {
        requestBody = route.request().postDataJSON();
        await route.continue();
      });
      await open(page);
      await inspect(page, source);
      expect(requestBody).toEqual({ text: source });
      await expect(page.getByLabel("Detection summary")).toContainText(new RegExp(`${fixture.entry} entry point`));
      await expect(page.getByLabel("Detection summary")).toContainText("Source");
      await expect(page.getByRole("region", { name: "Selected detail" })).toContainText("mx_lost_increment");
      await expect(page.getByRole("region", { name: "Selected detail" })).toContainText(fixture.entry === "C" ? "C → Rust" : "Rust → C");
      await expect(page.getByRole("region", { name: "Relationship map" }).locator("[aria-pressed=true]").first()).toBeAttached();
      await expect(page.getByRole("option").filter({ hasText: "mx_lost_increment" }).first()).toBeVisible();
      await expect(page.getByLabel("Original source")).toHaveText(source.replaceAll("\r\n", "\n"));
    });
  }

  test("Renamed source context", async ({ page }) => {
    const source = (await readFile(fixtures[0]!.path, "utf8"))
      .replaceAll("mx_", "renamed_")
      .replace("/* RUST", "/*")
      .replace("END RUST */", "*/");
    await open(page);
    await inspect(page, source);
    await page.getByRole("tab", { name: /functions/i }).click();
    await page.getByRole("option").filter({ hasText: "renamed_lost_increment" }).last().click();
    const detail = page.getByRole("region", { name: "Selected detail" });
    await expect(detail).toContainText(/candidate/i);
    await expect(detail).toContainText(/comment/i);
    await expect(detail).toContainText(/not active source|build.*unconfirmed/i);
    await expect(page.getByLabel("Selected source excerpt").locator("mark")).toContainText("renamed_lost_increment");
  });

  test("Source detection summaries", async ({ page }) => {
    await open(page);
    for (const [source, summary] of [
      ["", /language unresolved.*entry point unresolved/i],
      ["int main(void) { return 0; }", /C.*C entry point/i],
      ["fn main() {}", /Rust.*Rust entry point/i],
      ["void work(void) {}", /C.*no entry point/i],
      ["```c\nint main(void) { return 0; }\n```\n```rust\nfn main() {}\n```", /ambiguous entry point/i],
    ] as const) {
      if (!source) {
        await expect(page.getByRole("status")).toContainText(/open a source file/i);
        await expect(page.getByLabel("Detection summary")).toContainText(/awaiting inspection/i);
        continue;
      }
      await inspect(page, source);
      await expect(page.getByLabel("Detection summary")).toContainText(summary);
    }
  });

  test("Partial inspection context", async ({ page }) => {
    await open(page);
    await inspect(page, "/* 😀 */\nint main(void) { return 0; }\n/*\nfn broken( {\n*/\n");
    await expect(page.getByRole("status")).toContainText(/partial inspection/i);
    await expect(page.getByText(/syntax|incomplete/i).first()).toBeVisible();
    await page.getByRole("tab", { name: /functions/i }).click();
    await expect(page.getByRole("option").filter({ hasText: "main" }).first()).toBeVisible();
  });

  test("Session source replacement", async ({ page }) => {
    const authorizations: string[] = [];
    const urls: string[] = [];
    await page.route("**/api/**", async (route) => {
      urls.push(route.request().url());
      authorizations.push((await route.request().allHeaders())["authorization"] ?? "");
      await route.continue();
    });
    await openApp(page);
    await expect(page).toHaveURL(/\/$/);
    await inspect(page, "int main(void) { return 0; }");

    let release!: () => void;
    let arrived!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { arrived = resolve; });
    await page.route("**/api/inspect", async (route) => {
      arrived();
      await blocked;
      await route.fallback();
    });
    try {
      await uploadSource(page, "int changed(void) { return 1; }");
      await ready;
      await expect(page.getByLabel("Original source")).toHaveCount(0);
      await expect(page.getByRole("status")).toContainText(/queued|inspecting/i);
    } finally { release(); }
    await expect(page.getByLabel("Original source")).toHaveText("int changed(void) { return 1; }");
    expect(urls.every((url) => !url.includes("token"))).toBe(true);
    expect(authorizations.length).toBeGreaterThan(0);
    expect(authorizations.every((value) => value === `Bearer ${new URL(startupUrl()).hash.slice(7)}`)).toBe(true);
    expect(await page.evaluate(() => [Object.keys(localStorage), Object.keys(sessionStorage)])).toEqual([[], []]);
    await page.reload();
    await expect(page.getByRole("status")).toContainText(/open the startup URL again/i);
    await expect(page.getByRole("button", { name: "Analyze & Record", exact: true })).toBeDisabled();
  });

  test("Input error messages and inert content", async ({ page }) => {
    await page.route("**/api/inspect", (route) => route.fulfill({ status: 413, body: "" }));
    await open(page);
    await uploadSource(page, "int main(void) {} ");
    await expect(page.getByRole("status")).toContainText(/too large/i);
    await page.locator("#file").setInputFiles({ name: "large.c", mimeType: "text/plain", buffer: Buffer.alloc(65_537, 120) });
    await expect(page.getByRole("status")).toContainText(/64 KiB/i);
    await page.locator("#file").setInputFiles({ name: "invalid.c", mimeType: "text/plain", buffer: Buffer.from([0xc3, 0x28]) });
    await expect(page.getByRole("status")).toContainText(/valid UTF-8/i);
    await expect(page.locator("#source")).toHaveText("int main(void) {} ");

    await page.unroute("**/api/inspect");
    const hostile = `// <img src=x onerror="window.injected=true"><svg onload="window.injected=true"></svg></textarea><script>window.injected=true</script>\nint main(void) { return 0; }`;
    await inspect(page, hostile);
    await expect(page.getByLabel("Original source")).toContainText("<svg onload=");
    expect(await page.evaluate(() => (window as Window & { injected?: boolean }).injected)).toBeUndefined();
    await expect(page.locator("img, foreignObject, svg[onload]")).toHaveCount(0);
  });

  test("Unicode source locations", async ({ page }) => {
    const source = `\uFEFF// café 🦆\r\n${(await readFile(fixtures[0]!.path, "utf8")).replaceAll("\n", "\r\n")}`;
    let submitted = "";
    await page.route("**/api/inspect", async (route) => {
      submitted = (route.request().postDataJSON() as { text: string }).text;
      await route.continue();
    });
    await open(page);
    await page.locator("#file").setInputFiles({ name: "source.c", mimeType: "text/plain", buffer: Buffer.from(source, "utf8") });
    await expect(page.getByRole("status")).toContainText(/inspection complete|partial inspection/i);
    expect(submitted).toBe(source);
    await expect(page.getByLabel("Original source")).toHaveText(source.replaceAll("\r\n", "\n"));
    await page.getByRole("tab", { name: /functions/i }).click();
    await page.getByRole("option").filter({ hasText: "mx_lost_increment" }).first().click();
    await expect(page.getByLabel("Selected source excerpt").locator("mark"))
      .toHaveText("extern void mx_lost_increment(uint32_t (*read)(void), void (*write)(uint32_t));");
  });
});

test.describe("Source layout", () => {
  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Desktop panes and source resize", async ({ page }) => {
    const viewport = { width: 1366, height: 768 };
    await page.setViewportSize(viewport);
    await open(page);
    await inspect(page, await readFile(fixtures[0]!.path, "utf8"));
    const graph = page.getByRole("region", { name: "Relationship map" });
    const list = page.getByRole("listbox", { name: "Connections" });
    for (const panel of [graph, list]) {
      const box = await panel.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 1);
      expect(box!.height).toBeGreaterThan(100);
    }
    await expect(page.getByLabel("Original source")).toBeHidden();
    await page.getByRole("region", { name: "Selected detail" }).getByRole("button", { name: /show/i }).first().click();
    await expect(page.getByLabel("Original source")).toBeVisible();
    const sourcePane = page.locator(".source-content");
    expect(await sourcePane.evaluate((node) => getComputedStyle(node).resize)).toBe("vertical");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(viewport.height + 1);
  });

  test("Mobile page fits", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await open(page);
    await inspect(page, await readFile(fixtures[0]!.path, "utf8"));
    expect((await page.locator(".graph-viewport").boundingBox())!.height).toBeGreaterThan(150);
    const options = page.getByRole("listbox", { name: "Connections" }).getByRole("option");
    await expect(options.first()).toBeVisible();
    await options.last().click();
    await expect(page.getByRole("region", { name: "Selected detail" })).toBeVisible();
    await page.getByRole("region", { name: "Selected detail" }).getByRole("button", { name: /show/i }).first().click();
    await expect(page.getByLabel("Original source").locator("mark")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });
});

test.describe("Source evidence input", () => {
  const source = "// 🦆 source\nint first(void) { return 1; }\nint second(void) { return 2; }\nint main(void) {\n  int a = first();\n  return a + second();\n}\n";

  test.beforeEach(async ({ page }) => { await blockCaptureRequests(page); });

  test("Copy selected source excerpt and click selects evidence", async ({ page }) => {
    await open(page);
    await inspect(page, source);
    await page.getByRole("option").filter({ hasText: /direct call/i }).filter({ hasText: "first" }).first().click();
    const pre = page.getByLabel("Selected source excerpt");
    await pre.scrollIntoViewIfNeeded();
    const points = await pre.evaluate((node) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let current: Node | null;
      while ((current = walker.nextNode())) {
        const text = current.textContent ?? "";
        const start = text.indexOf("second()");
        if (start < 0) continue;
        const point = (offset: number) => {
          const range = document.createRange();
          range.setStart(current!, offset);
          range.setEnd(current!, offset + 1);
          const rect = range.getBoundingClientRect();
          return { x: rect.x + rect.width * .2, y: rect.y + rect.height / 2 };
        };
        return { start: point(start), end: point(start + 6) };
      }
      throw new Error("Second call is not visible in the source");
    });
    await page.mouse.move(points.start.x, points.start.y);
    await page.mouse.down();
    await page.mouse.move(points.end.x, points.end.y, { steps: 5 });
    await page.mouse.up();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("second");
    await expect(page.getByRole("region", { name: "Selected detail" }).getByRole("heading", { name: "first" })).toBeVisible();
    await page.mouse.click(points.start.x + 3, points.start.y);
    await expect(page.getByRole("region", { name: "Selected detail" }).getByRole("heading", { name: "second" })).toBeVisible();
  });

  test("Keyboard source location", async ({ page }) => {
    const keyboardSource = source.replace("return a + second()", "return a + /* 🦆 */ second()");
    await open(page);
    await inspect(page, keyboardSource);
    await page.getByRole("option").filter({ hasText: /direct call/i }).filter({ hasText: "first" }).first().click();
    await page.getByText("Find evidence by location", { exact: true }).focus();
    await page.keyboard.press("Enter");
    const controls = page.getByRole("group", { name: "Find evidence at source location" });
    await controls.getByLabel("Line", { exact: true }).fill("6");
    const line = keyboardSource.split("\n")[5]!;
    await controls.getByLabel("Column", { exact: true }).fill(String([...line.slice(0, line.indexOf("second()"))].length + 1));
    await controls.getByRole("button", { name: "Find evidence" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("region", { name: "Selected detail" }).getByRole("heading", { name: "second" })).toBeVisible();
    await expect(page.getByLabel("Selected source excerpt").locator("mark")).toHaveText("second()");

    await controls.getByLabel("Column", { exact: true }).fill("999");
    await controls.getByRole("button", { name: "Find evidence" }).click();
    await expect(controls.getByRole("status")).toContainText(/existing line and column/i);
    await expect(page.getByRole("region", { name: "Selected detail" }).getByRole("heading", { name: "second" })).toBeVisible();
  });
});
