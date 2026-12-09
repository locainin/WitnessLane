// What: Tests source inputs, operations, protocol, and relationships (Source input, Source operations, Source protocol, Source relationships).
// Why: Protects the src/core/source/input, src/core/source/operations, src/core/source/protocol invariants against regressions without relying on external services.
// Expected: Every scenario matches its documented contract and produces deterministic, verified results.

import { describe, expect, test } from "bun:test";
import { SourceError, canonicalize } from "../../../src/core/source/input";
import { type AddressSite, MAX_BINDINGS, findBindings } from "../../../src/core/source/operations";
import { type FunctionFact, InspectRequestSchema, type ResourceFact, RunRequestSchema, type SourceRange, type SourceRegion, type SourceRelationship } from "../../../src/core/source/protocol";
import { type DirectCall, findRelationships } from "../../../src/core/source/relationships";
import { truncateText } from "../../../src/core/text";
import { compatibleBunVersion } from "../../../src/core/versions/bun";
import { WorkerHealthSchema, WorkerRepairSchema } from "../../../src/core/worker/protocol";

describe("Source input", () => {
  test("normalizes CRLF without trimming", () => {
    expect(canonicalize(" a\r\nb\r\nc\r\n")).toBe(" a\nb\nc\n");
    expect(canonicalize("a\rb \n")).toBe("a\rb \n");
  });

  test("source byte limits", () => {
    expect(canonicalize("é".repeat(32768))).toHaveLength(32768);
    expect(() => canonicalize("é".repeat(32769))).toThrow(SourceError);
    expect(canonicalize("x\n".repeat(1999) + "x")).toHaveLength(3999);
    expect(canonicalize("x\n".repeat(2000))).toHaveLength(4000);
    expect(() => canonicalize("x\n".repeat(2000) + "x")).toThrow(SourceError);
    expect(() => canonicalize("a\r\n".repeat(22000))).toThrow(SourceError);
  });

  test("invalid source characters", () => {
    for (const input of ["a\0b", "\ud800", "\udc00", "\ud800x"]) {
      expect(() => canonicalize(input)).toThrow(SourceError);
    }
    expect(canonicalize("é😀")).toBe("é😀");
  });

  test("covers Unicode scalar boundaries", () => {
    const valid = "\ud7ff\ue000\u{10000}\u{10ffff}";
    expect(canonicalize(valid)).toBe(valid);
    for (const invalid of ["\udbff", "\udfff", "\udbffx", "\udfff\ud800"]) {
      expect(() => canonicalize(invalid)).toThrow(SourceError);
    }
  });
});

describe("Source operations", () => {
  const range = { start: 10, end: 12, startLine: 1, endLine: 1 };
  const actual: ResourceFact = {
    id: "actual", language: "c", name: "value", kind: "scalar", declaredType: "int",
    storage: "local", ownerId: "caller", range, conditional: false,
  };
  const formal: ResourceFact = {
    id: "formal", language: "c", name: "pointer", kind: "pointer-parameter", declaredType: "int *",
    storage: "parameter", ownerId: "target", range, conditional: false,
  };
  const call: SourceRelationship = {
    id: "call", kind: "direct-call", status: "source", fromId: "caller", toId: "target", callerId: "caller",
    fromLanguage: "c", toLanguage: "c", symbol: "target", range, reason: "direct call",
    arguments: [{ kind: "address", symbol: "value", range }],
  };
  const addresses: AddressSite[] = [{ argumentStart: range.start, resourceId: actual.id }];
  const parameters = { target: [formal.name] };

  test("binds call arguments", () => {
    const result = findBindings([call], [actual, formal], parameters, [...addresses, ...addresses]);
    expect(result).toEqual({ bindings: [{ id: "binding:call:0", callId: "call", argumentIndex: 0,
      resourceId: "actual", parameterId: "formal", range, status: "source" }], truncated: false });
    expect(findBindings([{ ...call, status: "candidate" }], [actual, formal], parameters, addresses).bindings[0]?.status)
      .toBe("candidate");
  });

  test("rejects ambiguous bindings", () => {
    // Multiple resource claims at one argument cannot prove a binding
    expect(findBindings([call], [actual, formal], parameters,
      [...addresses, { argumentStart: range.start, resourceId: "other" }]).bindings).toEqual([]);
    expect(findBindings([call], [actual, formal, { ...formal, id: "duplicate" }], parameters, addresses).bindings).toEqual([]);
    expect(findBindings([{ ...call, status: "unresolved" }], [actual, formal], parameters, addresses).bindings).toEqual([]);
    expect(findBindings([call], [{ ...actual, language: "rust" }, formal], parameters, addresses).bindings).toEqual([]);
  });

  test("bounds call bindings", () => {
    const calls = Array.from({ length: MAX_BINDINGS + 1 }, (_, index) => ({ ...call, id: `call:${index}` }));
    const exact = findBindings(calls.slice(0, MAX_BINDINGS), [actual, formal], parameters, addresses);
    expect(exact.bindings).toHaveLength(MAX_BINDINGS);
    expect(exact.truncated).toBe(false);
    const excess = findBindings(calls, [actual, formal], parameters, addresses);
    expect(excess.bindings).toHaveLength(MAX_BINDINGS);
    expect(excess.truncated).toBe(true);
  });
});

describe("Source protocol", () => {
  test("strict requests", () => {
    expect(InspectRequestSchema.parse({ text: "int main(void) {}" }).text).toContain("main");
    expect(InspectRequestSchema.safeParse({ format: "c-host-embedded-rust", text: "" }).success).toBe(false);
    expect(InspectRequestSchema.safeParse({ text: "", trusted: true }).success).toBe(false);
    expect(RunRequestSchema.safeParse({ inspectionId: "known", path: "/tmp/program" }).success).toBe(false);
  });
});

describe("Source relationships", () => {
  const point: SourceRange = { start: 0, end: 1, startLine: 1, endLine: 1 };
  const source: SourceRegion = {
    id: "source", language: "c", context: "source", status: "resolved", buildParticipation: "source",
    range: { start: 0, end: 10000, startLine: 1, endLine: 1 }, evidence: "source",
  };

  function fact(overrides: Partial<FunctionFact>): FunctionFact {
    return {
      id: "c:1", language: "c", name: "bridge", symbol: "bridge", kind: "declaration",
      abi: "C", signature: "void bridge(void)", callbackParameters: [], range: point, conditional: false, ...overrides,
    };
  }

  function call(overrides: Partial<DirectCall>): DirectCall {
    return { language: "c", callee: "bridge", arguments: [], callerId: "c:caller", range: point,
      scope: "", resolution: "direct", conditional: false, ...overrides };
  }

  test("declaration and symbol separation", () => {
    const imported = fact({});
    const exported = fact({ id: "rust:2", language: "rust", kind: "definition" });
    const relationships = findRelationships([imported, exported], [], {}, {}, [source]);
    expect(relationships).toContainEqual(expect.objectContaining({
      kind: "declares", fromId: imported.id, callerId: null, symbol: "bridge",
    }));
    expect(relationships).toContainEqual(expect.objectContaining({
      kind: "symbol-match", status: "candidate", symbol: "bridge", fromId: imported.id, toId: exported.id,
    }));
    for (const compatibleAbi of ["C", "C-unwind", "system", "system-unwind", "sysv64", "sysv64-unwind"]) {
      expect(findRelationships([imported, { ...exported, abi: compatibleAbi }], [], {}, {}, [source])
        .some((item) => item.kind === "symbol-match")).toBe(true);
    }
    for (const excluded of [
      { ...exported, symbol: null }, { ...exported, abi: "Rust" },
      { ...exported, conditional: true },
    ]) {
      expect(findRelationships([imported, excluded], [], {}, {}, [source]).some((item) => item.kind === "symbol-match")).toBe(false);
    }
    expect(findRelationships([imported, exported, { ...exported, id: "rust:3" }], [], {}, {}, [source])
      .some((item) => item.kind === "symbol-match")).toBe(false);
  });

  test("distinct calls and targets", () => {
    const caller = fact({ id: "c:caller", name: "caller", kind: "definition" });
    const target = fact({ id: "c:target", name: "work", kind: "definition" });
    const calls = [
      call({ callee: "work", range: { ...point, start: 10, end: 16 } }),
      call({ callee: "work", range: { ...point, start: 20, end: 26 } }),
      call({ callee: "unknown", range: { ...point, start: 30, end: 39 } }),
      call({ callee: "pointer", resolution: "indirect", range: { ...point, start: 40, end: 49 } }),
    ];
    const relationships = findRelationships([caller, target], calls, {}, {}, [source]);
    const direct = relationships.filter((item) => item.kind === "direct-call" && item.symbol === "work");
    expect(direct).toHaveLength(2);
    expect(new Set(direct.map((item) => item.id)).size).toBe(2);
    expect(direct.map((item) => item.range.start)).toEqual([10, 20]);
    expect(direct.every((item) => item.fromId === caller.id && item.callerId === caller.id && item.toId === target.id && item.status === "source")).toBe(true);
    expect(relationships).toContainEqual(expect.objectContaining({ kind: "direct-call", symbol: "unknown", status: "unresolved", toId: null }));
    expect(relationships).toContainEqual(expect.objectContaining({ kind: "unresolved-indirect", symbol: "pointer", status: "unresolved", toId: null }));
  });

  test("callback argument sites", () => {
    const imported = fact({ callbackParameters: ["cb"] });
    const exported = fact({ id: "rust:2", language: "rust", kind: "definition", callbackParameters: ["cb"] });
    const callback = fact({ id: "c:3", name: "finish", symbol: null, kind: "definition" });
    const caller = fact({ id: "c:caller", name: "caller", kind: "definition" });
    const calls = [
      call({ arguments: ["finish"], range: { ...point, start: 10, end: 24 } }),
      call({ arguments: ["finish"], range: { ...point, start: 30, end: 44 } }),
      call({ arguments: [null], range: { ...point, start: 50, end: 64 } }),
      call({ arguments: ["finish"], resolution: "macro", range: { ...point, start: 70, end: 84 } }),
    ];
    const relationships = findRelationships([imported, exported, callback, caller], calls, { [imported.id]: ["cb"] }, {}, [source]);
    const callbacks = relationships.filter((item) => item.kind === "callback-argument");
    expect(callbacks).toHaveLength(2);
    expect(callbacks.map((item) => item.range.start)).toEqual([10, 30]);
    expect(callbacks.every((item) => item.fromId === exported.id && item.toId === callback.id && item.callerId === caller.id && item.status === "candidate")).toBe(true);
    expect(findRelationships([imported, exported, callback, { ...callback, id: "c:4" }, caller], calls,
      { [imported.id]: ["cb"] }, {}, [source]).some((item) => item.kind === "callback-argument")).toBe(false);
  });

  test("foreign symbol linkage", () => {
    const imported = fact({ callbackParameters: ["cb"], range: { ...point, start: 1, end: 5 } });
    const caller = fact({ id: "c:caller", name: "caller", kind: "definition", range: { ...point, start: 10, end: 20 } });
    const callback = fact({ id: "c:3", name: "finish", symbol: null, kind: "definition", range: { ...point, start: 30, end: 35 } });
    const exported = fact({ id: "rust:2", language: "rust", kind: "definition", range: { ...point, start: 120, end: 130 } });
    const cRegion = { ...source, range: { ...point, start: 0, end: 100 } };
    const rustRegion: SourceRegion = { ...source, id: "embedded", language: "rust", context: "comment",
      status: "candidate", buildParticipation: "unconfirmed", range: { ...point, start: 100, end: 200 } };
    const values = findRelationships([imported, caller, callback, exported],
      [call({ arguments: ["finish"], range: { ...point, start: 12, end: 19 } })], { [imported.id]: ["cb"] }, {}, [cRegion, rustRegion]);
    expect(values).toContainEqual(expect.objectContaining({ kind: "symbol-match", fromId: imported.id, toId: exported.id }));
    expect(values).toContainEqual(expect.objectContaining({ kind: "direct-call", status: "candidate", fromId: caller.id,
      toId: exported.id, fromLanguage: "c", toLanguage: "rust", reason: expect.stringContaining("external symbol") }));
    expect(values).toContainEqual(expect.objectContaining({ kind: "callback-argument", fromId: exported.id, toId: callback.id,
      callerId: caller.id, reason: expect.stringContaining("unconfirmed") }));
    const conditional = findRelationships([imported, { ...caller, conditional: true }, exported], [call({ conditional: true })],
      {}, {}, [cRegion, rustRegion]).find((item) => item.kind === "direct-call")!;
    expect(conditional.reason).toContain("Conditional compilation");
    expect(conditional.reason).toContain("comment region");
    const separateCallback = { ...callback, range: { ...point, start: 220, end: 225 } };
    const otherRegion: SourceRegion = { ...cRegion, id: "other", range: { ...point, start: 200, end: 250 } };
    const separated = findRelationships([imported, caller, separateCallback, exported], [call({ arguments: ["finish"] })],
      { [imported.id]: ["cb"] }, {}, [cRegion, rustRegion, otherRegion]);
    expect(separated.some((item) => item.kind === "symbol-match")).toBe(true);
    expect(separated.some((item) => item.kind === "callback-argument")).toBe(false);
  });

  test("unresolved macro symbol matches", () => {
    const imported = fact({});
    const caller = fact({ id: "c:caller", name: "caller", kind: "definition" });
    const exported = fact({ id: "rust:2", language: "rust", kind: "definition" });
    const values = findRelationships([imported, caller, exported], [call({ resolution: "macro" })], {}, {}, [source]);
    expect(values).toContainEqual(expect.objectContaining({ kind: "symbol-match", fromId: imported.id, toId: exported.id }));
    expect(values).toContainEqual(expect.objectContaining({ kind: "unresolved-indirect", status: "unresolved", symbol: "bridge" }));
  });

  test("nested candidate separation", () => {
    const outer = { ...source, range: { ...point, start: 0, end: 300 } };
    const inner: SourceRegion = { ...source, id: "comment", context: "comment", status: "candidate",
      buildParticipation: "unconfirmed", range: { ...point, start: 100, end: 200 } };
    const caller = fact({ id: "c:caller", name: "caller", kind: "definition", range: { ...point, start: 10, end: 20 } });
    const embeddedCaller = fact({ id: "c:embedded", name: "embedded", kind: "definition", range: { ...point, start: 110, end: 120 } });
    const target = fact({ id: "c:target", name: "work", kind: "definition", range: { ...point, start: 130, end: 140 } });
    const values = findRelationships([caller, embeddedCaller, target], [
      call({ callee: "work", range: { ...point, start: 12, end: 18 } }),
      call({ callee: "work", callerId: embeddedCaller.id, range: { ...point, start: 112, end: 118 } }),
    ], {}, {}, [outer, inner]);
    expect(values).toContainEqual(expect.objectContaining({ callerId: caller.id, status: "unresolved", toId: null }));
    expect(values).toContainEqual(expect.objectContaining({ callerId: embeddedCaller.id, status: "candidate", toId: target.id,
      reason: expect.stringContaining("comment region") }));
  });

  test("out-of-region targets", () => {
    const caller = fact({ id: "c:caller", name: "caller", kind: "definition", range: { ...point, start: 1, end: 5 } });
    const target = fact({ id: "c:target", name: "work", kind: "definition", range: { ...point, start: 20, end: 25 } });
    const region = { ...source, range: { ...point, start: 0, end: 10 } };
    expect(findRelationships([caller, target], [call({ callee: "work" })], {}, {}, [region]))
      .toContainEqual(expect.objectContaining({ kind: "direct-call", status: "unresolved", toId: null }));
  });

  test("bounds emitted relationships", () => {
    const caller = fact({ id: "c:caller", name: "caller", kind: "definition" });
    const calls = Array.from({ length: 600 }, (_, index) => call({ callee: "missing", range: { ...point, start: index, end: index + 1 } }));
    expect(findRelationships([caller], calls, {}, {}, [source])).toHaveLength(512);
  });
});

describe("Text formatting, Bun version, and worker protocol", () => {
  test("truncates text safely at UTF-16 surrogate boundaries", () => {
    const limit = "a".repeat(512);
    expect(truncateText(limit, 512)).toBe(limit);
    expect(truncateText("a".repeat(514), 512)).toBe(`${"a".repeat(511)}…`);
    for (const point of [0x10000, 0x1f600, 0x10fc00]) {
      const text = `${"a".repeat(510)}${String.fromCodePoint(point)}z`;
      expect(truncateText(text, 512)).toBe(`${"a".repeat(510)}…`);
    }
  });

  test.each([
    ["1.4.4", true], ["1.4.5", true], ["1.4.6", true], ["1.4.50", true],
    ["1.4.9007199254740991", true], ["1.4.9007199254740992", false],
    ["1.4.3", false], ["1.5.0", false], ["2.4.5", false],
    ["1.4.5-canary", false], ["1.4.5+build", false], ["1.4.05", false],
    ["1.4", false], ["1.4.5.1", false], ["", false],
  ])("checks compatible Bun version %s", (version, expected) => {
    expect(compatibleBunVersion(version)).toBe(expected);
  });

  test("validates typed worker health and repair schemas", () => {
    const generation = "a".repeat(64);
    expect(WorkerHealthSchema.parse({ state: "ready", generation, issues: [], canRepair: false }).generation).toBe(generation);
    expect(WorkerHealthSchema.parse({ state: "changed", generation, issues: [{ code: "SOURCE_CHANGED", message: "Worker source changed." }], canRepair: true }).canRepair).toBe(true);
    expect(WorkerHealthSchema.parse({ state: "unavailable", generation, issues: [{ code: "CAPACITY_UNAVAILABLE", message: "Capacity lock is inaccessible." }], canRepair: false }).issues[0]?.code).toBe("CAPACITY_UNAVAILABLE");
    expect(WorkerHealthSchema.parse({ state: "unavailable", generation, issues: [{ code: "STORAGE_LIMIT", message: "Worker storage is full." }], canRepair: false }).issues[0]?.code).toBe("STORAGE_LIMIT");
    expect(WorkerHealthSchema.safeParse({ state: "ready", generation: "bad", issues: [], canRepair: false }).success).toBe(false);
    expect(WorkerHealthSchema.safeParse({ state: "changed", generation, issues: [{ code: "CUSTOM", message: "unknown" }], canRepair: true }).success).toBe(false);
    expect(WorkerHealthSchema.safeParse({ state: "ready", generation, issues: [], canRepair: false, command: "id" }).success).toBe(false);

    const job = { id: "0bcfbbca-0d8c-4acf-9e2f-1f8b52e0a62a", phase: "testing" as const, generation, error: null };
    expect(WorkerRepairSchema.parse(job)).toEqual(job);
    expect(WorkerHealthSchema.parse({ state: "repairing", generation, issues: [], canRepair: false, activeRepair: job }).activeRepair).toEqual(job);
    expect(WorkerRepairSchema.safeParse({ ...job, phase: "done" }).success).toBe(false);
    expect(WorkerRepairSchema.safeParse({ ...job, error: { code: "SELF_TEST_FAILED", message: "x".repeat(513) } }).success).toBe(false);
    expect(WorkerRepairSchema.safeParse({ ...job, path: "/tmp/x" }).success).toBe(false);
  });
});
