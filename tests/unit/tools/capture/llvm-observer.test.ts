// What: Tests LLVM observer atomic inventory, focus selection, and symbol/access inventory.
// Why: Protects LLVM IR observation inventory extraction against regressions.
// Expected: IR modules yield exact atomic and access inventories; invalid modules fail closed.

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { type CompilerInventory, compilerSiteId, isCompilerSiteId } from "../../../../src/core/capture/compiler-inventory";
import { PROCESS_PROVIDER_PROFILE_SHA256 } from "../../../../src/core/capture/process-provider-obligation";
import type { GenericResult } from "../../../../tools/capture/generic/model";
import { prepareGeneric } from "../../../../tools/capture/generic/prepare";
import { compilerFocus } from "../../../../tools/capture/llvm-observer/focus";
import { appendCompilerInventory, compilerInventory, compilerSites } from "../../../../tools/capture/llvm-observer/inventory";
import { normalizeCapture } from "../../../../tools/standalone/normalize";
import { planSource } from "../../../../tools/standalone/plan";
import { handleRequest } from "../../../../tools/standalone/protocol";

describe("LLVM atomic inventory & focus", () => {
  const casSite = { id: 1000001, kind: "atomiccompareexchange", language: "c", functionName: "change", line: 1, column: 3,
    atomic: true, volatile: false, widthBytes: 8, order: "acq_rel", failureOrder: "acquire", weak: false } as const;

  test("Retains CAS ordering and rejects unqualified CAS records", () => {
    const weak = { ...casSite, id: casSite.id + 1, weak: true };
    const result = compilerInventory([casSite, weak].map((op) => `WL_SITE ${JSON.stringify(op)}`).join("\n") + "\n", "c");
    expect(result.sites).toEqual([casSite, weak]);
    expect(compilerSiteId(result.sites[0]!)).toBe("g-c-casaddr8-1000001");
    expect(isCompilerSiteId("g-c-casaddr8-1000001")).toBe(true);
    for (const change of [{ weak: undefined }, { failureOrder: "release" }, { atomic: false }, { order: undefined }]) {
      expect(() => compilerInventory(`WL_SITE ${JSON.stringify({ ...casSite, ...change })}\n`, "c")).toThrow();
    }
  });

  test("Maps shifted authored focus lines and enforces valid source maps", () => {
    const authored = "int first;\nint selected;\n";
    const source = `generated\n${authored}`;
    const adapted: GenericResult = {
      source: { original: authored, c: source, rust: "" },
      metadata: { siteMap: [], callables: [], resources: [] }, capabilities: [], diagnostics: [],
      locks: { sites: [], limitations: [], coverage: "partial", coverageAssumptions: [] },
      sourceMaps: { c: [{ originalStart: 0, generatedStart: 10, length: authored.length }] },
    };
    expect(compilerFocus(adapted, { kind: "source-lines", lines: [2] })).toEqual({ kind: "source-lines", lines: { c: [3], rust: [] } });
    expect(compilerFocus(adapted, { kind: "atomic" })).toEqual({ kind: "atomic" });
    expect(compilerFocus(adapted)).toEqual({ kind: "all" });
    expect(() => compilerFocus(adapted, { kind: "source-lines", lines: [7] })).toThrow();
    expect(() => compilerFocus({ ...adapted, sourceMaps: {} }, { kind: "source-lines", lines: [1] })).toThrow();
    expect(() => compilerFocus({ ...adapted, source: { ...adapted.source, c: `#line 7\n${source}` } }, { kind: "source-lines", lines: [1] })).toThrow();
  });
});

describe("LLVM inventory", () => {
  const site = { id: 1000001, kind: "valueread", language: "c", functionName: "work", line: 2, column: 5,
    atomic: false, volatile: true, widthBytes: 8 } as const;
  const skipped = { language: "c", functionName: "work", line: 3, column: 3,
    operation: "atomic-rmw", reason: "unsupported-operation" } as const;

  test("Validates sites, skips, ID bounds, static storage, and rejects duplicates or ambiguous JSON", () => {
    expect(compilerInventory(`WL_SITE ${JSON.stringify(site)}\nWL_SKIP ${JSON.stringify(skipped)}\n`, "c"))
      .toEqual({ sites: [site], skipped: [skipped] });
    expect(compilerInventory(`WL_SITE ${JSON.stringify({ ...site, id: 1999999 })}\n`, "c").sites[0]?.id).toBe(1999999);
    for (const id of [0, 1000000, 2000000, 1.5, "1000001"]) {
      expect(() => compilerInventory(`WL_SITE ${JSON.stringify({ ...site, id })}\n`, "c")).toThrow();
    }
    expect(() => compilerInventory(`WL_SITE ${JSON.stringify(site)}\n`, "rust")).toThrow();
    expect(() => compilerInventory(`WL_SITE ${JSON.stringify(site).replace('"id":1000001', '"id":1000002,"id":1000001')}\n`, "c")).toThrow();

    const storage = { kind: "static-global", symbol: "state", sizeBytes: "16", offsetBytes: "8" } as const;
    expect(compilerInventory(`WL_SITE ${JSON.stringify({ ...site, storage })}\n`, "c").sites).toEqual([{ ...site, storage }]);
    expect(() => compilerInventory(`WL_SITE ${JSON.stringify({ ...site, storage: { ...storage, offsetBytes: "9" } })}\n`, "c")).toThrow();
  });

  test("Validates custody, boundary, allocator, closed thread, provider, and Rust pthread markers", () => {
    const hashes = { cSourceSha256: "c".repeat(64), rustSourceSha256: "a".repeat(64) };
    const custodyLine = `WL_C_THREAD_CUSTODY ${JSON.stringify(hashes)}\n`;
    const merged: CompilerInventory = { sites: [], skipped: [] };
    appendCompilerInventory(merged, compilerInventory(custodyLine, "c"), false);
    expect(merged.cThreadCustody).toEqual(hashes);
    expect(() => compilerInventory(custodyLine, "rust")).toThrow();
    expect(() => appendCompilerInventory({ sites: [], skipped: [] }, compilerInventory(custodyLine, "c"), true)).toThrow();

    const boundary = 'WL_PROCESS_BOUNDARY_PROFILE {"version":2}\n';
    expect(compilerInventory(boundary, "c").processBoundaryProfilesV2).toEqual(["c"]);
    expect(() => compilerInventory('WL_PROCESS_BOUNDARY_PROFILE {"version":1,"\\u0076ersion":2}\n', "c")).toThrow();

    expect(compilerInventory("WL_RUST_GLOBAL_ALLOCATOR\n", "rust")).toEqual({ sites: [], skipped: [] });
    expect(() => compilerInventory("WL_RUST_GLOBAL_ALLOCATOR\n", "c")).toThrow();

    const digest = PROCESS_PROVIDER_PROFILE_SHA256;
    const provider = `WL_PROCESS_PROVIDER_SUMMARY ${JSON.stringify({ version: 1, summarySha256: digest, obligations: 0 })}\n`;
    expect(compilerInventory(provider, "c", digest).processProviderEvidence).toEqual({ summarySha256: digest, obligations: [], count: 0 });
    expect(() => compilerInventory(provider.replace(digest, "b".repeat(64)), "c", digest)).toThrow();

    expect(compilerInventory('WL_THREAD_PROFILE {"closedThreadProfile":true,"libcThreadProfile":true}\n', "c"))
      .toMatchObject({ closedThreadProfile: true, libcThreadProfile: true });
    expect(() => compilerInventory('WL_THREAD_PROFILE {"libcThreadProfile":true}\n', "c")).toThrow();

    const profile = { compiler: "ad3d0bc141a02cf446e384136d250a1f6950fed5", proof: "boxed-pthread-v1" } as const;
    const base = { id: 2000001, kind: "pthread", language: "rust", functionName: "worker", line: 1, column: 1,
      atomic: false, volatile: false, abi: "c", rustPthreadCustody: 1 } as const;
    const pSites = (["pthread_mutex_init", "pthread_mutex_lock", "pthread_mutex_unlock", "pthread_mutex_destroy"] as const)
      .map((operation, i) => ({ ...base, id: base.id + i, line: i + 1, operation }));
    const pLines = pSites.map((s) => `WL_SITE ${JSON.stringify(s)}\n`).join("");
    const pMarker = `WL_RUST_PTHREAD_PROFILE ${JSON.stringify(profile)}\n`;
    expect(compilerInventory(pLines + pMarker, "rust").sites).toEqual(pSites);
    expect(() => compilerInventory(pLines, "rust")).toThrow();
  });

  test("Maps Unicode byte columns and skipped pthread sites while keeping generated locations unmapped", () => {
    const original = 'fn worker() { let _tag = "λ🦆"; unsafe { pthread_mutex_unlock(mutex); } }\n';
    const generated = `probe();\n${original}`;
    const adapted: GenericResult = {
      source: { c: "", rust: generated, original },
      metadata: { siteMap: [], callables: [], resources: [] }, capabilities: [], diagnostics: [],
      sourceMaps: { rust: [{ originalStart: 0, generatedStart: 9, length: original.length }] },
      locks: { sites: [], limitations: [], coverage: "partial", coverageAssumptions: [] },
    };
    const start = original.indexOf("pthread_mutex_unlock");
    const column = Buffer.byteLength(original.slice(0, start)) + 1;
    const mapped = compilerSites(adapted, {
      sites: [{ id: 2000001, kind: "pthread", language: "rust", functionName: "worker",
        line: 2, column, atomic: false, volatile: false, operation: "pthread_mutex_unlock", abi: "c" }],
      skipped: [{ language: "rust", functionName: "worker", line: 2, column,
        operation: "pthread_mutex_unlock", reason: "unsupported-control-flow" }],
    }).filter((entry) => !entry.id.startsWith("wl-wrap-"));
    expect(mapped).toHaveLength(2);
    expect(original.slice(mapped[0]!.original!.range.start, mapped[0]!.original!.range.end)).toBe("p");
    expect(mapped[1]).toMatchObject({ id: "g-r-pthread-skip-0", original: { sourceId: "original", range: { startLine: 1 } } });

    const unmapped = compilerSites({ ...adapted, source: { c: "probe();\nint x;\n", rust: "", original: "int x;\n" },
      sourceMaps: { c: [{ originalStart: 0, generatedStart: 9, length: 7 }] } },
      { sites: [{ ...site, line: 1, column: 1 }], skipped: [] });
    expect(unmapped[0]!.original).toBeNull();
    expect(() => compilerSites(adapted, { sites: [{ ...site, language: "rust", line: 90 }], skipped: [] })).toThrow();
  });

  test("Normalization retains compiler inventory, enforces snapshot bounds, and rejects retired links", async () => {
    const source = "#include <stdint.h>\nint main(void) { uint64_t x = 1; return x != 1; }\n";
    const planned = await planSource({ source, runId: randomUUID(), inspectionId: randomUUID() });
    if (!planned.ok) throw new Error(planned.message);
    const prepared = await prepareGeneric(planned.plan, "compiler");
    const generated = prepared.adapted.source.c;
    const offset = generated.indexOf("return x != 1");
    const before = generated.slice(0, offset);
    const line = before.split("\n").length;
    const column = Buffer.byteLength(before.slice(before.lastIndexOf("\n") + 1)) + 1;
    const inv = { sites: [{ ...site, line, column }], skipped: [skipped] };
    expect(await handleRequest({ op: "compiler-plan", plan: planned.plan,
      outputs: [{ language: "c", text: `WL_SITE ${JSON.stringify(inv.sites[0])}\nWL_SKIP ${JSON.stringify(skipped)}\n` }] }))
      .toEqual({ ok: true, compilerInventory: inv });
    expect(await handleRequest({ op: "compiler-plan", plan: planned.plan,
      outputs: [{ language: "c", text: 'WL_REL {"kind":"load-copy","readSite":1000001,"writeSite":1000002}\n' }] }))
      .toMatchObject({ ok: false, code: "HELPER_ERROR" });

    const compilerSources = { pass: await readFile("tools/capture/llvm-observer/pass.cpp", "utf8"),
      bridge: await readFile("tools/capture/llvm-observer/native-bridge.c", "utf8") };
    const runResult = { command: ["program"], execution: { pid: "123", termination: "exited" as const, code: "0", signal: null, elapsedNs: "1" },
      stdout: "", stderr: "", raw: "", stdoutTruncated: false, stderrTruncated: false, rawTruncated: false, controlledStop: false };
    const recording = await normalizeCapture({ plan: planned.plan, mode: "compiler", compilerInventory: inv, compilerSources,
      sources: [{ id: "c", text: generated, file: "/work/source.c" }], toolchain: "compiler test", runResult });
    expect(recording.compilerInventory).toEqual(inv);
    expect(recording.timeline.instrumentation.name).toBe("compiler-native-probes");
    expect(recording.timeline.coverage.memory?.instrumentedSites).toBe(1);

    expect(await handleRequest({ op: "normalize", plan: planned.plan, mode: "compiler", compilerInventory: { sites: [], skipped: [] },
      compilerSources: { pass: "a".repeat(512 * 1024 + 1), bridge: "b" },
      sources: [{ id: "c", text: generated, file: "/work/source.c" }], toolchain: "test", runResult }))
      .toMatchObject({ ok: false, code: "INVALID_REQUEST" });
  });
});

test("Mixed process coverage needs both marker receipts and no pending calls", async () => {
  const { mixedProcessProviders } = await import("../../../../tools/capture/llvm-observer/mixed-process-provider");
  const { sha256 } = await import("../../../../src/core/trace");
  const empty = await sha256("");
  const c = { sourceSha256: "1".repeat(64), irSha256: "2".repeat(64), compilerSha256: "3".repeat(64) };
  const rust = { sourceSha256: "4".repeat(64), irSha256: "5".repeat(64), compilerSha256: "6".repeat(64) };
  const sources = { c: c.sourceSha256, rust: rust.sourceSha256 };
  const summary = JSON.stringify({ version: 2, summarySha256: PROCESS_PROVIDER_PROFILE_SHA256, obligations: 0,
    cObligations: 0, rustObligations: 0, cObligationsSha256: empty, rustObligationsSha256: empty,
    cPeerObligations: 0, rustPeerObligations: 0, cPeerObligationsSha256: empty, rustPeerObligationsSha256: empty });
  const receipt = `WL_PROCESS_PROVIDER_SUMMARY ${summary}\n`;
  const marker = 'WL_PROCESS_PROVIDER_BOUNDARIES {"version":1}\n';
  const merge = (left: string, right: string) => mixedProcessProviders([
    { language: "c", identity: { ...c, peer: rust }, text: left },
    { language: "rust", identity: { ...rust, peer: c }, text: right },
  ], sources).outputs.flatMap(({ language, text }) => compilerInventory(text, language).processBoundaryProfiles ?? []);
  expect(merge(marker + receipt, marker + receipt)).toEqual(["c", "rust"]);
  expect(merge(receipt, receipt)).toEqual([]);
  expect(merge(marker + receipt, receipt)).toEqual([]);
  expect(() => merge(marker + marker + receipt, receipt)).toThrow();
  expect(() => merge(marker + receipt.replace('"cPeerObligations":0', '"cPeerObligations":1'), marker + receipt)).toThrow();
  expect(() => merge('WL_PROCESS_BOUNDARY_PROFILE {"version":1}\n' + receipt, receipt)).toThrow();
});
