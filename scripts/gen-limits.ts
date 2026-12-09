// Generates and verifies src/core/limits.ts from limits.json (single source of truth)

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const manifestPath = resolve(repoRoot, "limits.json");
const tsOutPath = resolve(repoRoot, "src/core/limits.ts");

interface LimitsManifest {
  hb: {
    maxThreads: number;
    maxEdges: number;
    bfsBudget: number;
    maxAtomicEdges: number;
    maxAtomicChecks: number;
    atomicFixpointRounds: number;
  };
  heap: {
    maxEdges: number;
    maxVectorClockChains: number;
  };
  misuse: {
    maxBfsVisits: number;
  };
  observer: {
    memrangeMaxBytes: number;
    quarantineMaxEvictions: number;
    liveAllocCapacity: number;
  };
  recording: {
    maxRecordingBytes: number;
    maxTraceEvents: number;
    maxFailedChecks: number;
    failedCheckLineBytes: number;
    maxEffectsBytes: number;
  };
}

export function renderCoreLimitsTs(manifest: LimitsManifest): string {
  return [
    "// Generated from limits.json by scripts/gen-limits.ts — do not edit by hand",
    "",
    `export const HB_MAX_THREADS = ${manifest.hb.maxThreads};`,
    `export const HB_MAX_EDGES = ${manifest.hb.maxEdges};`,
    `export const HB_BFS_BUDGET = ${manifest.hb.bfsBudget};`,
    `export const HB_MAX_ATOMIC_EDGES = ${manifest.hb.maxAtomicEdges};`,
    `export const HB_MAX_ATOMIC_CHECKS = ${manifest.hb.maxAtomicChecks};`,
    `export const HB_ATOMIC_FIXPOINT_ROUNDS = ${manifest.hb.atomicFixpointRounds};`,
    "",
    `export const HEAP_MAX_EDGES = ${manifest.heap.maxEdges};`,
    `export const HEAP_MAX_VECTOR_CLOCK_CHAINS = ${manifest.heap.maxVectorClockChains};`,
    "",
    `export const MISUSE_MAX_BFS_VISITS = ${manifest.misuse.maxBfsVisits};`,
    "",
  ].join("\n");
}

if (import.meta.main) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as LimitsManifest;
  const expected = renderCoreLimitsTs(manifest);
  if (process.argv.includes("--check")) {
    const actual = readFileSync(tsOutPath, "utf8");
    if (actual !== expected) {
      console.error("src/core/limits.ts is out of sync with limits.json; run: bun scripts/gen-limits.ts");
      process.exit(1);
    }
    console.log("limits.json -> src/core/limits.ts is in sync.");
  } else {
    writeFileSync(tsOutPath, expected, "utf8");
    console.log("Generated src/core/limits.ts from limits.json.");
  }
}
