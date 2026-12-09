// Runs WitnessLane release checks across Rust, TypeScript, browser, native, and benchmark suites
// Replaces the legacy multi-thousand-line Python receipt runner with direct, transparent steps

import { fileURLToPath } from "node:url";

interface CheckStep {
  readonly id: string;
  readonly label: string;
  readonly command: readonly string[];
  readonly optional?: boolean;
}

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

const allSteps: readonly CheckStep[] = [
  { id: "clippy", label: "Rust Clippy", command: ["cargo", "clippy", "--locked", "--all-targets", "--", "-D", "warnings"] },
  { id: "native-lint", label: "Shell & C lint", command: ["./scripts/check.sh", "native"] },
  { id: "typecheck", label: "TypeScript typecheck", command: ["bun", "run", "typecheck"] },
  { id: "lint", label: "Architectural invariant lint", command: ["bun", "run", "lint"] },
  { id: "build-web", label: "Browser bundle build", command: ["bun", "run", "build"] },
  { id: "cargo-build", label: "Release CLI build", command: ["cargo", "build", "--locked", "--release", "--bin", "wl"] },
  { id: "cargo-test", label: "Rust test suite", command: ["cargo", "test", "--locked", "--", "--include-ignored"] },
  { id: "unit", label: "Bun unit & integration tests", command: ["bun", "run", "test"] },
  { id: "pytest", label: "Python script & worker tests", command: ["python3", "-B", "-m", "pytest", "tests/scripts", "-q"] },
  { id: "native", label: "Native qualification tests", command: ["bun", "run", "test:native"], optional: true },
  { id: "e2e-browser", label: "Playwright browser E2E tests", command: ["npx", "playwright", "test", "--project=browser", "--workers=4"] },
  { id: "e2e", label: "Full Playwright E2E tests (incl. live KVM)", command: ["bun", "run", "test:e2e"], optional: true },
  { id: "examples", label: "Curated examples, provenance/worker matrix & HMAC", command: ["bun", "run", "test:examples"] },
];

function usage(): void {
  console.log(`Usage: bun tests/runners/release-check.ts [options]

Options:
  --all           Run all checks including native, E2E, and 50-case examples
  --native        Include native qualification tests (requires active KVM worker)
  --e2e           Include Playwright E2E browser and live-KVM tests
  --examples      Include the 50-case curated examples qualification suite
  --only <ids>    Run only comma-separated step IDs
  --list          List available step IDs and exit
  -h, --help      Show this help text`);
}

function selectSteps(argv: readonly string[]): readonly CheckStep[] | null {
  const enabledOptional = new Set<string>();
  let explicitOnly: Set<string> | null = null;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      usage();
      return null;
    }
    if (arg === "--list") {
      for (const step of allSteps) {
        const tag = step.optional ? "optional" : "default";
        console.log(`${step.id.padEnd(14)} [${tag.padEnd(8)}] ${step.label}: ${step.command.join(" ")}`);
      }
      return null;
    }
    if (arg === "--all") {
      for (const step of allSteps) {
        if (step.optional) enabledOptional.add(step.id);
      }
    } else if (arg === "--native" || arg === "--e2e" || arg === "--examples") {
      enabledOptional.add(arg.slice(2));
    } else if (arg === "--only") {
      const value = argv[++index];
      if (!value) throw new Error("--only requires a comma-separated list of step IDs");
      explicitOnly = new Set(value.split(",").map((item) => item.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (explicitOnly) {
    const known = new Set(allSteps.map((step) => step.id));
    for (const id of explicitOnly) {
      if (!known.has(id)) throw new Error(`Unknown step ID: ${id}`);
    }
    return allSteps.filter((step) => explicitOnly.has(step.id));
  }

  return allSteps.filter((step) => !step.optional || enabledOptional.has(step.id));
}

async function run(): Promise<void> {
  const steps = selectSteps(process.argv.slice(2));
  if (!steps) return;

  const startedAll = performance.now();
  const failures: string[] = [];

  for (const step of steps) {
    console.log(`\n=== [${step.id}] ${step.label} ===`);
    const started = performance.now();
    const child = Bun.spawn([...step.command], {
      cwd: repoRoot,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env: process.env,
    });
    const exitCode = await child.exited;
    const elapsed = ((performance.now() - started) / 1000).toFixed(1);
    if (exitCode !== 0) {
      console.error(`[${step.id}] FAILED (exit ${exitCode}) in ${elapsed}s`);
      failures.push(`${step.id} (exit ${exitCode})`);
      break;
    }
    console.log(`[${step.id}] PASSED in ${elapsed}s`);
  }

  const totalElapsed = ((performance.now() - startedAll) / 1000).toFixed(1);
  if (failures.length > 0) {
    console.error(`\nRelease check failed after ${totalElapsed}s: ${failures.join(", ")}`);
    process.exit(1);
  }
  console.log(`\nAll ${steps.length} release checks passed in ${totalElapsed}s.`);
}

if (import.meta.main) {
  try {
    await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
