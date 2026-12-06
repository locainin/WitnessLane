// Configure the browser regression suite
// Set viewport, execution order and time limits
// Point tests at the local workspace fixtures
import { defineConfig } from "@playwright/test";

const liveKvmSpecs = [
  "**/capture-workflow.spec.ts",
  "**/corpus-capture.spec.ts",
  "**/real-raw-archive.spec.ts",
  "**/real-retained-check.spec.ts",
  "**/typed-check.spec.ts",
];

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  use: { headless: true, viewport: { width: 1200, height: 800 } },
  projects: [
    { name: "browser", testIgnore: liveKvmSpecs },
    { name: "live-kvm", testMatch: liveKvmSpecs },
  ],
});
