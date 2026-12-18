// Both writes on the same side of a barrier conflict, opposite sides must be ordered
import { z } from "zod";
import { analyzeNativeRaces } from "../../../../src/core/race/native/analyze";
import type { NativeAccess, NativeRaceEvent } from "../../../../src/core/race/native/model";

export const evidence = z.strictObject({
  beforeA: z.boolean(), beforeB: z.boolean(), barrier: z.boolean(), memory: z.boolean(),
  synchronization: z.boolean(), storage: z.boolean(), threads: z.boolean(), atomics: z.boolean(),
});

export function checkEvidence({ beforeA, beforeB, barrier, ...coverage }: z.infer<typeof evidence>) {
  const events: NativeRaceEvent[] = [];
  for (const thread of ["a", "b"]) {
    let seq = 0;
    const head = (id: string) => ({ id: thread + id, thread, sequence: String(++seq) });
    events.push({ kind: "thread-start", ...head("start") });
    if (thread === "a") events.push({ kind: "thread-create", ...head("create"), target: "b", success: true });
    const write = (): NativeAccess => ({ ...head("write"), kind: "access", address: "100", width: 4, storage: "shared",
      mode: "write", atomicity: "non-atomic", order: null, readFrom: null, site: thread });
    const before = thread === "a" ? beforeA : beforeB;
    if (before) events.push(write());
    const round = { barrier: "gate", generation: "1" };
    events.push({ ...head("arrive"), kind: "barrier-arrive", ...round, participants: 2 });
    // Omit the second departure independently of the recorder's coverage claims
    if (barrier || thread === "a") events.push({ ...head("leave"), kind: "barrier-leave", ...round, success: true });
    if (!before) events.push(write());
    events.push({ kind: "thread-end", ...head("end") });
  }
  const result = analyzeNativeRaces({ runId: "run", processInstance: "process", rootThread: "a", coverage, events });
  if (!barrier || !Object.values(coverage).every(Boolean)) return result.status === "incomplete" && !result.findings.length;
  if (result.evaluatedPairs !== 1) return false;
  return beforeA === beforeB ? result.status === "findings" && result.findings.length === 1 : result.status === "no-witness";
}
