// What: End-to-end qualification regression suite covering all 50 curated programs in examples/.
// Why: Guards against regressions across all six checks (data race, mutex deadlock, mutex misuse,
//      use-after-free, double-free, invalid-free) and verifies 0% false positives on all 10 controls.
// Expected: Every defect case reports only its exact expected check; every false-positive control reports zero findings.

import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewRecording } from "../../../src/core/review/recording";
import { captureQualification } from "../../fixtures/tools/qualification/capture";

type ExpectedCheck =
  | null
  | "heap-use-after-free"
  | "double-free"
  | "invalid-free"
  | "data-race"
  | "invalid-mutex-operation"
  | "mutex-deadlock";

const categories: readonly { readonly dir: string; readonly expected: ExpectedCheck; readonly deadline?: number }[] = [
  { dir: "data-race", expected: "data-race" },
  { dir: "deadlock", expected: "mutex-deadlock", deadline: 2 },
  { dir: "mutex-misuse", expected: "invalid-mutex-operation" },
  { dir: "use-after-free", expected: "heap-use-after-free" },
  { dir: "double-free", expected: "double-free" },
  { dir: "invalid-free", expected: "invalid-free" },
  { dir: "false-positives", expected: null },
];

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("Curated examples qualification", () => {
  for (const { dir, expected, deadline } of categories) {
    const files = readdirSync(join(repoRoot, "examples", dir))
      .filter((name) => name.endsWith(".c") || name.endsWith(".rs"))
      .sort();
    for (const file of files) {
      const relativePath = join("examples", dir, file);
      test(`${relativePath} -> ${expected ?? "zero findings"}`, async () => {
        const { recording } = await captureQualification(relativePath, { deadline: deadline ?? 3 });
        const review = reviewRecording(recording);
        const found = review.checks.filter((check) => check.findings.length > 0).map((check) => check.id);
        expect(found).toEqual(expected === null ? [] : [expected]);
      }, 120_000);
    }
  }
});
