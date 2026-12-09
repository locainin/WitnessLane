// Run the release CLI and active worker gates together
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCaptureWorker } from "../../src/server/worker/capture/run";
import { verifyWorkerCandidate } from "../../src/server/worker/generation/verify-candidate";
import { createWorkerGenerationStore } from "../../src/server/worker/generation/store";
import { workerPaths } from "../../src/server/worker/paths";
import {
  adaptiveWorkerCount,
  collectTestFiles,
  partitionTestFiles,
  reportShardFailures,
  runBunShards,
  type ShardSpec,
} from "./test-parallel";

const kvmMarkerPattern =
  /\b(?:captureThroughApi|runGuestProbe|createCaptureWorker|runKvm|prepareWorkerImage|WITNESS_TEST_GUEST|WITNESS_KVM_ARCHIVE|WITNESS_CHECKPOINT_GUEST_CACHE)\b/;

const heavyNativeWeights: Record<string, number> = {
  "tests/native/threads/direct-pthread.test.ts": 165,
  "tests/native/qualification/waits-matrix.test.ts": 160,
  "tests/native/qualification/mutex-matrix.test.ts": 80,
  "tests/native/runtime/process-boundary.test.ts": 40,
  "tests/native/heap/ffi-boundary.test.ts": 35,
  "tests/native/qualification/heap-matrix.test.ts": 35,
};

export function buildQualificationCli(cwd = process.cwd(), env = process.env): string {
  // Cargo knows the output location even when a target directory or triple is configured
  const build = Bun.spawnSync(["cargo", "build", "--locked", "--release", "--bin", "wl", "--message-format=json-render-diagnostics"], {
    cwd, env, stdin: "inherit", stdout: "pipe", stderr: "inherit",
  });
  if (build.exitCode !== 0) throw new Error("Could not build the qualification CLI");
  for (const line of build.stdout.toString().trimEnd().split("\n")) {
    const message = JSON.parse(line);
    if (message.reason === "compiler-artifact" && message.target?.name === "wl" &&
        message.target.kind.includes("bin") && typeof message.executable === "string") return message.executable;
  }
  throw new Error("Cargo did not report a qualification CLI");
}

function usesKvmWorker(file: string): boolean {
  if (file.startsWith("tests/native/kvm/")) return true;
  return kvmMarkerPattern.test(readFileSync(file, "utf8"));
}

async function qualify(): Promise<void> {
  const cli = process.env["WITNESS_TEST_CLI"] ? resolve(process.env["WITNESS_TEST_CLI"]) : buildQualificationCli();
  try {
    accessSync(cli, constants.X_OK);
    if (!statSync(cli).isFile()) throw new Error("Expected an executable file");
  } catch {
    console.error(`Qualification CLI is unavailable at ${cli}`);
    process.exit(1);
  }

  const worker = createCaptureWorker();
  if (!worker.available) {
    console.error("Native qualification requires an active KVM worker. Open Worker status in WitnessLane to inspect or repair it.");
    process.exit(1);
  }
  // A stale image can still boot and return evidence from yesterday's observer
  const generation = createWorkerGenerationStore(workerPaths.cache).activeGeneration();
  await verifyWorkerCandidate(workerPaths.root, generation, AbortSignal.timeout(90_000));
  console.log(`Native qualification uses ${cli} and worker ${generation.id}`);

  let ownedCache: string | null = null;
  const configuredCache = process.env["WITNESS_TEST_CACHE"]?.trim();
  const sharedCache = configuredCache
    ? configuredCache
    : (ownedCache = mkdtempSync(join(tmpdir(), "wl-native-test-cache-")));
  const cleanup = (): void => {
    if (ownedCache) rmSync(ownedCache, { recursive: true, force: true });
  };
  process.once("exit", cleanup);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WITNESS_TEST_CLI: cli,
    WITNESS_TEST_GUEST: "1",
    WITNESS_KVM_ARCHIVE: "1",
    WITNESS_CHECKPOINT_GUEST_CACHE: workerPaths.cache,
    WITNESS_TEST_CACHE: sharedCache,
  };

  const extraArgs = process.argv.slice(2);
  if (extraArgs.length > 0) {
    const tests = Bun.spawn([process.execPath, "test", "--path-ignore-patterns", "target/**", "tests/native", ...extraArgs], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit", env,
    });
    const code = await tests.exited;
    cleanup();
    process.exit(code);
  }

  const files = collectTestFiles(["tests/native"]);
  if (files.length <= 4) {
    const tests = Bun.spawn([process.execPath, "test", "--path-ignore-patterns", "target/**", "tests/native"], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit", env,
    });
    const code = await tests.exited;
    cleanup();
    process.exit(code);
  }
  const kvmFiles: string[] = [];
  const cpuFiles: string[] = [];
  for (const file of files) {
    if (usesKvmWorker(file)) kvmFiles.push(file);
    else cpuFiles.push(file);
  }

  // Keep KVM serialized on 1 lane and reserve headroom for the active VM on low-RAM hosts
  const cpuWorkers = adaptiveWorkerCount({
    memoryPerWorkerMiB: 1536,
    reserveMiB: 2560,
    cpuFraction: 0.5,
    maxWorkers: 8,
  });

  const shards: ShardSpec[] = [];
  if (kvmFiles.length > 0) {
    shards.push({ label: "native-kvm", files: kvmFiles, env });
  }
  if (cpuFiles.length > 0) {
    const cpuBuckets = partitionTestFiles(cpuFiles, cpuWorkers, heavyNativeWeights, 12);
    for (const [index, bucket] of cpuBuckets.entries()) {
      shards.push({ label: `native-cpu-${index + 1}`, files: bucket, env });
    }
  }

  console.log(
    `Running ${files.length} native test files (${kvmFiles.length} KVM serial + ${cpuFiles.length} CPU across ${Math.max(0, shards.length - (kvmFiles.length > 0 ? 1 : 0))} adaptive shards)`,
  );
  const results = await runBunShards(shards);
  const exitCode = reportShardFailures(results);
  cleanup();
  process.exit(exitCode);
}

if (import.meta.main) await qualify();
