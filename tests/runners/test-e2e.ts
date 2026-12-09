// Runs Playwright browser specs in parallel while serializing live-KVM specs on one worker
// Builds the web bundle once upfront so parallel workers never race on dist/

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { adaptiveWorkerCount } from "./test-parallel";

function playwrightBin(): string {
  const local = resolve("node_modules/.bin/playwright");
  return existsSync(local) ? local : "playwright";
}

async function run(): Promise<void> {
  const playwright = playwrightBin();
  const extraArgs = process.argv.slice(2);
  if (extraArgs.length > 0) {
    const direct = Bun.spawn([playwright, "test", ...extraArgs], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env: process.env,
    });
    process.exit(await direct.exited);
  }

  const build = Bun.spawnSync(["bun", "run", "build"], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  });
  if (build.exitCode !== 0) process.exit(build.exitCode);

  const browserWorkers = adaptiveWorkerCount({
    memoryPerWorkerMiB: 768,
    reserveMiB: 2560,
    cpuFraction: 0.5,
    maxWorkers: 6,
    envVar: "WITNESS_E2E_WORKERS",
  });
  const env: NodeJS.ProcessEnv = { ...process.env, WITNESS_E2E_SKIP_BUILD: "1" };

  console.log(`Running E2E suite (browser: ${browserWorkers} adaptive workers, live-kvm: 1 serial worker)`);
  const lanes = [
    {
      label: "e2e-browser",
      args: [playwright, "test", "--project=browser", `--workers=${browserWorkers}`, "--output=test-results/browser"],
    },
    {
      label: "e2e-kvm",
      args: [playwright, "test", "--project=live-kvm", "--workers=1", "--output=test-results/live-kvm"],
    },
  ] as const;

  const results = await Promise.all(
    lanes.map(async (lane) => {
      const started = performance.now();
      const child = Bun.spawn([...lane.args], { stdout: "pipe", stderr: "pipe", env });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const elapsed = ((performance.now() - started) / 1000).toFixed(1);
      const summary =
        `${stdout}\n${stderr}`
          .split("\n")
          .reverse()
          .find((line) => /\d+\s+passed/.test(line))
          ?.trim() ?? "";
      console.log(`[${lane.label}] ${exitCode === 0 ? "PASS" : `FAIL (exit ${exitCode})`} in ${elapsed}s${summary ? ` — ${summary}` : ""}`);
      return { ...lane, exitCode, stdout, stderr };
    }),
  );

  let failed = false;
  for (const result of results) {
    if (result.exitCode !== 0) {
      failed = true;
      console.error(`\n=== Failed lane: ${result.label} (exit ${result.exitCode}) ===`);
      if (result.stdout.trim()) console.error(result.stdout.trimEnd());
      if (result.stderr.trim()) console.error(result.stderr.trimEnd());
    }
  }
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await run();
