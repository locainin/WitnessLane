// Dynamically size test worker counts to the current machine's CPUs and free memory
// Discovers test files, packs heavy suites first, and executes Bun test shards concurrently

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism, freemem } from "node:os";
import { join } from "node:path";

export function availableMemoryMiB(): number {
  try {
    const info = readFileSync("/proc/meminfo", "utf8");
    const match = info.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    if (match) return Math.floor(Number(match[1]) / 1024);
  } catch {
    // Non-Linux hosts fall back to os.freemem()
  }
  return Math.floor(freemem() / (1024 * 1024));
}

export interface AdaptiveOptions {
  memoryPerWorkerMiB: number;
  cpuFraction?: number;
  reserveMiB?: number;
  maxWorkers: number;
  envVar?: string;
}

export function adaptiveWorkerCount(options: AdaptiveOptions): number {
  const envName = options.envVar ?? "WITNESS_TEST_WORKERS";
  const raw = process.env[envName]?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  }
  const cpus = Math.max(1, availableParallelism());
  const byCpu = Math.max(1, Math.floor(cpus * (options.cpuFraction ?? 0.5)));
  const reserve = options.reserveMiB ?? 2048;
  const usableMem = Math.max(0, availableMemoryMiB() - reserve);
  const byMem = Math.max(1, Math.floor(usableMem / options.memoryPerWorkerMiB));
  return Math.max(1, Math.min(byCpu, byMem, options.maxWorkers));
}

export function collectTestFiles(roots: readonly string[]): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".test.ts")) found.push(full);
    }
  };
  for (const root of roots) {
    if (existsSync(root)) walk(root);
  }
  return found.sort();
}

export function partitionTestFiles(
  files: readonly string[],
  shardCount: number,
  heavyWeights: Readonly<Record<string, number>> = {},
  defaultWeight = 1,
): string[][] {
  const count = Math.max(1, Math.min(shardCount, files.length));
  const buckets = Array.from({ length: count }, () => ({ files: [] as string[], load: 0 }));
  const ordered = [...files].sort((left, right) => {
    const delta = (heavyWeights[right] ?? defaultWeight) - (heavyWeights[left] ?? defaultWeight);
    return delta !== 0 ? delta : left.localeCompare(right);
  });
  for (const file of ordered) {
    const lightest = buckets.reduce((best, current) => (current.load < best.load ? current : best));
    lightest.files.push(file);
    lightest.load += heavyWeights[file] ?? defaultWeight;
  }
  return buckets.map((bucket) => bucket.files).filter((shard) => shard.length > 0);
}

export interface ShardSpec {
  label: string;
  files: readonly string[];
  env: NodeJS.ProcessEnv;
}

export interface ShardResult {
  label: string;
  exitCode: number;
  elapsedMs: number;
  stdout: string;
  stderr: string;
  files: number;
}

export async function runBunShards(shards: readonly ShardSpec[]): Promise<ShardResult[]> {
  const running = shards.map(async (shard): Promise<ShardResult> => {
    const started = performance.now();
    const child = Bun.spawn(
      [process.execPath, "test", "--path-ignore-patterns", "target/**", ...shard.files],
      { stdout: "pipe", stderr: "pipe", env: shard.env },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const elapsedMs = performance.now() - started;
    const summaryLine =
      `${stderr}\n${stdout}`
        .split("\n")
        .reverse()
        .find((line) => /^\s*Ran \d+ tests across \d+ files\./.test(line))
        ?.trim() ?? `${shard.files.length} files`;
    const status = exitCode === 0 ? "PASS" : `FAIL (exit ${exitCode})`;
    console.log(`[${shard.label}] ${status} in ${(elapsedMs / 1000).toFixed(1)}s — ${summaryLine}`);
    return { label: shard.label, exitCode, elapsedMs, stdout, stderr, files: shard.files.length };
  });
  return Promise.all(running);
}

export function reportShardFailures(results: readonly ShardResult[]): number {
  const failed = results.filter((result) => result.exitCode !== 0);
  for (const result of failed) {
    console.error(`\n=== Failed shard: ${result.label} (exit ${result.exitCode}) ===`);
    if (result.stdout.trim()) console.error(result.stdout.trimEnd());
    if (result.stderr.trim()) console.error(result.stderr.trimEnd());
  }
  return failed.length > 0 ? 1 : 0;
}
