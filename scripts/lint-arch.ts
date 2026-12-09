// Architectural invariant linter — enforces single authority, single decoder, single launcher,
// limits manifest sync, exhaustive assertNever dispatch, and bans re-introducing bypass flags

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { renderCoreLimitsTs } from "./gen-limits";

const repoRoot = resolve(import.meta.dir, "..");
const errors: string[] = [];

function walk(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walk(full, exts));
    else if (exts.some((ext) => full.endsWith(ext))) out.push(full);
  }
  return out;
}

const tsFiles = walk(join(repoRoot, "src"), [".ts"]);

// 1. Authority containment: no imports of coverage/process-boundary outside src/core/authority/
for (const file of tsFiles) {
  const rel = relative(repoRoot, file);
  if (rel === "src/core/authority/index.ts" || rel === "src/core/coverage/process-boundary.ts") continue;
  const text = readFileSync(file, "utf8");
  if (/from\s+["'][^"']*process-boundary["']/.test(text)) {
    errors.push(`[I1 authority] ${rel} imports coverage/process-boundary directly; import from src/core/authority instead.`);
  }
}

// 2. No banned bypass flags re-introduced in src/
const bannedTokens = ["allowDiagnosticOrdering", "signaledHeap", "diagnosticHeap", "intactPrefix", "signaledIntact"];
for (const file of tsFiles) {
  const rel = relative(repoRoot, file);
  const text = readFileSync(file, "utf8");
  for (const token of bannedTokens) {
    if (new RegExp(`\\b${token}\\b`).test(text)) {
      errors.push(`[I2 bypass] ${rel} re-introduces banned escape-hatch flag "${token}".`);
    }
  }
}

// 3. No inline startsWith("wl-wrap...") prefix sniffing in src/web/ or src/core/heap/
for (const file of tsFiles) {
  const rel = relative(repoRoot, file);
  if (rel === "src/core/trace/site-id.ts") continue;
  if (!rel.startsWith("src/web/") && !rel.startsWith("src/core/heap/")) continue;
  const text = readFileSync(file, "utf8");
  if (/\.startsWith\(\s*["']wl-wrap/.test(text)) {
    errors.push(`[I5 site-id] ${rel} sniffs "wl-wrap*" inline; use src/core/trace/site-id.ts instead.`);
  }
}

// 4. No hand-rolled raw-event NDJSON parseUnambiguousJson loops in src/core/
const allowedNdjsonParsers = new Set([
  "src/core/recording/raw-rows.ts",
  "src/core/recording/input.ts",
  "src/core/journal/records.ts",
  "src/core/evidence/failed-checks.ts",
]);
for (const file of tsFiles) {
  const rel = relative(repoRoot, file);
  if (!rel.startsWith("src/core/") || allowedNdjsonParsers.has(rel)) continue;
  const text = readFileSync(file, "utf8");
  if (text.includes("parseUnambiguousJson") && text.includes('.split("\\n")')) {
    errors.push(`[I5 decoder] ${rel} has a hand-rolled NDJSON loop; use decodeRawRows from src/core/recording/raw-rows.ts.`);
  }
}

// 5. Exhaustive assertNever required in core authority and web finding dispatchers
const exhaustiveFiles = [
  "src/core/authority/index.ts",
  "src/web/finding/position.ts",
  "src/web/replay/finding-dispatch.ts",
  "src/web/replay/finding-review.ts",
  "src/web/replay/finding-presentation.ts",
];
for (const rel of exhaustiveFiles) {
  const text = readFileSync(join(repoRoot, rel), "utf8");
  if (!text.includes("assertNever(")) {
    errors.push(`[I6 exhaustive] ${rel} must enforce switch exhaustiveness via assertNever().`);
  }
}

// 6. Single Rust GlobalAlloc launcher source shared between Rust CLI and TS observer builder
const launcherFile = join(repoRoot, "native/launcher/global_alloc.rs");
const targetRs = readFileSync(join(repoRoot, "src/compile/target.rs"), "utf8");
const buildTs = readFileSync(join(repoRoot, "tools/capture/llvm-observer/build.ts"), "utf8");
if (!readFileSync(launcherFile, "utf8").includes("GlobalAlloc for __WitnessLaneGlobalAlloc")) {
  errors.push("[I5 launcher] native/launcher/global_alloc.rs is missing __WitnessLaneGlobalAlloc.");
}
if (!targetRs.includes('include_str!("../../native/launcher/global_alloc.rs")') || targetRs.includes("impl std::alloc::GlobalAlloc")) {
  errors.push("[I5 launcher] src/compile/target.rs must include native/launcher/global_alloc.rs without duplicating it.");
}
if (!buildTs.includes("native/launcher/global_alloc.rs") || buildTs.includes("impl std::alloc::GlobalAlloc")) {
  errors.push("[I5 launcher] tools/capture/llvm-observer/build.ts must read native/launcher/global_alloc.rs without duplicating it.");
}

// 7. Limits manifest sync (limits.json -> src/core/limits.ts)
const manifest = JSON.parse(readFileSync(join(repoRoot, "limits.json"), "utf8"));
const expectedLimits = renderCoreLimitsTs(manifest);
const actualLimits = readFileSync(join(repoRoot, "src/core/limits.ts"), "utf8");
if (actualLimits !== expectedLimits) {
  errors.push("[I5 limits] src/core/limits.ts is out of sync with limits.json; run `bun scripts/gen-limits.ts`.");
}

// 8. Anti-slop type-safety guard: no `any`, double assertions, or TS suppressions in src/
const tsEscapePatterns: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  { pattern: /@ts-(?:ignore|nocheck|expect-error)\b/, label: "TS suppression directive" },
  { pattern: /\bas\s+any\b/, label: "`as any` cast" },
  { pattern: /:\s*any\b/, label: "`: any` annotation" },
  { pattern: /\bas\s+unknown\s+as\b/, label: "`as unknown as` double cast" },
];
for (const file of tsFiles) {
  const rel = relative(repoRoot, file);
  const text = readFileSync(file, "utf8");
  for (const { pattern, label } of tsEscapePatterns) {
    if (pattern.test(text)) {
      errors.push(`[I7 type-safety] ${rel} contains banned ${label}; narrow types instead of bypassing tsc.`);
    }
  }
}

// 9. No blanket warning suppression in Rust sources
const rsFiles = walk(join(repoRoot, "src"), [".rs"]);
for (const file of rsFiles) {
  const rel = relative(repoRoot, file);
  const text = readFileSync(file, "utf8");
  if (/#!?\s*\[\s*allow\(\s*warnings\s*\)\s*\]/.test(text)) {
    errors.push(`[I7 rust-safety] ${rel} uses allow(warnings); fix warnings instead of suppressing them.`);
  }
}

// 10. build.rs must watch all embedded native and TypeScript source roots
const buildRs = readFileSync(join(repoRoot, "build.rs"), "utf8");
for (const dir of ["native/recorder", "native/launcher", "native/generic", "src/core", "src/web"]) {
  if (!buildRs.includes(`"${dir}"`)) {
    errors.push(`[I5 build-inputs] build.rs does not watch "${dir}" in cargo:rerun-if-changed.`);
  }
}

if (errors.length > 0) {
  console.error(`Architectural lint failed with ${errors.length} violation(s):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}
console.log(`Architectural lint passed (${tsFiles.length} TS + ${rsFiles.length} Rust files + launcher + limits + build inputs checked).`);
