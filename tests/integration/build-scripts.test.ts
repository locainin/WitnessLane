// What: Tests build scripts, check scripts, and stylesheet assembly (Build and check scripts, Stylesheet assembly).
// Why: Verifies cross-module behavior for build scripts, check scripts, and stylesheet assembly across real boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

describe("Build and check scripts", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const coreFlags = ["-D", "warnings", "-W", "clippy::pedantic", "-W", "clippy::nursery"];

  test("Reports ambiguous exit status 124 and 137 without claiming deadlock", () => {
    const scratch = mkdtempSync(join(tmpdir(), "legacy-status-"));
    try {
      for (const status of [124, 137]) {
        const source = join(scratch, `exit_${status}.c`);
        writeFileSync(source, `#include <stdio.h>\nint main(void) { puts("fixture finished"); return ${status}; }\n/* RUST\nEND RUST */\n`);
        const result = spawnSync("./scripts/build.sh", ["run", source], {
          cwd: root, encoding: "utf8",
          env: { ...process.env, TMPDIR: scratch, CC: "cc", RUSTC: "rustc", OPT_LEVEL: "0" }, timeout: 30_000,
        });
        expect(result.status).toBe(status);
        expect(result.stdout).toBe("fixture finished\n");
        expect(result.stderr).toBe(`Status ${status} may indicate a deadline, a child exit, or termination by a signal; it does not establish deadlock.\n`);
      }
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }, 45_000);

  test("check.sh clippy profiles pass expected flags and continue after errors", () => {
    const scratch = mkdtempSync(join(tmpdir(), "legacy-clippy-"));
    try {
      const bin = join(scratch, "bin");
      const log = join(scratch, "cargo.jsonl");
      mkdirSync(bin);
      writeFileSync(join(bin, "cargo"), [
        "#!/usr/bin/env bun",
        "import { appendFileSync } from 'node:fs';",
        "const args = process.argv.slice(2);",
        "appendFileSync(process.env.CARGO_TEST_LOG, JSON.stringify(args) + '\\n');",
        "if (args[1] === '--version') console.log('test clippy'); else process.exit(7);",
      ].join("\n"), { mode: 0o755 });
      const result = spawnSync("./scripts/check.sh", ["clippy-core"], {
        cwd: root, encoding: "utf8",
        env: { ...process.env, TMPDIR: scratch, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`, CARGO_TEST_LOG: log },
        timeout: 30_000,
      });
      expect(result.status, result.stderr).toBe(7);
      const args = ["clippy", "--keep-going", "--all-targets", "--all-features", "--", ...coreFlags];
      const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(calls).toEqual([["clippy", "--version"], args]);
      const workspace = readdirSync(scratch).find((name) => name.startsWith("migration-lints."))!;
      expect(readFileSync(join(scratch, workspace, "clippy-command.txt"), "utf8").trim().split(/\s+/)).toEqual(["cargo", ...args]);
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }, 35_000);

  test("Runs shell linters", () => {
    for (const [tool, args] of [
      ["shellcheck", ["install.sh", "scripts/build.sh", "scripts/check.sh"]],
      ["shellharden", ["--check", "install.sh", "scripts/build.sh", "scripts/check.sh"]],
    ] as const) {
      const result = spawnSync(tool, args, { cwd: root, encoding: "utf8", timeout: 15_000 });
      expect(result.status, `${tool}: ${result.stdout}${result.stderr}`).toBe(0);
    }
  }, 35_000);

  test("Indexes every sample, builds marker-free mixed source, and rejects malformed markers", () => {
    const scratch = mkdtempSync(join(tmpdir(), "legacy-corpus-"));
    try {
      const prep = spawnSync("./scripts/build.sh", ["prepare-lints"], {
        cwd: root, encoding: "utf8", env: { ...process.env, TMPDIR: scratch }, timeout: 30_000,
      });
      expect(prep.status).toBe(0);
      const workspace = prep.stdout.trim();
      const cases = readdirSync(workspace, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== "include").map((e) => e.name);
      const sourcePaths = [...new Bun.Glob("tests/fixtures/samples/**/*.{c,rs}").scanSync({ cwd: root, absolute: true })].sort();
      expect(cases.map((name) => readFileSync(join(workspace, name, "ORIGIN.txt"), "utf8").trim()).sort()).toEqual(sourcePaths);
      expect(cases).toEqual(expect.arrayContaining(["cinrust_lost_update", "rustinc_lost_update"]));

      const built = spawnSync("./scripts/build.sh", ["build", "tests/fixtures/samples/CinRust/parcel_handoff/parcel_handoff.c"], {
        cwd: root, encoding: "utf8", env: { ...process.env, TMPDIR: scratch }, timeout: 30_000,
      });
      expect(built.status).toBe(0);
      const run = spawnSync(built.stdout.trim(), [], { encoding: "utf8", timeout: 5_000 });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe("incoming=25 outgoing=43\n");

      for (const markers of ["/* RUST\nfn foreign() {}\n", "/* C\nvoid foreign(void) {}\nEND C */\n"]) {
        const invalid = join(scratch, "invalid.c");
        writeFileSync(invalid, `int main(void) { return 0; }\n${markers}`);
        const res = spawnSync("./scripts/build.sh", ["extract", invalid], {
          cwd: root, encoding: "utf8", env: { ...process.env, TMPDIR: scratch }, timeout: 10_000,
        });
        expect(res.status).toBe(2);
        expect(res.stderr).toContain("Invalid embedded-source markers");
      }
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  }, 45_000);
});

describe("Stylesheet assembly", () => {
  test("Browser styles match assembled components", async () => {
    const assembled = Bun.spawnSync([process.execPath, "--no-install", "tools/build-styles.ts"], { stdout: "pipe", stderr: "pipe" });
    expect(assembled.exitCode, assembled.stderr.toString()).toBe(0);
    const build = Bun.spawnSync([process.execPath, "run", "build"], { stdout: "pipe", stderr: "pipe" });
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    expect(Buffer.compare(new Uint8Array(await Bun.file("dist/styles.css").arrayBuffer()), assembled.stdout)).toBe(0);
    expect(assembled.stdout.toString()).not.toContain("@import");
    const components = [...new Bun.Glob("src/web/styles/*.css").scanSync()];
    expect(components.length).toBeGreaterThan(1);
    for (const component of components) {
      expect(assembled.stdout.includes(new Uint8Array(await Bun.file(component).arrayBuffer())), component).toBe(true);
    }
  }, 30_000);
});
