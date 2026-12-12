// Covers source rendering and replay inspector actions with real recordings
// Keeps visual annotations separate from selectable source text

import { readFile } from "node:fs/promises";
import { readFixtureData, readFixtureTrace, recordingJson } from "../../fixtures/core/trace";
import { blockCaptureRequests, expect, inspectSource, openAppWithEvents, sourceFixtures, test } from "../fixtures/app";

test.beforeEach(async ({ page }) => {
  await blockCaptureRequests(page);
  await page.addInitScript(() => {
    const state = { text: "", fail: false };
    Reflect.set(window, "clipboardTest", state);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (value: string) => {
        if (state.fail) throw new Error("Clipboard unavailable");
        state.text = value;
      },
    } });
  });
});

for (const fixture of sourceFixtures) {
  test(`${fixture.entry} excerpt tokens and gutter`, async ({ page }) => {
    const source = await readFile(fixture.path, "utf8");
    await openAppWithEvents(page);
    await inspectSource(page, source);
    const excerpt = page.locator(".source-excerpt:visible");
    const code = excerpt.getByLabel("Selected source excerpt");
    await expect(code.locator(".source-token-keyword").first()).toBeVisible();
    const gutter = excerpt.locator(".source-gutter");
    await expect(gutter.locator("[data-selected]")).toHaveCount(1);
    const line = Number((await excerpt.locator(".source-excerpt-heading").textContent())!.match(/Line (\d+)/)![1]);
    await expect(gutter.locator("[data-selected]")).toHaveText(String(line));
    const displayed = await code.textContent();
    const selection = await code.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selected = window.getSelection()!;
      selected.removeAllRanges(); selected.addRange(range);
      return selected.toString();
    });
    // Browser selections omit the final line break at the end of a pre element
    expect(selection).toBe(displayed!.replace(/\n$/, ""));
    expect(source).toContain(displayed!);
    await excerpt.getByRole("button", { name: "Copy excerpt" }).click();
    await expect(excerpt.getByRole("status")).toHaveText("Excerpt copied");
    expect(await page.evaluate(() => Reflect.get(window, "clipboardTest").text)).toBe(displayed);
    await page.evaluate(() => { Reflect.get(window, "clipboardTest").fail = true; });
    await excerpt.getByRole("button", { name: "Copy excerpt" }).click();
    await expect(excerpt.getByRole("status")).toContainText("selected");
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(displayed!.replace(/\n$/, ""));
  });
}

test("Excerpt selection and source lookup", async ({ page }) => {
  const source = "// 🦆 source\nint first(void) { return 1; }\nint second(void) { return 2; }\nint main(void) {\n" +
    "  const char *message = \"hello\"; // <img src=x onerror=alert(1)>\n  int a = first();\n  return a + second();\n}\n";
  await openAppWithEvents(page);
  await inspectSource(page, source);
  await page.getByRole("option").filter({ hasText: /direct call/i }).filter({ hasText: "first" }).first().click();
  const pre = page.getByLabel("Selected source excerpt");
  const excerpt = page.locator(".source-excerpt:visible");
  await expect(pre.locator(".source-token-string")).toContainText('"hello"');
  await expect(pre.locator(".source-token-comment")).toContainText("<img src=x");
  await expect(page.locator("img[onerror]")).toHaveCount(0);
  await excerpt.getByRole("button", { name: "Copy excerpt" }).click();
  await expect(excerpt.getByRole("status")).toHaveText("Excerpt copied");
  await page.evaluate(() => {
    const state = Reflect.get(window, "clipboardTest");
    navigator.clipboard.writeText = () => new Promise<void>((resolve) => { state.release = resolve; });
  });
  await excerpt.getByRole("button", { name: "Copy excerpt" }).click();
  const points = await pre.evaluate((node) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let current: Node | null;
    while ((current = walker.nextNode())) {
      const start = (current.textContent ?? "").indexOf("second()");
      if (start < 0) continue;
      const point = (offset: number) => {
        const range = document.createRange(); range.setStart(current!, offset); range.setEnd(current!, offset + 1);
        const rect = range.getBoundingClientRect();
        return { x: rect.x + rect.width * .2, y: rect.y + rect.height / 2 };
      };
      return { start: point(start), end: point(start + 6) };
    }
    throw new Error("Second call is not visible");
  });
  await page.mouse.move(points.start.x, points.start.y);
  await page.mouse.down();
  await page.mouse.move(points.end.x, points.end.y, { steps: 5 });
  await page.mouse.up();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("second");
  await expect(page.getByRole("region", { name: "Selected detail" }).getByRole("heading", { name: "first" })).toBeVisible();
  await page.mouse.click(points.start.x + 3, points.start.y);
  await expect(page.getByRole("region", { name: "Selected detail" }).getByRole("heading", { name: "second" })).toBeVisible();
  await expect(pre.locator("mark")).toHaveText("second()");
  await page.evaluate(() => { Reflect.get(window, "clipboardTest").release(); });
  await expect(excerpt.locator(".copy-feedback")).toBeEmpty();
});

test("Clipped keyword scroll anchor", async ({ page }) => {
  const source = `${" ".repeat(1500)}int main(void) { return 0; }\n`;
  await openAppWithEvents(page);
  await inspectSource(page, source);
  await page.getByRole("tab", { name: /functions/i }).click();
  await page.getByRole("option").filter({ hasText: "main" }).first().click();
  const excerpt = page.locator(".source-excerpt:visible");
  await expect(excerpt.locator(".source-excerpt-note")).toContainText(/clipped/i);
  const body = excerpt.locator(".source-excerpt-body");
  await expect.poll(() => body.evaluate((node) => {
    const mark = node.querySelector("mark")!.getBoundingClientRect();
    const bounds = node.getBoundingClientRect();
    return mark.left >= bounds.left && mark.left < bounds.right;
  })).toBe(true);
  await expect(excerpt.locator(".source-gutter [data-selected]")).toHaveText("1");
});

test("Clipped Unicode keyboard location", async ({ page }) => {
  const line = `  /* 🦆 */ ${" ".repeat(1200)}first(); second();`;
  const source = `int first(void) { return 1; }\nint second(void) { return 2; }\nint main(void) {\n${line}\n}\n`;
  await openAppWithEvents(page);
  await inspectSource(page, source);
  await page.getByRole("option").filter({ hasText: /direct call/i }).filter({ hasText: "first" }).first().click();
  const excerpt = page.locator(".source-excerpt:visible");
  await expect(excerpt.locator(".source-excerpt-note")).toContainText(/clipped/i);
  await expect(excerpt.locator(".source-gutter [data-selected]")).toHaveText("4");
  const expand = excerpt.getByRole("button", { name: "Expand source" });
  await expand.click();
  const dialog = page.getByRole("dialog", { name: "Source reader" });
  const full = dialog.locator("pre");
  await expect(full.locator("mark")).toHaveText("first()");
  expect(await full.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await dialog.getByRole("button", { name: "Wrap lines" }).click();
  expect(await full.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await expect(full.locator("mark")).toBeInViewport();
  await dialog.getByRole("button", { name: "Copy source" }).click();
  expect(await page.evaluate(() => Reflect.get(window, "clipboardTest").text)).toBe(source);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(expand).toBeFocused();
  await page.getByText("Find evidence by location", { exact: true }).click();
  const controls = page.getByRole("group", { name: "Find evidence at source location" });
  await controls.getByLabel("Line", { exact: true }).fill("4");
  await controls.getByLabel("Column", { exact: true }).fill(String([...line.slice(0, line.indexOf("second()"))].length + 1));
  await controls.getByRole("button", { name: "Find evidence" }).click();
  await expect(page.getByRole("region", { name: "Selected detail" }).getByRole("heading", { name: "second" })).toBeVisible();
  await expect(page.getByLabel("Selected source excerpt").locator("mark")).toHaveText("second()");
});

test("Replay source first and copy identifiers", async ({ page }) => {
  const path = "tests/fixtures/recordings/follow-c-host.json";
  const trace = await readFixtureTrace(path);
  const event = trace.orderedEvents.find((item) => item.siteId && item.kind === "valueread")!;
  const site = trace.bundle.siteMap.find((item) => item.id === event.siteId)!;
  const snapshot = trace.bundle.sources.find((item) => item.id === site.sourceId)!;
  const recorded = await readFixtureData(path);
  const instance = recorded.resourceInstances.find((item) => item.id === event.resourceInstanceId)!;
  instance.address = "4096";
  await openAppWithEvents(page);
  await page.locator("#recording-file").setInputFiles({ name: "address.json", mimeType: "application/json", buffer: Buffer.from(recordingJson(recorded)) });
  const cursor = page.getByLabel("Replay position");
  await expect(cursor).toBeEnabled();
  await cursor.fill(String(trace.orderedEvents.indexOf(event) + 1));
  const detail = page.getByRole("region", { name: "Recorded event detail" });
  const source = detail.locator(".recorded-source-host");
  await expect(source.locator(".source-excerpt:visible").first()).toBeVisible();
  expect(await detail.evaluate((node) => {
    const source = node.querySelector(".recorded-source-host")!;
    const fields = node.querySelector(".detail-fields")!;
    return !!(source.compareDocumentPosition(fields) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);
  await detail.getByRole("button", { name: "Copy event ID" }).click();
  expect(await page.evaluate(() => Reflect.get(window, "clipboardTest").text)).toBe(event.id);
  await expect(detail.getByRole("status").filter({ hasText: "Event ID copied" })).toBeVisible();
  await expect(detail).toContainText("Retained object claim · unverified");
  await detail.getByRole("button", { name: "Copy retained object address" }).click();
  expect(await page.evaluate(() => Reflect.get(window, "clipboardTest").text)).toBe("0x1000");
  await expect(detail.getByRole("status").filter({ hasText: "Retained object address copied" })).toBeVisible();
  await detail.getByRole("button", { name: /show (?:recorded|instrumented) source/i }).click();
  await expect(page.getByLabel("Recorded source", { exact: true })).toHaveText(snapshot.text);
  await expect(page.getByLabel("Recorded source", { exact: true }).locator("mark"))
    .toHaveText(snapshot.text.slice(site.range.start, site.range.end));
  await source.getByRole("button", { name: "Copy source" }).click();
  expect(await page.evaluate(() => Reflect.get(window, "clipboardTest").text)).toBe(snapshot.text);
  const expand = source.getByRole("button", { name: "Expand full source" });
  await expand.click();
  const reader = page.getByRole("dialog", { name: "Source reader" });
  await expect(reader.locator("mark")).toHaveText(snapshot.text.slice(site.range.start, site.range.end));
  await reader.getByRole("button", { name: "Close" }).click();
  await expect(expand).toBeFocused();
  const close = source.getByRole("button", { name: "Close", exact: true });
  await close.focus();
  await cursor.evaluate((slider: HTMLInputElement) => {
    slider.value = String(Number(slider.value) + 1);
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    slider.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(detail).toContainText(trace.orderedEvents[trace.orderedEvents.indexOf(event) + 1]!.id);
  await expect(page.getByLabel("Recorded source", { exact: true })).toBeVisible();
  await expect(close).toBeFocused();
  const graph = page.getByRole("region", { name: "Relationship map" });
  const resource = trace.bundle.resources.find((item) => item.id === instance.resourceId)!;
  await graph.getByRole("button", { name: `Pin ${resource.name}` }).click();
  const history = page.getByRole("region", { name: "Pinned subject" });
  await expect(history).toContainText(resource.name);
  await history.getByRole("button", { name: "Unpin" }).click();
  await expect(history).toBeHidden();
  expect(await page.evaluate(() => {
    const active = document.activeElement;
    return !!active && active !== document.body && active.getClientRects().length > 0;
  })).toBe(true);
});
