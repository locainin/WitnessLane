// What: Tests source language and embedded region detection (Source detection, Focused embedded detection).
// Why: Verifies cross-module behavior for source language and embedded region detection across real boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { canonicalize } from "../../src/core/source/input";
import { parseSource } from "../../src/server/parsers/index";

describe("Source detection", () => {
  const specimenNames = [
    "callback_reentry", "check_then_act", "data_race", "inconsistent_snapshot",
    "lock_order", "lost_update", "premature_publication", "shutdown_cycle",
  ] as const;

  test("Detects renamed marker-free specimens across C-in-Rust and Rust-in-C", async () => {
    const paths = [
      ...specimenNames.map((n) => `tests/fixtures/samples/CinRust/${n}/${n}.c`),
      ...specimenNames.map((n) => `tests/fixtures/samples/RustInC/${n}/${n}.rs`),
    ];
    for (const path of paths) {
      const input = canonicalize(await readFile(path, "utf8"))
        .replaceAll("mx_", "renamed_")
        .replace(/^\/\* (?:RUST|C)$/gm, "/*")
        .replace(/^END (?:RUST|C) \*\/$/gm, "*/");
      const facts = await parseSource(input);
      const host = path.endsWith(".c") ? "c" : "rust";
      const foreign = host === "c" ? "rust" : "c";
      expect(facts.detection.entryPoint.kind, path).toBe(host);
      expect(facts.functions.some((i) => i.language === foreign && i.name.startsWith("renamed_")), path).toBe(true);
      expect(facts.regions.some((i) => i.language === foreign && i.context === "comment" && i.buildParticipation === "unconfirmed"), path).toBe(true);
    }
  });

  test("Distinguishes C, Rust, prose, library, and non-code entrypoints", async () => {
    for (const [input, lang] of [["int main(void) { return 0; }", "c"], ["fn main() {}", "rust"]] as const) {
      const facts = await parseSource(input);
      expect(facts.detection).toMatchObject({ status: "resolved", entryPoint: { kind: lang } });
    }
    for (const input of ["", "// prose only\n", "This is a sentence.\n"]) {
      expect((await parseSource(input)).detection).toMatchObject({ status: "unresolved", entryPoint: { kind: "unresolved" }, languages: [] });
    }
    expect((await parseSource("void work(void) {}\n")).detection.entryPoint.kind).toBe("none");
    expect((await parseSource("typedef int fn; fn main(void) { return 0; }\n")).detection.entryPoint.kind).toBe("c");

    const commented = await parseSource('int run(void) { return 0; }\n/* fn main() {} */\nconst char *s = "\\nfn fake() {}";\n');
    expect(commented.detection.entryPoint.kind).toBe("none");
    expect(commented.regions.some((i) => i.language === "rust" && i.context === "comment" && i.buildParticipation === "unconfirmed")).toBe(true);
    expect(commented.functions.some((i) => i.name === "fake")).toBe(false);
    expect(commented.limitations.some((i) => /escaped string/i.test(i))).toBe(true);
    expect((await parseSource('fn main() { let _s = r#"void helper(void) {}"#; }')).regions.some((i) => i.language === "c" && i.context === "string")).toBe(true);
  });

  test("Resolves top-level main and flags ambiguous, conditional, or recovered syntax", async () => {
    expect((await parseSource("fn outer() { fn main() {} }\nmod child { fn main() {} }\n")).detection.entryPoint.kind).toBe("none");
    expect((await parseSource("#if FEATURE\nint main(void) {}\n#else\nint main(void) {}\n#endif\n")).detection.entryPoint.kind).toBe("ambiguous");
    expect((await parseSource("```c\nint main(void) { return 0; }\n```\n\n```rust\nfn main() {}\n```\n")).detection.entryPoint.kind).toBe("ambiguous");
    expect((await parseSource("int first(void) { return 0; }\nfn second() {}\n")).detection.entryPoint.kind).toBe("unresolved");
    expect((await parseSource("/* outer /* nested */ end */\nfn main() {}\n")).detection.entryPoint.kind).toBe("rust");

    const recovered = await parseSource("int work(void) { return 1; } int main(void) { work();");
    expect(recovered.detection.status).toBe("partial");
    expect(recovered.relationships.find((i) => i.kind === "direct-call")?.status).toBe("candidate");

    const competing = await parseSource("struct S; fn work() {} @");
    expect(competing.detection.status).toBe("unresolved");
    expect(competing.relationships).toEqual([]);
  });

  test("Bounds candidate attempts, output amplification, relationship count, and syntax nesting", async () => {
    const manyCandidates = `extern void bridge(void);\nint main(void) { return 0; }\n${Array.from({ length: 30 }, (_, i) => `/* fn item_${i}() {} */`).join("\n")}\n`;
    const bounded = await parseSource(manyCandidates);
    expect(bounded.regions.length).toBeLessThanOrEqual(12);
    expect(bounded.detection.metrics.attempts).toBeLessThanOrEqual(24);
    expect(bounded.detection.status).toBe("partial");

    const calls = await parseSource(`void helper(void) {}\nvoid work(void) { ${"helper();".repeat(600)} }\n`);
    expect(calls.relationships.length).toBeLessThanOrEqual(512);
    expect(calls.detection.status).toBe("partial");

    const params = Array.from({ length: 100 }, (_, i) => `int p${i}`).join(",");
    const amp = await parseSource(`void sink(${params}); void worker(void){${`sink(${Array(100).fill("0").join(",")});`.repeat(140)}}`);
    expect(amp.limitations).toContain("Output facts were truncated at the serialized size limit");
    expect(new TextEncoder().encode(JSON.stringify(amp)).length).toBeLessThan(950_000);

    expect((await parseSource(`fn main() {${"{".repeat(63)}${"}".repeat(63)}}`)).detection.entryPoint.kind).toBe("rust");
    expect((await parseSource(`fn main() {${"{".repeat(300)}${"}".repeat(300)}}`)).detection.status).not.toBe("resolved");
  });

  test("Retains embedded regions in guarded sample and leaves raw mixed source unresolved", async () => {
    const facts = await parseSource(await Bun.file("tests/fixtures/samples/CinRust/pointer_dispatch/pointer_dispatch_guarded.c").text());
    expect(facts.detection.entryPoint.kind).toBe("c");
    expect(facts.functions.some((i) => i.name === "dispatch_rust_add" && i.language === "rust")).toBe(true);

    const mixed = await parseSource('#include <pthread.h>\nint main(void) { return 0; }\npub extern "C" fn foreign() {}\n');
    expect(mixed.detection.entryPoint.kind).toBe("unresolved");
  });
});
