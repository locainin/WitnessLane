// What: Tests generic capture build planning, bundle profiles, compiler mappings, source edits, and site maps.
// Why: Protects capture build graph construction and source-edit invariants.
// Expected: Valid inputs generate exact build plans and site maps; invalid inputs fail closed.

import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BuildContext, BuildFailure, buildCommand } from "../../../../../tools/capture/build/command";
import { buildGeneric } from "../../../../../tools/capture/generic/build";
import { genericBundle } from "../../../../../tools/capture/generic/bundle";
import type { GenericResult } from "../../../../../tools/capture/generic/model";
import { applyEdits, hasCLineRemap, unchangedSourceMap } from "../../../../../tools/capture/generic/source/edits";
import { buildCompilerObserver } from "../../../../../tools/capture/llvm-observer/build";
import type { RunResult } from "../../../../../tools/capture/supervisor";

describe("Generic build", () => {
  const clang = "/usr/bin/clang";
  const rustc = "/opt/rust-observe/bin/rustc";

  async function withBuild(host: "c" | "rust", run: (context: BuildContext) => Promise<void>): Promise<void> {
    const work = await mkdtemp(join(tmpdir(), "witness generic build "));
    const scratch = join(work, "source with spaces");
    const runner = join(work, "compiler stub.js");
    await mkdir(scratch);
    await writeFile(runner, `
    const [compiler, ...args] = process.argv.slice(2);
    if (process.env.WITNESS_TEST_SIGNAL && args.includes(process.env.WITNESS_TEST_SIGNAL)) process.kill(process.pid, "SIGKILL");
    if (process.env.WITNESS_TEST_FAIL && args.includes(process.env.WITNESS_TEST_FAIL)) {
      console.error(process.env.WITNESS_TEST_MESSAGE ?? "error: bounded compiler diagnostic");
      process.exit(Number(process.env.WITNESS_TEST_EXIT ?? "2"));
    }
    if (args.includes("--version")) console.log(compiler.includes("rustc") ? "rustc fixture" : "clang fixture");
    if (process.env.WITNESS_TEST_WRITE_OUTPUTS && args.includes("-o")) {
      require("node:fs").writeFileSync(args[args.indexOf("-o") + 1], "fixture output");
    }
  `);
    const context: BuildContext = {
      root: work, scratch, host, builds: [], env: { PATH: "/usr/bin:/bin" },
      prefix: [process.execPath, runner], guest: true, interrupted: () => null,
    };
    try { await run(context); }
    finally { await rm(work, { recursive: true, force: true }); }
  }

  const commands = (context: BuildContext): string[][] => context.builds.map((item) => item.command.slice(context.prefix!.length));
  function commandUsing(items: string[][], input: string): string[] {
    const found = items.filter((item) => item.includes(input));
    expect(found).toHaveLength(1);
    return found[0]!;
  }

  test("Builds observe and observe-tsan profiles for C and Rust hosts", async () => {
    await withBuild("c", async (context) => {
      const built = await buildGeneric(context, { c: true, rust: true });
      const all = commands(context);
      expect(built).toMatchObject({ instrumented: true, probeDiagnostic: null,
        originalBinary: join(context.scratch, "original-target"), executable: join(context.scratch, "instrumented"),
        toolchains: { cc: "clang fixture", rustc: "rustc fixture" } });
      const instC = commandUsing(all, join(context.scratch, "source.c"));
      expect(instC.indexOf(join(context.scratch, "transport.o"))).toBeLessThan(instC.indexOf(join(context.scratch, "source.c")));
      expect(commandUsing(all, join(context.scratch, "source.rs"))).toContain("--crate-type=staticlib");
      expect(all.some((item) => item[0] === "bash" || item[0] === "sh")).toBe(false);
    });

    await withBuild("rust", async (context) => {
      await buildGeneric(context, { c: true, rust: true }, undefined, undefined, "observe-tsan");
      const all = commands(context);
      expect(all.some((c) => c[0] === "/opt/rust-tsan/bin/rustc" && c.includes("-Zsanitizer=thread"))).toBe(true);
      expect(all.some((c) => c[0] === clang && c.includes("-fsanitize=thread"))).toBe(true);
      expect(commandUsing(all, join(context.scratch, "source.rs"))).toContain(`-Zpre-link-arg=${join(context.scratch, "transport.o")}`);
    });
  });

  test("Compiler observer compiles runtime helpers to IR with link-wrap flags", async () => {
    await withBuild("c", async (context) => {
      for (const [src, name] of [["native/recorder/witness.c", "witness.c"], ["native/recorder/witness-events.c", "witness-events.c"],
        ["native/recorder/transport.c", "transport.c"], ["native/generic/locks.c", "locks.c"],
        ["native/generic/lock-threads.c", "lock-threads.c"], ["native/generic/lock-barriers.c", "lock-barriers.c"],
        ["tools/capture/llvm-observer/native-bridge.c", "observer-bridge.c"]] as const) {
        await copyFile(src, join(context.scratch, name));
      }
      await writeFile(join(context.scratch, "source.c"), "int main(void) { return 0; }\n");
      context.env["WITNESS_TEST_WRITE_OUTPUTS"] = "1";
      await expect(buildCompilerObserver(context, { c: true, rust: false }, {
        clang, rustc, sysroot: "/unused", opt: "/unused", plugin: "/unused", profile: "observe",
        beforeCCompile: async () => { throw new Error("stop after helpers"); },
      })).rejects.toThrow("stop after helpers");
      const witnessCmd = commandUsing(commands(context), join(context.scratch, "witness.c"));
      expect(witnessCmd).toContain("-DWL_LINK_WRAP_PTHREAD");
      expect(witnessCmd).toContain("-emit-llvm");
    });
  });

  test("Observer success skips fallback, probe error falls back, infrastructure error fails closed", async () => {
    await withBuild("c", async (context) => {
      const buildUnits = [{ language: "c" as const, sourceSha256: "1".repeat(64), irSha256: "2".repeat(64), compilerSha256: "3".repeat(64) }];
      const built = await buildGeneric(context, { c: true, rust: false }, undefined, {
        async build() { return { executable: join(context.scratch, "compiler-observed"), inventory: { sites: [], skipped: [] }, buildUnits }; },
        async fallback() { throw new Error("Unexpected fallback"); },
      });
      expect(built).toMatchObject({ instrumented: true, executable: join(context.scratch, "compiler-observed"), buildUnits });
    });

    await withBuild("c", async (context) => {
      context.env["WITNESS_TEST_FAIL"] = "probe-source";
      let fallbackCalls = 0;
      const built = await buildGeneric(context, { c: true, rust: false }, undefined, {
        async build() { await buildCommand(context, [clang, "probe-source"]); throw new Error("unexpected"); },
        async fallback() { fallbackCalls++; return null; },
      });
      expect(fallbackCalls).toBe(1);
      expect(built.executable).toBe(join(context.scratch, "instrumented"));
    });

    await withBuild("c", async (context) => {
      context.env["WITNESS_TEST_FAIL"] = "probe-source";
      context.env["WITNESS_TEST_MESSAGE"] = "error: out of memory";
      await expect(buildGeneric(context, { c: true, rust: false }, undefined, {
        async build() { await buildCommand(context, [clang, "probe-source"]); throw new Error("unexpected"); },
        async fallback() { throw new Error("should not fall back"); },
      })).rejects.toBeInstanceOf(BuildFailure);
    });
  });

  test("Preflight skips probes, original/helper/signal failures forbid fallback, and invalid builds fail fast", async () => {
    await withBuild("c", async (context) => {
      const built = await buildGeneric(context, { c: true, rust: true }, "Probes unavailable.");
      expect(built).toMatchObject({ instrumented: false, probeDiagnostic: "Probes unavailable.", executable: built.originalBinary });
      expect(commands(context).some((c) => c.includes(join(context.scratch, "source.c")))).toBe(false);
    });

    await withBuild("c", async (context) => {
      context.env["WITNESS_TEST_FAIL"] = join(context.scratch, "source.c");
      const built = await buildGeneric(context, { c: true, rust: false });
      expect(built).toMatchObject({ instrumented: false, executable: built.originalBinary });
      expect(built.probeDiagnostic).toContain("bounded compiler diagnostic");
    });

    await withBuild("c", async (context) => {
      context.env["WITNESS_TEST_SIGNAL"] = join(context.scratch, "source.c");
      await expect(buildGeneric(context, { c: true, rust: false })).rejects.toBeInstanceOf(BuildFailure);
    });

    await withBuild("c", async (context) => {
      context.env["WITNESS_TEST_FAIL"] = join(context.scratch, "original-source.c");
      await expect(buildGeneric(context, { c: true, rust: false })).rejects.toBeInstanceOf(BuildFailure);
    });

    await withBuild("c", async (context) => {
      await expect(buildGeneric(context, { c: false, rust: true })).rejects.toThrow("host");
      context.guest = false;
      await expect(buildGeneric(context, { c: true, rust: false })).rejects.toThrow("guest");
    });
  });
});

describe("Bundle profile, compiler mapping, and source edits", () => {
  test("Keeps empty compiler inventory in bundle profile", async () => {
    const source = "int main(void) { return 0; }";
    const adapted: GenericResult = { source: { c: source, rust: "", original: source },
      metadata: { siteMap: [], callables: [], resources: [] }, capabilities: [], diagnostics: [],
      locks: { sites: [], limitations: [], coverage: "partial", coverageAssumptions: [] } };
    const result: RunResult = { command: ["target"], execution: { pid: "1", termination: "exited", code: "0", signal: null, elapsedNs: "1" },
      stdout: "", stderr: "", raw: "", native: "", stdoutTruncated: false, stderrTruncated: false,
      rawTruncated: false, nativeTruncated: false, controlledStop: false };
    const bundle = await genericBundle(adapted, "run", source, "compiler", result, [], { sites: [], skipped: [] });
    expect(bundle.timeline.instrumentation.name).toBe("compiler-native-probes");
    expect(bundle.timeline.coverage.memory?.status).toBe("incomplete");
    expect(bundle.compilerInventory).toEqual({ sites: [], skipped: [] });
  });

  test("Detects C line remaps and ignores comment/string lookalikes", () => {
    for (const s of ["#line 1\nint main(void){}", '  # line 20 "logical.c"\n', "/* before\nend */ # 1\n"]) {
      expect(hasCLineRemap(s)).toBe(true);
    }
    expect(hasCLineRemap('/*\n#line 1\n*/\nconst char *x = "#line 1";\n')).toBe(false);
    expect(hasCLineRemap("// #line 1\n#include <stdint.h>\n")).toBe(false);
  });

  test("Applies source edits, preserves ranges and Unicode offsets, and rejects overlaps", () => {
    const original = "🦀 one + two\n";
    const start = original.indexOf("one");
    const end = original.indexOf("two") + 3;
    const inserted = applyEdits(original, [{ start, end: start, text: "read(" }, { start: end, end, text: ")" }]);
    expect(inserted.text).toBe("🦀 read(one + two)\n");
    const mapped = inserted.map({ start, end });
    expect(inserted.text.slice(mapped.start, mapped.end)).toBe("one + two");

    const nested = applyEdits("x", [
      { start: 0, end: 0, text: "<outer>", order: -1 }, { start: 1, end: 1, text: "</outer>", order: 1 },
      { start: 0, end: 0, text: "<inner>" }, { start: 1, end: 1, text: "</inner>" },
    ]);
    expect(nested.text).toBe("<outer><inner>x</inner></outer>");
    expect(() => applyEdits("abcd", [{ start: 0, end: 3, text: "x" }, { start: 2, end: 4, text: "y" }])).toThrow();

    const edited = applyEdits("abxxcd", [{ start: 1, end: 1, text: "ZZ" }, { start: 2, end: 4, text: "Q" }]);
    expect(unchangedSourceMap("abxxcd", "aBxxcd", edited.copied)).toEqual([
      { originalStart: 0, generatedStart: 0, length: 1 },
      { originalStart: 4, generatedStart: 5, length: 2 },
    ]);
    const authored = "ab".repeat(5000);
    const unit = "a ".repeat(5000);
    expect(unchangedSourceMap(unit, authored, applyEdits(unit, []).copied)).toBeNull();
  });
});
