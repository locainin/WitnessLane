// Rwlock transfers and pthread_once publications must emit exact edges and fail closed on invalid histories
import { z } from "zod";
import type { EventClock } from "../../../../src/core/race/native/coherence";
import { syncHandoffs, type SyncStep } from "../../../../src/core/race/recorded/runtime/sync-history";

export const syncHistory = z.strictObject({
  kind: z.enum(["c_rwlock", "rust_rwlock", "c_once"]),
  first: z.enum(["write", "two_reads", "read_unbalanced", "double_read", "foreign_unlock", "publish"]),
  second: z.enum(["none", "write", "two_reads", "overlap_writer"]),
  variant: z.enum([
    "immediate", "interleaved", "missing_end", "reenter_pending", "failed_zero",
    "valid", "before_begin", "after_end", "wrong_owner", "reused_scope",
    "owner_first", "other_first", "missing_owner", "once_before_publish", "duplicate_publish",
  ]),
});

const ADDR = "4096";

function edgeSet(edges: readonly [string, string][]): string[] {
  return [...new Set(edges.map(([a, b]) => `${a}->${b}`))].sort();
}

function sameEdges(actual: readonly [string, string][], expected: readonly [string, string][]): boolean {
  const a = edgeSet(actual);
  const e = edgeSet(expected);
  return actual.length === a.length && a.length === e.length && a.every((item, i) => item === e[i]);
}

function checkOnce(variant: z.infer<typeof syncHistory>["variant"]): boolean {
  const step = (id: string, thread: string, operation: SyncStep["operation"], address = ADDR): SyncStep =>
    ({ id, thread, address, language: "c", operation });
  let steps: SyncStep[] = [];
  let expected: [string, string][] = [];
  if (variant === "owner_first") {
    steps = [step("p", "a", "publish"), step("oa", "a", "once"), step("ob", "b", "once"), step("oc", "c", "once")];
    expected = [["p", "ob"], ["p", "oc"]];
  } else if (variant === "other_first") {
    steps = [step("p", "a", "publish"), step("ob", "b", "once"), step("oa", "a", "once")];
    expected = [["p", "ob"]];
  } else if (variant === "missing_owner") {
    steps = [step("p", "a", "publish"), step("ob", "b", "once")];
  } else if (variant === "once_before_publish") {
    steps = [step("ob", "b", "once"), step("p", "a", "publish"), step("oa", "a", "once")];
  } else if (variant === "duplicate_publish") {
    steps = [step("p1", "a", "publish"), step("p2", "b", "publish"), step("oa", "a", "once"), step("ob", "b", "once")];
  } else if (variant === "failed_zero") {
    steps = [step("p", "a", "publish"), step("ob", "b", "once", "0"), step("oa", "a", "once"), step("oc", "c", "once")];
    expected = [["p", "oc"]];
  } else return false;
  return sameEdges(syncHandoffs(steps), expected);
}

function checkCRwlock(
  first: z.infer<typeof syncHistory>["first"],
  second: z.infer<typeof syncHistory>["second"],
  variant: z.infer<typeof syncHistory>["variant"],
): boolean {
  const step = (id: string, thread: string, operation: SyncStep["operation"], address = ADDR): SyncStep =>
    ({ id, thread, address, language: "c", operation });
  if (first === "read_unbalanced") {
    return syncHandoffs([step("r1", "a", "read")]).length === 0;
  }
  if (first === "double_read") {
    return syncHandoffs([
      step("r1", "a", "read"), step("r2", "a", "read"), step("u1", "a", "unlock"), step("ue1", "a", "unlock-end"),
    ]).length === 0;
  }
  if (first === "foreign_unlock") {
    return syncHandoffs([
      step("w1", "a", "write"), step("u1", "b", "unlock"), step("ue1", "b", "unlock-end"),
    ]).length === 0;
  }

  const steps: SyncStep[] = [];
  const deferredEnds: SyncStep[] = [];
  const expected: [string, string][] = [];

  if (second === "overlap_writer") {
    // Thread c attempts a write while first-phase owners still hold the rwlock
    if (first === "write") {
      steps.push(step("w1", "a", "write"), step("w2", "c", "write"), step("u1", "a", "unlock"), step("ue1", "a", "unlock-end"));
    } else {
      steps.push(step("r1", "a", "read"), step("r2", "b", "read"), step("w2", "c", "write"),
        step("u1", "a", "unlock"), step("ue1", "a", "unlock-end"), step("u2", "b", "unlock"), step("ue2", "b", "unlock-end"));
    }
    return syncHandoffs(steps).length === 0;
  }

  const deferFirstEnds = variant === "interleaved" || variant === "missing_end" || variant === "reenter_pending";
  if (first === "write") {
    steps.push(step("w1", "a", "write"), step("u1", "a", "unlock"));
    const end = step("ue1", "a", "unlock-end", variant === "missing_end" ? "0" : ADDR);
    if (deferFirstEnds) deferredEnds.push(end);
    else steps.push(end);
  } else {
    steps.push(step("r1", "a", "read"), step("r2", "b", "read"), step("u1", "a", "unlock"), step("u2", "b", "unlock"));
    const end1 = step("ue1", "a", "unlock-end", variant === "missing_end" ? "0" : ADDR);
    const end2 = step("ue2", "b", "unlock-end");
    if (deferFirstEnds) deferredEnds.push(end1, end2);
    else steps.push(end1, end2);
  }

  if (variant === "failed_zero") {
    // A failed call reports address "0" and must neither add edges nor break the valid history
    steps.push(step("fail", "c", "write", "0"));
  }

  if (second === "write") {
    const actor = variant === "reenter_pending" ? "a" : "c";
    steps.push(step("w2", actor, "write"), step("u3", actor, "unlock"), step("ue3", actor, "unlock-end"));
    if (first === "write") expected.push(["u1", "w2"]);
    else expected.push(["u1", "w2"], ["u2", "w2"]);
  } else if (second === "two_reads") {
    const reader1 = variant === "reenter_pending" ? "a" : "c";
    const reader2 = variant === "reenter_pending" ? "c" : "d";
    steps.push(
      step("r3", reader1, "read"), step("r4", reader2, "read"),
      step("u3", reader1, "unlock"), step("ue3", reader1, "unlock-end"),
      step("u4", reader2, "unlock"), step("ue4", reader2, "unlock-end"),
    );
    // Concurrent readers inherit the prior writer unlock, never prior readers or each other
    if (first === "write") expected.push(["u1", "r3"], ["u1", "r4"]);
  }

  steps.push(...deferredEnds);

  const actual = syncHandoffs(steps);
  if (variant === "missing_end" || variant === "reenter_pending") {
    return actual.length === 0;
  }
  return sameEdges(actual, expected);
}

function checkRustRwlock(
  first: z.infer<typeof syncHistory>["first"],
  second: z.infer<typeof syncHistory>["second"],
  variant: z.infer<typeof syncHistory>["variant"],
): boolean {
  const step = (id: string, thread: string, operation: SyncStep["operation"]): SyncStep =>
    ({ id, thread, address: ADDR, language: "rust", operation });
  const clock = (thread: number, c0: number, c1: number, c2: number): EventClock => ({ thread, counters: new Uint32Array([c0, c1, c2]) });

  const steps: SyncStep[] = [step("bb", "a", "borrow-begin")];
  const clocks = new Map<string, EventClock>([
    ["bb", clock(0, 2, 0, 0)],
    ["be", clock(0, 10, 10, 10)],
  ]);

  const expected: [string, string][] = [];
  if (first === "write") {
    steps.push(step("w1", "a", "write"), step("u1", "a", "unlock"));
    clocks.set("w1", clock(0, 3, 0, 0));
    clocks.set("u1", clock(0, 4, 0, 0));
  } else {
    steps.push(step("r1", "a", "read"), step("r2", "b", "read"), step("u1", "a", "unlock"), step("u2", "b", "unlock"));
    clocks.set("r1", clock(0, 3, 0, 0));
    clocks.set("r2", clock(1, 2, 1, 0));
    clocks.set("u1", clock(0, 4, 0, 0));
    clocks.set("u2", clock(1, 2, 2, 0));
  }

  if (variant === "reused_scope") {
    // A second borrow at the same address must fail closed rather than span both scopes
    steps.push(step("be_mid", "a", "borrow-end"), step("bb_mid", "a", "borrow-begin"));
    clocks.set("be_mid", clock(0, 5, 5, 0));
    clocks.set("bb_mid", clock(0, 6, 5, 0));
  }

  if (second === "write") {
    steps.push(step("w2", "c", "write"), step("u3", "c", "unlock"));
    clocks.set("w2", variant === "before_begin" ? clock(2, 1, 0, 1) : clock(2, 2, 0, 1));
    clocks.set("u3", variant === "after_end" ? clock(2, 2, 0, 11) : clock(2, 2, 0, 2));
    if (first === "write") expected.push(["u1", "w2"]);
    else expected.push(["u1", "w2"], ["u2", "w2"]);
  } else {
    steps.push(step("r3", "b", "read"), step("r4", "c", "read"), step("u3", "b", "unlock"), step("u4", "c", "unlock"));
    clocks.set("r3", variant === "before_begin" ? clock(1, 1, 3, 0) : clock(1, 2, 3, 0));
    clocks.set("r4", clock(2, 2, 0, 1));
    clocks.set("u3", clock(1, 2, 4, 0));
    clocks.set("u4", variant === "after_end" ? clock(2, 2, 0, 11) : clock(2, 2, 0, 2));
    if (first === "write") expected.push(["u1", "r3"], ["u1", "r4"]);
  }

  steps.push(step("be", variant === "wrong_owner" ? "b" : "a", "borrow-end"));
  const actual = syncHandoffs(steps, clocks);
  if (variant !== "valid") return actual.length === 0;
  return sameEdges(actual, expected);
}

export function checkSyncHistory({ kind, first, second, variant }: z.infer<typeof syncHistory>) {
  if (kind === "c_once") return checkOnce(variant);
  if (kind === "c_rwlock") return checkCRwlock(first, second, variant);
  return checkRustRwlock(first, second, variant);
}
