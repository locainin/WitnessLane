import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { compilerTools } from "./cache";
import assert from "node:assert/strict";
import { compilerSkippedSiteId } from "../../../../src/core/capture/compiler-inventory";
import type { ValidatedNativeTrace } from "../../../../src/core/recording/native";

// Compiles the shared harness for compiler-only heap proof tests


export function command(program: string, args: string[]): string {
  const result = spawnSync(program, args, { encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) throw new Error(`${program}: ${result.stderr}`);
  return result.stdout;
}

export function replaceOnce(text: string, pattern: string | RegExp, replacement: string): string {
  const changed = text.replace(pattern, replacement);
  if (changed === text) throw new Error("Expected compiler IR pattern");
  return changed;
}

export function compileHarness(work: string): string {
  const tools = compilerTools();
  const flags = command(tools.llvmConfig, ["--cxxflags", "--ldflags", "--libs", "core", "irreader", "passes"])
    .trim().split(/\s+/);
  const harness = join(work, "proof");
  command(tools.cxx, [resolve("tests/fixtures/native/heap/proof.cpp"), "-o", harness, ...flags]);
  return harness;
}

// Check the C-host lock-order specimen when its Rust callback is unresolved
// Preserve the observed C wait without inventing a complete mixed cycle


export function assertUnqualifiedCallbackCycle(trace: ValidatedNativeTrace, outcome: string | undefined): void {
  assert.ok(outcome === "deadline" || outcome === "signaled", `Unexpected outcome: ${outcome}`);
  assert.ok(trace.bundle.supervisor.termination === "timeout" || trace.bundle.supervisor.termination === "signaled");
  assert.equal(trace.bundle.supervisor.completeness, "incomplete");
  assert.deepEqual(trace.reports, []);
  assert.match(trace.output.stderr, /C main holds C lock; Rust worker holds Rust lock/);

  // The callback blocks qualification for both Rust lock calls
  const skipped = trace.envelope.compilerInventory?.skipped ?? [];
  const original = trace.bundle.sources.find((source) => source.id === "original")?.text;
  assert.ok(original);
  for (const [operation, reason, expression, count] of [
    ["rust-indirect-call", "unknown-call-target", "take_c();", 1],
  ] as const) {
    const matched = skipped.flatMap((site, index) => site.language === "rust" && site.operation === operation && site.reason === reason
      ? [compilerSkippedSiteId(site, index)] : []);
    assert.equal(matched.length, count);
    for (const id of matched) {
      const mapping = trace.bundle.siteMap.find((site) => site.id === id)?.original;
      assert.equal(mapping?.sourceId, "original");
      assert.ok(original.split("\n")[mapping.range.startLine - 1]?.includes(expression));
    }
  }

  // The C lock still has an observed owner and a different waiting thread
  const native = trace.envelope.rawChannels?.native;
  assert.ok(native);
  assert.equal(native.truncated, false);
  const rows = native.text.trim().split("\n").map((line) => JSON.parse(line) as { kind: string; tid: string; lockId?: string });
  const owner = rows.find((row) => row.kind === "lock-acquired" && row.lockId);
  assert.ok(owner?.lockId);
  assert.ok(rows.some((row) => row.kind === "lock-request" && row.lockId === owner.lockId && row.tid !== owner.tid));
}
