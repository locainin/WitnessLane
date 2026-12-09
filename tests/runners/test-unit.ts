// Runs unit and integration tests across hardware-adaptive parallel Bun shards
// Preserves direct single-command invocation when explicit CLI arguments are given

import { existsSync } from "node:fs";
import {
  adaptiveWorkerCount,
  collectTestFiles,
  partitionTestFiles,
  reportShardFailures,
  runBunShards,
} from "./test-parallel";

const heavyUnitWeights: Record<string, number> = {
  "tests/unit/tools/capture/linker.test.ts": 30,
  "tests/unit/server/worker/generation.test.ts": 10,
};

async function run(): Promise<void> {
  const extraArgs = process.argv.slice(2);
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "true" };
  if (extraArgs.length > 0) {
    const direct = Bun.spawn(
      [process.execPath, "test", "--path-ignore-patterns", "target/**", "tests/unit", "tests/integration", ...extraArgs],
      { stdin: "inherit", stdout: "inherit", stderr: "inherit", env },
    );
    process.exit(await direct.exited);
  }

  const roots = ["tests/unit", "tests/integration"].filter((dir) => existsSync(dir));
  const files = collectTestFiles(roots);
  const workers = adaptiveWorkerCount({
    memoryPerWorkerMiB: 768,
    reserveMiB: 1536,
    cpuFraction: 0.75,
    maxWorkers: 8,
  });
  if (workers <= 1 || files.length <= 4) {
    const direct = Bun.spawn(
      [process.execPath, "test", "--path-ignore-patterns", "target/**", ...roots],
      { stdin: "inherit", stdout: "inherit", stderr: "inherit", env },
    );
    process.exit(await direct.exited);
  }

  const shards = partitionTestFiles(files, workers, heavyUnitWeights);
  console.log(`Running ${files.length} unit/integration test files across ${shards.length} adaptive shards`);
  const results = await runBunShards(
    shards.map((shardFiles, index) => ({
      label: `unit-${index + 1}`,
      files: shardFiles,
      env,
    })),
  );
  process.exit(reportShardFailures(results));
}

if (import.meta.main) await run();
