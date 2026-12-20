// What: Tests generic instrumentation, naked functions, checks, and assertions (Instrumentation, Naked functions, Checks, Assertions).
// Why: Protects the tools/capture/generic/instrument, tools/capture/generic/prepare, tools/capture/llvm-observer/inventory invariants against regressions without relying on external services.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, spyOn, test } from "bun:test";
import { Parser } from "web-tree-sitter";
import { instrumentGeneric } from "../../../../../tools/capture/generic/instrument";
import { prepareGeneric } from "../../../../../tools/capture/generic/prepare";
import { reconcileAssertions } from "../../../../../tools/capture/llvm-observer/inventory";

describe("Instrumentation", () => {
  function units(c: string, rust: string) {
    const original = `${c}\n${rust}`;
    const mask = (text: string) => text.replace(/[^\n]/g, " ");
    return { original, c: `${c}\n${mask(rust)}`, rust: `${mask(c)}\n${rust}` };
  }

  test("Discovers renamed atomics and preserves Rust atomics in compiler mode", async () => {
    const input = units(
      "// 🦀 atomic_load(&ignored)\n#include <stdint.h>\n#include <stdatomic.h>\nstatic _Atomic uint32_t stock = 1;\nuint32_t fetch(void) { return atomic_load(&stock); }\nvoid clear(void) { atomic_store(&stock, 0); }",
      "use std::sync::atomic::{AtomicU32, Ordering};\nstatic FLAG: AtomicU32 = AtomicU32::new(0);\nfn main() { FLAG.store(4, Ordering::SeqCst); let value = FLAG.load(Ordering::SeqCst); assert_eq!(value, 4); }",
    );
    const full = await instrumentGeneric({ host: "rust", canonicalText: input.original, units: { c: input.c, rust: input.rust } });
    expect(full.metadata.siteMap.filter((s) => s.label === "atomic read")).toHaveLength(2);
    expect(full.metadata.siteMap.filter((s) => s.label === "atomic write")).toHaveLength(2);
    expect(full.metadata.resources.map((r) => r.name).sort()).toEqual(["FLAG", "stock"]);
    expect(full.metadata.siteMap.find((s) => s.label === "equality check")?.checkKind).toBe("predicate");

    const compiler = await instrumentGeneric({ host: "rust", canonicalText: input.original, units: { c: "", rust: input.rust } }, "compiler");
    expect(compiler.source.rust).toContain("FLAG.store(4, Ordering::SeqCst)");
    expect(compiler.metadata.siteMap.some((s) => s.label === "atomic write" || s.label === "atomic read")).toBe(false);
  });

  test("Focus filters probes while retaining checks and rejects malformed syntax", async () => {
    const c = "#include <stdint.h>\n#include <stdatomic.h>\nstatic _Atomic uint32_t stock = 1;\nuint32_t fetch(void) { return atomic_load(&stock); }\nint main(void) { atomic_store(&stock, 0); return 1 ? EXIT_SUCCESS : EXIT_FAILURE; }";
    const input = units(c, "");
    const result = await instrumentGeneric({ host: "c", canonicalText: input.original,
      units: { c: input.c, rust: "" }, captureOptions: { focus: { kind: "source-lines", lines: [5] } } }, "compiler");
    const names = result.metadata.siteMap.map((s) => s.label);
    expect(names).toContain("atomic write");
    expect(names).not.toContain("atomic read");
    expect(names).toContain("success check");
    expect(result.source.c).toContain("witness_generic_store_u32");

    const broken = units("int main(void) {", "");
    await expect(instrumentGeneric({ host: "c", canonicalText: broken.original, units: { c: broken.c, rust: "" } })).rejects.toThrow("syntax");
  });

  test("Handles Rust workers, builder scopes, non-std shadowing, and compiler fallbacks", async () => {
    const workers = `use std::thread; fn main() {
      let a = thread::spawn(|| 1);
      let b = std::thread::Builder::new().spawn(|| 2).unwrap();
      thread::scope(|s| { let c = thread::Builder::new().spawn_scoped(s, || 3).unwrap(); let _ = c.join(); });
      assert_eq!(a.join().unwrap() + b.join().unwrap(), 3);
    }`;
    const res = await instrumentGeneric({ host: "rust", canonicalText: workers, units: { c: "", rust: workers } });
    expect(res.metadata.siteMap.filter((s) => s.label === "thread closure")).toHaveLength(3);
    expect(res.source.rust).toContain("::witness_runtime::ThreadRole::Worker");

    for (const nonStd of [
      "struct Inline; impl Inline { fn spawn<F: FnOnce()>(&self, f: F) { f(); } }\nfn main() { std::thread::scope(|s| { let s = Inline; s.spawn(|| ()); }); }",
      "extern crate foreign as std;\nfn main() { std::thread::spawn(|| ()); }",
    ]) {
      const r = await instrumentGeneric({ host: "rust", canonicalText: nonStd, units: { c: "", rust: nonStd } });
      expect(r.metadata.siteMap.some((s) => s.label === "thread closure")).toBe(false);
    }

    const fallback = "use std::thread;\nfn note() {}\nfn main() {\n  let w = thread::Builder::new().spawn(|| 7).unwrap(); note();\n  let _ = w.join();\n}";
    const fb = await instrumentGeneric({ host: "rust", canonicalText: fallback, units: { c: "", rust: fallback } }, "compiler");
    expect(fb.source.rust).toBe(fallback);
    expect(fb.diagnostics).toContain("Rust source probes were omitted to preserve source-location values");
  });

  test("Composes locks, scalars, pointer widths, mutex fields, and shadowing safely", async () => {
    const c = `#include <stdint.h>\n#include <pthread.h>
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static uint32_t total = 3;
uint64_t rw(uint64_t *p, volatile uint32_t *v) { pthread_mutex_lock(&lock); *p = total + *v; pthread_mutex_unlock(&lock); return *p; }`;
    const rust = `use std::sync::Mutex;
struct Funds { cash: u32 }
static VAULT: Mutex<Funds> = Mutex::new(Funds { cash: 1 });
static mut COUNT: u32 = 1;
fn local(COUNT: u32) -> u32 { COUNT }
unsafe fn work(p: *mut u64) -> u64 { let mut g = VAULT.lock().unwrap(); g.cash = 2; unsafe { *p = COUNT as u64; *p } }`;
    const input = units(c, rust);
    const full = await instrumentGeneric({ host: "c", canonicalText: input.original, units: { c: input.c, rust: input.rust } });
    expect(full.locks.sites.map((s) => s.kind)).toContain("lock-request");
    expect(full.source.c).toContain("witness_generic_assign_u64");
    expect(full.source.rust).toContain("::witness_runtime::write_at_u64");
    expect(full.metadata.resources.map((r) => r.name)).toContain("VAULT.cash");
    expect(full.metadata.resources.map((r) => r.name)).toContain("total");

    const memOnly = await instrumentGeneric({ host: "c", canonicalText: c, units: { c, rust: "" } }, "memory-only");
    expect(memOnly.locks.sites).toHaveLength(0);
    expect(memOnly.source.c).not.toContain("witness_mutex_lock");

    const shadowed = "use std::sync::Mutex; struct F { cash: u32 } static A: Mutex<F> = Mutex::new(F { cash: 1 }); fn get() -> u32 { let mut g = A.lock().unwrap(); g = A.lock().unwrap(); g.cash }";
    const sRes = await instrumentGeneric({ host: "rust", canonicalText: shadowed, units: { c: "", rust: shadowed } });
    expect(sRes.metadata.siteMap.filter((s) => s.label === "scalar read")).toHaveLength(0);
  });

  test("Preserves macros, guards directives, parses once, and rejects Unicode column drift", async () => {
    const macroC = "#include <stdint.h>\n#include <stdatomic.h>\n#define STR(x) #x\nstatic _Atomic uint32_t c;\nint main(void) { return sizeof(STR(atomic_load(&c))) == 0; }";
    const res = await instrumentGeneric({ host: "c", canonicalText: macroC, units: { c: macroC, rust: "" } });
    expect(res.source.c).toContain("STR(atomic_load(&c))");
    expect(res.metadata.siteMap.some((s) => s.label === "atomic read")).toBe(false);

    const badDir = "int before(void) { return 0; }\n#define _GNU_SOURCE\n#include <string.h>\nint main(void) { return before(); }";
    await expect(instrumentGeneric({ host: "c", canonicalText: badDir, units: { c: badDir, rust: "" } }))
      .rejects.toThrow("C preprocessor directives prevent safe helper placement");

    const shadowMacro = "macro_rules! assert_eq { ($l:expr, $r:expr) => { stringify!($l) } }\nfn main() { let _ = assert_eq!(1, 2); }";
    const smRes = await instrumentGeneric({ host: "rust", canonicalText: shadowMacro, units: { c: "", rust: shadowMacro } });
    expect(smRes.metadata.siteMap.some((s) => s.label === "equality check")).toBe(false);

    const input = units("int main(void) { return 0; }", "fn bridge() {}");
    const parse = spyOn(Parser.prototype, "parse");
    try {
      await instrumentGeneric({ host: "c", canonicalText: input.original, units: { c: input.c, rust: input.rust } });
      expect(parse).toHaveBeenCalledTimes(2);
    } finally { parse.mockRestore(); }

    const tail = 'fn main() { println!("{}", column!()); }';
    await expect(instrumentGeneric({ host: "rust", canonicalText: `🦆${tail}`, units: { c: "", rust: `  ${tail}` } }, "compiler"))
      .rejects.toThrow("Rust source locations cannot be preserved after masking");
  });
});

describe("Naked functions", () => {
  const body = '{ __asm__("movl $5, %eax\\n\\tret"); }';
  const ordinary = "int ordinary(void) { return 7; }";
  const main = "int main(void) { return naked_value() == 5 && ordinary() == 7 ? 0 : 1; }";

  test("Preserves naked functions across attribute forms and omits inner probes", async () => {
    for (const decl of [
      `__attribute__((naked)) int naked_value(void) ${body}`,
      `[[gnu::naked]] int naked_value(void) ${body}`,
      `#define NAKED_ATTR naked\n__attribute__((NAKED_ATTR)) int naked_value(void) ${body}`,
    ]) {
      const source = `${decl}\n${ordinary}\n${main}\n`;
      const result = await instrumentGeneric({ host: "c", canonicalText: source, units: { c: source, rust: "" } }, "compiler");
      expect(result.source.c).toContain(decl);
      expect(result.metadata.callables.some((item) => item.name === "naked_value")).toBe(false);
      expect(result.metadata.callables.some((item) => item.name === "ordinary")).toBe(true);
    }

    const withLock = `#include <pthread.h>\nstatic pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;\n__attribute__((naked)) void naked_value(void) { pthread_mutex_lock(&gate); }\nint main(void) { return 0; }\n`;
    const lockRes = await instrumentGeneric({ host: "c", canonicalText: withLock, units: { c: withLock, rust: "" } }, "full");
    expect(lockRes.locks.sites).toHaveLength(0);

    const noinline = `#include <pthread.h>\nstatic pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;\n__attribute__((noinline)) int guarded(void) { return pthread_mutex_lock(&gate) || pthread_mutex_unlock(&gate); }\nint main(void) { return guarded(); }\n`;
    const prepared = await prepareGeneric({ host: "c", canonicalText: noinline, units: { c: noinline, rust: "" } }, "compiler");
    expect(prepared.adapted.locks.sites.map((s) => s.kind)).toEqual(["lock-request", "lock-release"]);
    expect(prepared.adapted.source.c).toContain("WITNESS_GENERIC_SCOPE");
  });
});

describe("Checks & Assertions", () => {
  test("Instruments C and Rust checks and keeps unsupported checks unobserved", async () => {
    const c = 'static int witnesslane_check(const char *n, int v) { (void)n; return v; }\nint main(void) { int x = 0; return witnesslane_check("lease \\"active\\"", ++x == 1); }\n';
    const cRes = await instrumentGeneric({ host: "c", canonicalText: c, units: { c, rust: "" } });
    expect(cRes.metadata.siteMap.find((s) => s.label === 'lease "active"')?.checkKind).toBe("predicate");
    expect(cRes.source.c).toContain("witness_generic_check(++x == 1");

    const eqC = 'static void witnesslane_check(const char *p, int o, int e) {}\nint main(void) { witnesslane_check("batch", 0, 1); return 0; }\n';
    const eqRes = await instrumentGeneric({ host: "c", canonicalText: eqC, units: { c: eqC, rust: "" } }, "compiler");
    expect(eqRes.metadata.siteMap.find((s) => s.label === "batch")).toMatchObject({ checkKind: "equality", checkEncoding: "int32" });

    const rust = 'mod witnesslane { pub fn check(_n: &str, v: bool) -> bool { v } }\nfn main() { let _ = witnesslane::check("ok", true); }\n';
    const rRes = await instrumentGeneric({ host: "rust", canonicalText: rust, units: { c: "", rust } });
    expect(rRes.source.rust).toContain("::witness_runtime::check(");

    const bad = 'static void witnesslane_check(const char *n, int a, int b, int c) {}\nint main(void) { witnesslane_check("q", 0, 1, 0); return 0; }\n';
    const badRes = await instrumentGeneric({ host: "c", canonicalText: bad, units: { c: bad, rust: "" } });
    expect(badRes.metadata.siteMap.some((s) => s.checkUnsupported === "signature")).toBe(true);
  });

  test("Qualifies standard assertions, reconciles emission, and rejects custom assert", async () => {
    const c = "#include <assert.h>\nint main(void) { int count = 0; assert(++count == 1); return 0; }\n";
    const adapted = await instrumentGeneric({ host: "c", canonicalText: c, units: { c, rust: "" } }, "compiler");
    const [site] = adapted.assertions!;
    expect(site).toBeDefined();
    const emitted = { ...site!, emitted: true };
    expect(reconcileAssertions(adapted, { sites: [], skipped: [], assertions: [emitted] })
      .metadata.siteMap.find((item) => item.id === site!.siteId)?.checkKind).toBe("predicate");
    const disabled = reconcileAssertions(adapted, { sites: [], skipped: [], assertions: [{ ...site!, emitted: false }] });
    expect(disabled.metadata.siteMap.find((item) => item.id === site!.siteId)?.checkUnsupported).toBe("assertion-unavailable");
    expect(() => reconcileAssertions(adapted, { sites: [], skipped: [] })).toThrow("assertion inventory");

    const custom = "#include <assert.h>\n#define assert(x) (x)\nint main(void) { return assert(0); }";
    expect((await instrumentGeneric({ host: "c", canonicalText: custom, units: { c: custom, rust: "" } }, "compiler")).assertions ?? []).toEqual([]);
  });
});

test("Rust assertion calls retain their source span without changing expression precedence", async () => {
  const rust = "fn main() { assert_eq!(read_value(another(1)), 2 + 3); assert_eq!(1, read_value(2)); }";
  const result = await instrumentGeneric({ host: "rust", canonicalText: rust, units: { c: "", rust } }, "compiler");
  const generated = result.source.rust;
  expect(generated).toContain("Value::new(&read_value(another(1)),");
  expect(generated).toContain("Value::new(& read_value(2),");
  expect(generated).toContain("Value::new(&(  2 + 3 )");
});
