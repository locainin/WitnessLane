// What: Enforces test-suite hygiene invariants across tests/ (no stray artifacts, no focused/skipped tests, no >800-line test monoliths).
// Why: Prevents bytecode caches, stray .only()/.skip() directives, and overgrown test files from creeping back into the suite.
// Expected: Every test file under tests/ adheres to the repository layout and size conventions.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const testsRoot = join(import.meta.dir, "../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(`${full}/`);
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

describe("Test suite hygiene", () => {
  const entries = walk(testsRoot);

  test("No stray cache or temp artifacts under tests/", () => {
    const forbidden = entries
      .map((path) => relative(testsRoot, path))
      .filter((rel) =>
        /(^|\/)(__pycache__\/?|\.pytest_cache\/?|\.DS_Store)$/.test(rel) ||
        /\.(pyc|pyo|tmp|swp)$/.test(rel),
      );
    expect(forbidden).toEqual([]);
  });

  test("No focused or unconditionally skipped tests and no >800-line TS test files", () => {
    const testFiles = entries.filter((path) => /\.(test|spec)\.ts$/.test(path) && !path.endsWith("suite-hygiene.test.ts"));
    const focused: string[] = [];
    const oversized: string[] = [];

    for (const file of testFiles) {
      const content = readFileSync(file, "utf8");
      const rel = relative(testsRoot, file);
      if (/^\s*(?:test|describe|it)\.(?:only|skip)\s*\(/m.test(content)) focused.push(rel);
      const lines = content.split("\n").length;
      if (lines > 800) oversized.push(`${rel} (${lines} lines)`);
    }

    expect(focused).toEqual([]);
    expect(oversized).toEqual([]);
  });
});
