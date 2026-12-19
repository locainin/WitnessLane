import { expect, test } from "bun:test";
import { clockPrecedes } from "../../../src/core/race/native/coherence";
import { addEdge, computeClocks } from "../../../src/core/race/recorded/runtime/clock-graph";
import { syncHandoffs, type SyncStep } from "../../../src/core/race/recorded/runtime/sync-history";

function step(operation: SyncStep["operation"], id: string, thread: string, address = "8"): SyncStep {
  return { operation, id, thread, address, language: "c" };
}

test("Readers can overlap and a writer must follow both releases", () => {
  const steps = [step("read", "a", "1"), step("read", "b", "2"), step("unlock", "c", "2"),
    step("unlock-end", "d", "2"), step("unlock", "e", "1"), step("write", "f", "3"),
    step("unlock-end", "g", "1"), step("unlock", "h", "3"), step("unlock-end", "i", "3"),
    step("read", "j", "4"), step("unlock", "k", "4"), step("unlock-end", "l", "4")];
  expect(syncHandoffs(steps)).toEqual([["c", "f"], ["e", "f"], ["h", "j"]]);
  // The apparent handoff is invalid if the earlier unlock failed
  expect(syncHandoffs(steps.filter(({ id }) => id !== "g"))).toEqual([]);
  expect(syncHandoffs(steps.map((s) => s.id === "e" ? { ...s, thread: "9" } : s))).toEqual([]);
});

test("Once publishes only from a completed callback to successful calls on that control", () => {
  const init = step("publish", "init", "1");
  const first = step("once", "first", "2");
  const owner = step("once", "owner", "1");
  const other = step("once", "other", "3", "48");
  expect(syncHandoffs([init, first, other, owner])).toEqual([["init", "first"]]);
  expect(syncHandoffs([first, init, owner])).toEqual([]);
  expect(syncHandoffs([init, first, step("publish", "again", "2"), owner])).toEqual([]);
  expect(syncHandoffs([init, first])).toEqual([]);
});

test("Separate locks do not order accesses and shared readers never hand off to each other", () => {
  const access = (mode: "write" | "read", thread: string, address: string) => [
    step(mode, "take" + thread, thread, address), step("unlock", "drop" + thread, thread, address),
    step("unlock-end", "end" + thread, thread, address),
  ];
  expect(syncHandoffs([...access("write", "1", "8"), ...access("read", "2", "16")])).toEqual([]);
  expect(syncHandoffs([...access("read", "1", "8"), ...access("read", "2", "8")])).toEqual([]);
  const rust = [...access("write", "1", "8"), ...access("read", "2", "8")]
    .filter(s => s.operation !== "unlock-end").map(s => ({ ...s, language: "rust" as const }));
  expect(syncHandoffs(rust)).toEqual([]);
});

test("A scoped write orders the guarded read but leaves later unrelated work unordered", () => {
  const scope = [
    step("borrow-begin", "begin", "1"), step("write", "take", "1"), step("unlock", "drop", "1"),
    step("read", "sample", "2"), step("unlock", "release", "2"), step("borrow-end", "end", "1"),
  ].map(s => ({ ...s, language: "rust" as const }));
  const nodes = new Map(scope.map(s => [s.id, { thread: s.thread }]));
  nodes.set("later", { thread: "1" });
  const threads = new Map([["1", 0], ["2", 1]]);
  const edges = new Map<string, Set<string>>();
  for (const chain of [["begin", "take", "drop", "later", "end"], ["begin", "sample", "release"]]) {
    for (let i = 1; i < chain.length; i++) addEdge(edges, chain[i - 1]!, chain[i]!);
  }
  // A missing join cannot prove a shared lifetime
  expect(syncHandoffs(scope, computeClocks(nodes, threads, edges)!)).toEqual([]);
  addEdge(edges, "release", "end");
  const links = syncHandoffs(scope, computeClocks(nodes, threads, edges)!);
  expect(links).toEqual([["drop", "sample"]]);
  for (const [from, to] of links) addEdge(edges, from, to);
  const clocks = computeClocks(nodes, threads, edges)!;
  expect(clockPrecedes(clocks.get("take")!, clocks.get("sample")!)).toBe(true);
  expect(clockPrecedes(clocks.get("later")!, clocks.get("sample")!)).toBe(false);
  expect(clockPrecedes(clocks.get("sample")!, clocks.get("later")!)).toBe(false);
});
