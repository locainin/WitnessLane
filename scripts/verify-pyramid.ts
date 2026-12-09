// Tiered Validation Pyramid runner for WitnessLane
// Fails fast at the cheapest broken layer before escalating to heavier empirical proofs:
//   Tier 0 (base):    TypeScript strict + assertNever + architectural & anti-slop linter (~3s)
//   Tier 1 (static):  Rust Clippy (-D warnings) + C/C++ (-Werror) & cppcheck (~15s)
//   Tier 2 (fast):    Unit & invariant contract suites (86 TS files + Rust cargo test) (~60s)
//   Tier 3 (product): Real browser E2E (incl. file:// viewer jump) + multi-family provenance/worker matrix (~2m)
//   Tier 4 (full):    All 50 curated examples + local adversarial stress_repros suite (~4m)

import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

interface PyramidCheck {
  readonly tier: 0 | 1 | 2 | 3 | 4;
  readonly id: string;
  readonly label: string;
  readonly command: readonly string[];
  readonly requiresPath?: string;
}

const repoRoot = resolve(import.meta.dir, "..");

const CHECKS: readonly PyramidCheck[] = [
  // Tier 0: Compile-time types & architectural invariants
  { tier: 0, id: "typecheck", label: "TypeScript strict typecheck (server + web + worker)", command: ["bun", "run", "typecheck"] },
  { tier: 0, id: "lint-arch", label: "Architectural & anti-slop invariant linter", command: ["bun", "run", "lint"] },

  // Tier 1: Native compiler warnings & static analysis
  { tier: 1, id: "clippy", label: "Rust Clippy (pedantic + nursery, -D warnings)", command: ["cargo", "clippy", "--locked", "--all-targets", "--", "-D", "warnings"] },
  { tier: 1, id: "native-lint", label: "C/C++ observer (-Werror) + cppcheck", command: ["./scripts/check.sh", "native"] },

  // Tier 2: Contract, authority matrix & runtime unit suites
  { tier: 2, id: "unit-ts", label: "TypeScript unit & contract suites (incl. authority-table)", command: ["bun", "run", "test"], requiresPath: "tests/runners/test-unit.ts" },
  { tier: 2, id: "cargo-test", label: "Rust integration & runtime test suites", command: ["cargo", "test", "--locked"], requiresPath: "tests/rust" },

  // Tier 3: Empirical product proof (real builds, real browser, real multi-family recordings)
  { tier: 3, id: "build-web", label: "Build browser & worker bundles", command: ["bun", "run", "build"] },
  { tier: 3, id: "build-cli", label: "Build release wl binary", command: ["cargo", "build", "--locked", "--release", "--bin", "wl"] },
  { tier: 3, id: "e2e-browser", label: "Playwright browser E2E (incl. file:// viewer jump)", command: ["npx", "playwright", "test", "--project=browser", "--workers=4"], requiresPath: "tests/e2e" },
  { tier: 3, id: "matrix-hmac", label: "Multi-family provenance, Worker parity & HMAC gate", command: ["bun", "test", "tests/native/qualification/examples-matrix.test.ts"], requiresPath: "tests/native/qualification/examples-matrix.test.ts" },

  // Tier 4: Full curated corpus & adversarial stress proof
  { tier: 4, id: "examples-50", label: "50 curated examples qualification (40 defects + 10 controls)", command: ["bun", "test", "tests/native/qualification/examples.test.ts"], requiresPath: "tests/native/qualification/examples.test.ts" },
  { tier: 4, id: "stress-12", label: "Adversarial stress_repros verification", command: ["bun", "scripts/verify-pyramid.ts", "--run-stress"], requiresPath: "stress_repros" },
];

const TIER_NAMES: Record<number, string> = {
  0: "Tier 0 — Types & Architectural Invariants",
  1: "Tier 1 — Native Compiler & Static Safety",
  2: "Tier 2 — Contract & Invariant Suites",
  3: "Tier 3 — Real Product Behavioral Proof",
  4: "Tier 4 — Full Corpus & Adversarial Proof",
};

function runStressSuite(): number {
  const stressDir = join(repoRoot, "stress_repros");
  const wlBin = join(repoRoot, "target/release/wl");
  if (!existsSync(wlBin)) {
    console.error("Release wl binary missing; build with `cargo build --locked --release --bin wl`.");
    return 1;
  }
  const files = readdirSync(stressDir)
    .filter((f) => f.endsWith(".c") || f.endsWith(".rs"))
    .sort();
  const expectedByPrefix: Record<string, string> = {
    "01_": "Data race: finding",
    "02_": "Data race: finding",
    "03_": "Mutex deadlock: finding",
    "04_": "Mutex deadlock: finding",
    "05_": "Invalid mutex operation: finding",
    "06_": "Invalid mutex operation: finding",
    "07_": "Use after free: finding",
    "08_": "Use after free: finding",
    "09_": "Double free: finding",
    "10_": "Double free: finding",
    "11_": "Invalid free: finding",
    "12_": "Invalid free: finding",
  };
  let failed = 0;
  for (const file of files) {
    const prefix = file.slice(0, 3);
    const expected = expectedByPrefix[prefix];
    const proc = Bun.spawnSync([wlBin, "--no-open", "--deadline", "2", join(stressDir, file)], {
      cwd: repoRoot,
      env: { ...process.env, DISPLAY: "", WAYLAND_DISPLAY: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = proc.stdout.toString() + "\n" + proc.stderr.toString();
    const ok = proc.exitCode === 0 && (!expected || out.includes(expected));
    console.log(`  ${ok ? "PASS" : "FAIL"} ${file}`);
    if (!ok) failed++;
  }
  console.log(`Stress suite: ${files.length - failed}/${files.length} passed.`);
  return failed === 0 ? 0 : 1;
}

function parseMaxTier(argv: readonly string[]): number | "list" | "stress" {
  if (argv.includes("--run-stress")) return "stress";
  if (argv.includes("--list") || argv.includes("-h") || argv.includes("--help")) return "list";
  const tierIdx = argv.indexOf("--tier");
  if (tierIdx !== -1) {
    const raw = Number(argv[tierIdx + 1]);
    if (Number.isInteger(raw) && raw >= 0 && raw <= 4) return raw;
    throw new Error(`Invalid --tier value "${argv[tierIdx + 1] ?? ""}" (expected 0..4)`);
  }
  return 2;
}

async function main(): Promise<void> {
  const mode = parseMaxTier(process.argv.slice(2));
  if (mode === "stress") {
    process.exit(runStressSuite());
  }
  if (mode === "list") {
    console.log("WitnessLane Validation Pyramid:\n");
    for (let t = 0; t <= 4; t++) {
      console.log(`  ${TIER_NAMES[t]}`);
      for (const c of CHECKS.filter((item) => item.tier === t)) {
        console.log(`    - [${c.id}] ${c.label}`);
      }
    }
    console.log("\nUsage: bun scripts/verify-pyramid.ts --tier <0|1|2|3|4>");
    return;
  }

  const selected = CHECKS.filter((c) => c.tier <= mode);
  const results: { tier: number; id: string; status: "PASS" | "SKIP" | "FAIL"; sec: string }[] = [];
  const startedAll = performance.now();

  for (const check of selected) {
    if (check.requiresPath && !existsSync(join(repoRoot, check.requiresPath))) {
      console.log(`\n[Tier ${check.tier} · ${check.id}] SKIP (optional local path absent: ${check.requiresPath})`);
      results.push({ tier: check.tier, id: check.id, status: "SKIP", sec: "0.0" });
      continue;
    }
    console.log(`\n=== [Tier ${check.tier} · ${check.id}] ${check.label} ===`);
    const t0 = performance.now();
    const env = check.id === "e2e-browser" ? { ...process.env, WITNESS_E2E_SKIP_BUILD: "1" } : process.env;
    const child = Bun.spawn([...check.command], { cwd: repoRoot, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    const code = await child.exited;
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    if (code !== 0) {
      results.push({ tier: check.tier, id: check.id, status: "FAIL", sec });
      console.error(`\nValidation Pyramid FAILED at Tier ${check.tier} (${check.id}) after ${sec}s.`);
      process.exit(1);
    }
    results.push({ tier: check.tier, id: check.id, status: "PASS", sec });
  }

  const totalSec = ((performance.now() - startedAll) / 1000).toFixed(1);
  console.log(`\n--- Validation Pyramid (Tiers 0..${mode}) Summary (${totalSec}s) ---`);
  for (const r of results) {
    console.log(`  Tier ${r.tier} | ${r.status.padEnd(4)} | ${r.id.padEnd(12)} | ${r.sec}s`);
  }
}

await main();
