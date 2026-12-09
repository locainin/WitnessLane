// Configure the browser regression suite
// Set viewport, execution order and time limits
// Point tests at the local workspace fixtures
import { defineConfig } from "@playwright/test";

const liveKvmSpecs = ["**/live-kvm/*.spec.ts"];

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  use: { headless: true, viewport: { width: 1200, height: 800 } },
  projects: [
    { name: "browser", testIgnore: liveKvmSpecs, fullyParallel: true },
    { name: "live-kvm", testMatch: liveKvmSpecs, fullyParallel: false },
  ],
});
