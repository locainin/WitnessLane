// Check small TypeScript modules directly and replay finite TLA+ states through larger analyzers
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { authority, checkAuthority } from "./core/authority/authority";
import { checkLifetime, lifetime } from "./core/heap/lifetime";
import { barrier, checkBarrier } from "./core/ordering/barrier";
import { checkEvidence, evidence } from "./core/race/evidence";
import { checkSyncHistory, syncHistory } from "./core/race/sync-history";
import { checkDeadlock, deadlock } from "./core/wait/deadlock";
import { captureOutcome, checkCaptureOutcome } from "./server/capture-outcome";
import { checkPlayback, playback } from "./web/playback";

function run(...args: string[]) {
  const result = spawnSync("npx", ["--yes", "--ignore-scripts", "tla@0.0.22", "-workers", "1", "-noTE", ...args],
    { cwd: import.meta.dir, encoding: "utf8" });
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(`TLA-ts failed with ${result.signal ?? result.status}`);
  if (/tla-ts calls no /i.test(result.stdout + result.stderr)) throw new Error("TLA-ts skipped a model function");
  return result.stdout;
}

// Accept only the scalar format emitted by these specs and reject missing or duplicate states
function replay<T>(model: string, expected: number, schema: z.ZodType<T>, check: (state: T) => boolean) {
  const directory = mkdtempSync(join(tmpdir(), "wl-model-"));
  try {
    const output = join(directory, "states");
    run("-dump", output, model);
    const states = new Set<string>();
    for (const block of readFileSync(output + ".dump", "utf8").trim().split(/\r?\n\r?\n/)) {
      const [header, ...lines] = block.split(/\r?\n/);
      if (header !== `State ${states.size + 1}:`) throw new Error(`Unexpected state header: ${header}`);
      const fields: Record<string, unknown> = {};
      for (const line of lines) {
        const match = /^\/\\ (\w+) = (TRUE|FALSE|"\w+")$/.exec(line);
        if (!match || Object.hasOwn(fields, match[1]!)) throw new Error(`Unexpected state field: ${line}`);
        const value = match[2]!;
        fields[match[1]!] = value.startsWith('"') ? JSON.parse(value) : value === "TRUE";
      }
      const state = schema.parse(fields);
      const key = JSON.stringify(state);
      if (states.has(key)) throw new Error(`Duplicate state in ${model}: ${key}`);
      if (!check(state)) throw new Error(`${model} disagrees with WitnessLane for ${key}`);
      states.add(key);
    }
    if (states.size !== expected) throw new Error(`${model} expected ${expected} states, got ${states.size}`);
    console.log(`${model} replayed ${states.size} distinct states through WitnessLane`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

replay("core/authority/Authority.tla", 111, authority, checkAuthority);
replay("core/heap/Lifetime.tla", 56, lifetime, checkLifetime);
replay("core/ordering/Barrier.tla", 56, barrier, checkBarrier);
replay("core/wait/Deadlock.tla", 128, deadlock, checkDeadlock);
replay("core/race/Evidence.tla", 256, evidence, checkEvidence);
replay("core/race/SyncHistory.tla", 65, syncHistory, checkSyncHistory);
replay("server/CaptureOutcome.tla", 248, captureOutcome, checkCaptureOutcome);
replay("web/Playback.tla", 799, playback, checkPlayback);

// A missing action can shrink a passing model without triggering an invariant violation
for (const [model, count] of Object.entries({
  "core/journal/ownership.tla.ts": 682,
  "core/journal/handoff.tla.ts": 84,
  "core/race/clocks.tla.ts": 256,
  "core/race/pairs.tla.ts": 240,
  "core/race/atomic-fence.tla.ts": 160,
  "core/review/check-outcome.tla.ts": 12,
  "web/workspace-state.tla.ts": 873,
})) {
  const output = run(model);
  if (!output.includes(`, ${count} distinct states found, 0 states left on queue.`)) {
    throw new Error(`${model} expected a complete search of ${count} states`);
  }
}
