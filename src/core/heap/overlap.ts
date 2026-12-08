// Checks simultaneous allocation ranges only in complete abstract histories
// Treats release attempts as possible lifetime ends until their order is known

import type { HeapAllocation, HeapEvidence, HeapFreeAttempt, HeapFreeComplete } from "./evidence";
import { heapReaches, maximumHeapOrderingWork, type HeapOrder } from "./order";

interface Range { readonly allocation: HeapAllocation; readonly start: bigint; readonly end: bigint; group: number }
interface RetiredRange { readonly range: Range; readonly attemptId: string }
type Result = { readonly status: "valid" } | { readonly status: "invalid" } |
  { readonly status: "incomplete"; readonly generations: ReadonlySet<string>; readonly first: string;
    readonly reason: "exhausted" | "unresolved" };

export function checkHeapOverlap(input: HeapEvidence, order: HeapOrder, topological: readonly string[],
    completions: ReadonlyMap<string, HeapFreeComplete | null>): Result {
  const attempts = new Map<string, HeapFreeAttempt[]>();
  const failed = new Set<string>();
  let unknownRelease = false;
  for (const event of input.events) {
    if (event.kind !== "heapfreeattempt") continue;
    // Unknown pointer origins can hide a release of any retained generation
    if (event.heap.allocationId === null && event.heap.address !== "0" && !event.heap.provenance) unknownRelease = true;
    if (event.heap.allocationId === null) continue;
    const allocation = order.allocations.get(event.heap.allocationId);
    const completion = completions.get(event.id);
    // A verified failed realloc cannot have ended the original lifetime
    if (completion?.heap.released === false &&
        allocation?.heap.allocator === "c-malloc" && event.heap.allocator === "c-malloc" &&
        event.heap.address === allocation.heap.address && !event.heap.layout && !allocation.heap.layout &&
        event.segment === completion.segment) {
      failed.add(event.id);
      continue;
    }
    const entries = attempts.get(event.heap.allocationId) ?? [];
    entries.push(event);
    attempts.set(event.heap.allocationId, entries);
  }
  const ranges: Range[] = [...order.allocations.values()].flatMap((allocation) => {
    // Other allocator domains can be nested inside the same backing storage
    if (allocation.heap.allocator !== "c-malloc") return [];
    const start = BigInt(allocation.heap.address);
    const end = start + BigInt(allocation.heap.size);
    return start === end ? [] : [{ allocation, start, end, group: 0 }];
  });
  ranges.sort((first, second) => first.start < second.start ? -1 : first.start > second.start ? 1 : 0);
  const sizes: number[] = [];
  let group = -1;
  let furthest = 0n;
  // Separate ranges that can never share a byte before comparing lifetimes
  for (const range of ranges) {
    if (range.start >= furthest) { group++; furthest = range.end; }
    else if (range.end > furthest) furthest = range.end;
    range.group = group;
    sizes[group] = (sizes[group] ?? 0) + 1;
  }
  const relevant = ranges.filter((range) => sizes[range.group]! > 1);
  if (!relevant.length) return { status: "valid" };
  const byGeneration = new Map(relevant.map((range) => [range.allocation.heap.allocationId, range]));
  const groups = new Map<number, Range[]>();
  for (const range of relevant) {
    const members = groups.get(range.group) ?? [];
    members.push(range);
    groups.set(range.group, members);
  }
  const active = new Map<number, Set<Range>>();
  const retiredByChain = new Map<number, Map<string, RetiredRange[]>>();
  const uncertain = new Set<number>();
  const budget = { remaining: maximumHeapOrderingWork };
  const ordered = (before: string, after: string): boolean => heapReaches(order, before, after, budget);
  const survives = (range: Range, other: Range): boolean =>
    (attempts.get(range.allocation.heap.allocationId) ?? []).every((attempt) => ordered(other.allocation.id, attempt.id));
  const incomplete = (first: string, reason: "exhausted" | "unresolved", selected = relevant): Result =>
    ({ status: "incomplete", first, reason, generations: new Set(selected.map((range) => range.allocation.heap.allocationId)) });
  if (unknownRelease) return incomplete(relevant[0]!.allocation.id, "unresolved");
  const checkPair = (other: Range, current: Range): "ok" | "invalid" | "exhausted" => {
    const oldSurvives = survives(other, current);
    if (budget.remaining < 0) return "exhausted";
    if (!oldSurvives) { uncertain.add(current.group); return "ok"; }
    const allocationOrder = ordered(other.allocation.id, current.allocation.id);
    if (budget.remaining < 0) return "exhausted";
    // Unordered starts conflict only when both lifetimes outlast the other start
    const newSurvives = allocationOrder || survives(current, other);
    if (budget.remaining < 0) return "exhausted";
    if (newSurvives) return "invalid";
    uncertain.add(current.group);
    return "ok";
  };
  for (const id of topological) {
    const event = order.events.get(id)!;
    if (event.kind === "heapfreeattempt" && event.heap.allocationId !== null && !failed.has(event.id)) {
      // A release can take effect before its completion is recorded, but only orders later allocations that happen-after it
      const range = byGeneration.get(event.heap.allocationId);
      if (range) {
        active.get(range.group)?.delete(range);
        const chain = `${event.threadId}\0${event.segment}`;
        const chains = retiredByChain.get(range.group) ?? new Map<string, RetiredRange[]>();
        const entries = chains.get(chain) ?? [];
        entries.push({ range, attemptId: event.id });
        chains.set(chain, entries);
        retiredByChain.set(range.group, chains);
      }
    } else if (event.kind === "heapallocate") {
      const current = byGeneration.get(event.heap.allocationId);
      if (!current) continue;
      const prior = active.get(current.group) ?? new Set<Range>();
      for (const other of prior) {
        if (--budget.remaining < 0) return incomplete(event.id, "exhausted");
        if (other.start >= current.end || current.start >= other.end) continue;
        const verdict = checkPair(other, current);
        if (verdict === "exhausted") return incomplete(event.id, "exhausted");
        if (verdict === "invalid") return { status: "invalid" };
      }
      // Also check allocations retired on other chains whose release is not proven happens-before this allocation
      const currentChain = `${event.threadId}\0${event.segment}`;
      const retiredChains = retiredByChain.get(current.group);
      if (retiredChains) {
        for (const [chain, entries] of retiredChains) {
          if (chain === currentChain) continue;
          for (let index = entries.length - 1; index >= 0; index--) {
            const retired = entries[index]!;
            if (--budget.remaining < 0) return incomplete(event.id, "exhausted");
            if (ordered(retired.attemptId, current.allocation.id)) break;
            if (budget.remaining < 0) return incomplete(event.id, "exhausted");
            if (retired.range.start >= current.end || current.start >= retired.range.end) continue;
            // Only serialized if some release attempt of either generation precedes the other's allocation
            const serialized = (attempts.get(retired.range.allocation.heap.allocationId) ?? [])
              .some((attempt) => ordered(attempt.id, current.allocation.id)) ||
              (attempts.get(current.allocation.heap.allocationId) ?? [])
                .some((attempt) => ordered(attempt.id, retired.range.allocation.id));
            if (budget.remaining < 0) return incomplete(event.id, "exhausted");
            if (serialized) continue;
            const verdict = checkPair(retired.range, current);
            if (verdict === "exhausted") return incomplete(event.id, "exhausted");
            if (verdict === "invalid") return { status: "invalid" };
          }
        }
      }
      prior.add(current);
      active.set(current.group, prior);
    }
  }
  if (!uncertain.size) return { status: "valid" };
  for (const number of uncertain) {
    const members = groups.get(number)!;
    const successors = new Map<Range, Set<Range>>();
    const incoming = new Map(members.map((range) => [range, 0]));
    const add = (before: Range, after: Range): void => {
      const edges = successors.get(before) ?? new Set<Range>();
      if (edges.has(after)) return;
      edges.add(after);
      successors.set(before, edges);
      incoming.set(after, incoming.get(after)! + 1);
    };
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) {
      const first = members[i]!;
      const second = members[j]!;
      if (second.start >= first.end) break;
      if (--budget.remaining < 0) return incomplete(first.allocation.id, "exhausted");
      const firstSurvives = survives(first, second);
      if (budget.remaining < 0) return incomplete(first.allocation.id, "exhausted");
      const secondSurvives = survives(second, first);
      if (budget.remaining < 0) return incomplete(first.allocation.id, "exhausted");
      if (firstSurvives && secondSurvives) return { status: "invalid" };
      // If the first cannot end before the second starts, their serial order is fixed
      if (firstSurvives) add(second, first);
      if (secondSurvives) add(first, second);
    }
    const queue = [...incoming].flatMap(([range, count]) => count === 0 ? [range] : []);
    for (let cursor = 0; cursor < queue.length; cursor++) {
      for (const next of successors.get(queue[cursor]!) ?? []) {
        const count = incoming.get(next)! - 1;
        incoming.set(next, count);
        if (count === 0) queue.push(next);
      }
    }
    if (queue.length !== members.length) return { status: "invalid" };
  }
  const unresolved = relevant.filter((range) => uncertain.has(range.group));
  return incomplete(unresolved[0]!.allocation.id, "unresolved", unresolved);
}
