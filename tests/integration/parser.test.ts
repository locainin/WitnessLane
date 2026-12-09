// What: Tests tree-sitter parser and parser subprocess isolation (Source parser, Parser process isolation).
// Why: Verifies cross-module behavior for tree-sitter parser and parser subprocess isolation across real boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { canonicalize } from "../../src/core/source/input";
import { InspectionSchema } from "../../src/core/source/protocol";
import { startServer } from "../../src/server/main";
import { parseSource } from "../../src/server/parsers/index";

describe("Source parser", () => {
  const specimenNames = [
    "callback_reentry", "check_then_act", "data_race", "inconsistent_snapshot",
    "lock_order", "lost_update", "premature_publication", "shutdown_cycle",
  ] as const;

  test("Parses corpus samples without syntax diagnostics", async () => {
    const paths = [
      ...specimenNames.map((n) => `tests/fixtures/samples/CinRust/${n}/${n}.c`),
      ...specimenNames.map((n) => `tests/fixtures/samples/RustInC/${n}/${n}.rs`),
    ];
    for (const path of paths) {
      const facts = await parseSource(canonicalize(await readFile(path, "utf8")));
      expect(facts.functions.some((i) => i.name === "main"), path).toBe(true);
      expect(facts.relationships.some((i) => i.kind === "symbol-match"), path).toBe(true);
      expect(facts.diagnostics.filter((i) => /syntax/i.test(i.message)), path).toEqual([]);
    }
  });

  test("Preserves UTF-16 locations, ignores string markers, and reports malformed comments", async () => {
    const text = canonicalize('/* é😀 */\r\nextern void call(void);\r\n/* RUST\r\n#[unsafe(no_mangle)]\r\npub extern "C" fn call() {}\r\nEND RUST */\r\n');
    const facts = await parseSource(text);
    for (const [language, snippet] of [["c", "extern void call(void);"], ["rust", 'pub extern "C" fn call() {}']] as const) {
      const fact = facts.functions.find((i) => i.language === language && i.name === "call")!;
      expect(text.slice(fact.range.start, fact.range.end)).toBe(snippet);
    }

    const stringMarker = await parseSource('const char *s = "/* RUST";\nint main(void) { return 0; }\n');
    expect(stringMarker.functions.some((i) => i.language === "rust")).toBe(false);

    const incomplete = await parseSource("int main(void) {}\n/* RUST\nfn f() {}\n");
    expect(incomplete.detection.status).not.toBe("resolved");
    expect(incomplete.diagnostics.length).toBeGreaterThan(0);
  });

  test("Resolves foreign linkages and callbacks while rejecting shadowed, macro, and cross-module callbacks", async () => {
    const foreign = await parseSource(`unsafe extern "C" {
      #[link_name = "c_bridge"] safe /* note */ fn rust_bridge(cb: extern "C" fn());
      #[link_name = "symbol_\\u{1f600}"] safe fn valid_u();
      #[link_name = "bad_\\u{d800}"] safe fn bad_u();
    }
    extern "C" fn callback() {}
    fn main() { rust_bridge(callback); }
    /* C\nvoid c_bridge(void (*cb)(void)) { cb(); }\nEND C */\n`);
    expect(foreign.functions.find((i) => i.name === "rust_bridge")).toMatchObject({ symbol: "c_bridge", callbackParameters: ["cb"] });
    expect(foreign.functions.find((i) => i.name === "valid_u")?.symbol).toBe("symbol_😀");
    expect(foreign.functions.find((i) => i.name === "bad_u")?.symbol).toBeNull();
    expect(foreign.relationships).toContainEqual(expect.objectContaining({ symbol: "c_bridge", kind: "symbol-match" }));
    expect(foreign.relationships).toContainEqual(expect.objectContaining({ symbol: "callback", kind: "callback-argument" }));

    for (const bad of [
      'extern void bridge(void (*cb)(void));\nstatic void callback(void) {}\nvoid invoke(void (*callback)(void)) { bridge(callback); }\n/* RUST\n#[unsafe(no_mangle)] pub extern "C" fn bridge(cb: extern "C" fn()) { cb(); }\nEND RUST */\n',
      'extern void bridge(void (*cb)(void));\nstatic void callback(void) {}\n#define bridge(cb) ((void)0)\nvoid invoke(void) { bridge(callback); }\n/* RUST\n#[unsafe(no_mangle)] pub extern "C" fn bridge(cb: extern "C" fn()) { cb(); }\nEND RUST */\n',
      'unsafe extern "C" { safe fn bridge(cb: extern "C" fn()); }\nmod other { extern "C" fn callback() {} }\nfn main() { bridge(callback); }\n/* C\nvoid bridge(void (*cb)(void)) { cb(); }\nEND C */\n',
    ]) {
      expect((await parseSource(bad)).relationships.some((i) => i.kind === "callback-argument")).toBe(false);
    }

    const decls = Array.from({ length: 1500 }, (_, i) => `f${i}(void)`).join(", ");
    const bounded = await parseSource(`extern void ${decls};\n/* RUST\nfn stub() {}\nEND RUST */\n`);
    expect(bounded.functions.length).toBeLessThanOrEqual(512);
    expect(bounded.limitations.some((i) => /truncat|limit/i.test(i))).toBe(true);
  });
});

describe("Parser process isolation", () => {
  const parserChildUrl = new URL("../fixtures/server/children/parser-child.ts", import.meta.url);
  type App = ReturnType<typeof startServer>;

  const inspect = (app: App, text: string) => fetch(`http://127.0.0.1:${app.server.port}/api/inspect`, {
    method: "POST",
    headers: { Authorization: `Bearer ${app.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  const errorCode = async (res: Response) => (await res.json() as { error: { code: string } }).error.code;

  async function parserChildren(): Promise<number[]> {
    const children = await readFile(`/proc/${process.pid}/task/${process.pid}/children`, "utf8");
    const matches: number[] = [];
    for (const child of children.trim().split(/\s+/).filter(Boolean)) {
      try {
        if ((await readFile(`/proc/${child}/cmdline`, "utf8")).includes("tests/fixtures/server/children/parser-child.ts")) matches.push(Number(child));
      } catch {}
    }
    return matches;
  }

  async function waitForParser(): Promise<number> {
    for (let i = 0; i < 100; i++) {
      const child = (await parserChildren())[0];
      if (child) return child;
      await Bun.sleep(10);
    }
    throw new Error("Parser child did not start");
  }

  function exists(pid: number): boolean {
    try { process.kill(pid, 0); return true; }
    catch (err) { if ((err as NodeJS.ErrnoException).code === "ESRCH") return false; throw err; }
  }

  test("Handles busy concurrency, timeout recovery, and child reaping on stop", async () => {
    const app = startServer({ port: 0, parserChildUrl, parseTimeoutMs: 1000 });
    try {
      const hanging = inspect(app, "HANG_PARSER");
      const pid = await waitForParser();
      expect((await fetch(`http://127.0.0.1:${app.server.port}/api/health`)).status).toBe(200);
      const busy = await inspect(app, "int second;");
      expect(busy.status).toBe(409);
      expect(await errorCode(busy)).toBe("PARSE_BUSY");
      const timedOut = await hanging;
      expect(timedOut.status).toBe(503);
      expect(await errorCode(timedOut)).toBe("PARSE_TIMEOUT");
      expect(exists(pid)).toBe(false);

      const recovered = await inspect(app, "int ok;");
      expect(recovered.status).toBe(200);
      expect(InspectionSchema.parse(await recovered.json()).submittedText).toBe("int ok;");
    } finally { await app.server.stop(true); }

    const app2 = startServer({ port: 0, parserChildUrl, parseTimeoutMs: 5000 });
    const pending = inspect(app2, "HANG_PARSER").catch(() => null);
    const pid2 = await waitForParser();
    await app2.server.stop(true);
    await pending;
    expect(exists(pid2)).toBe(false);
  }, 8000);

  test("Recovers from crashed/malformed children, isolates env, and redacts errors", async () => {
    const app = startServer({ port: 0, parserChildUrl, parseTimeoutMs: 1000 });
    try {
      for (const [input, code] of [["CRASH_PARSER", "PARSE_FAILED"], ["INVALID_JSON", "PARSE_FAILED"],
        ["OUTPUT_LIMIT", "PARSE_FAILED"], ["COOPERATIVE_TIMEOUT", "PARSE_TIMEOUT"]] as const) {
        const res = await inspect(app, input);
        expect(res.status).toBe(503);
        expect(await errorCode(res)).toBe(code);
        expect((await inspect(app, "int ok;")).status).toBe(200);
      }
    } finally { await app.server.stop(true); }

    const missing = new URL("../fixtures/server/missing-child.ts", import.meta.url);
    const redacted = startServer({ port: 0, token: "private-token", parserChildUrl: missing, parseTimeoutMs: 1000 });
    try {
      const res = await inspect(redacted, "int x;");
      const body = await res.text();
      expect(res.status).toBe(503);
      expect(body).not.toContain("private-token");
      expect(body).not.toContain(fileURLToPath(missing));
    } finally { await redacted.server.stop(true); }

    const child = fileURLToPath(new URL("../../src/server/parser-child.ts", import.meta.url));
    const config = fileURLToPath(new URL("../../src/server/parser-bunfig.toml", import.meta.url));
    const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", `--config=${config}`, child], {
      cwd: fileURLToPath(new URL("../..", import.meta.url)), env: {},
      stdin: new TextEncoder().encode('{"text":"x","path":"file"}'), stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(await new Response(proc.stdout).text())).toEqual({ ok: false, code: "PARSE_FAILED" });
  }, 10_000);
});
