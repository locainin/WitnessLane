// Past A-B and B-A acquisitions can precede a genuine cycle or a harmless open chain
import { z } from "zod";
import { nativeHistory } from "../../../../src/core/journal/history";
import { analyzeNativeWaitCycles, hasNativeCycle } from "../../../../src/core/wait/native/analysis";
import { nativeWaitFixture, nativeWaitSites } from "../../../fixtures/core/waits";

const requestKind = z.enum(["idle", "blocking", "try", "failed"]);
export const deadlock = z.strictObject({
  history: z.boolean(), left: requestKind, right: requestKind, changedWord: z.boolean(), resumed: z.boolean(),
});

export function checkDeadlock({ history, left, right, changedWord, resumed }: z.infer<typeof deadlock>) {
  const sample = nativeWaitFixture();
  const journal: object[] = [];
  const workers = [left, right].map((request, index) => {
    const tid = String(101 + index);
    let sequence = 0;
    const row = () => ({ pid: "100", tid, status: "0", seq: String(++sequence) });
    const own = index + 1;
    const other = 3 - own;
    function emit(lock: number, kind: string, status = "0") {
      const site = (lock === own ? "lock-" : "wait-") + (lock === 1 ? "a" : "b");
      journal.push({ ...row(), site, lockId: String(lock), address: String(4096 * lock), size: "40", kind, status,
        ...(kind === "lock-created" ? { mode: lock === 1 ? "pthread-default" : "rust-std-mutex" } : {}) });
    }
    function acquire(lock: number) {
      emit(lock, "lock-request");
      emit(lock, "lock-acquired");
    }
    journal.push({ ...row(), site: "lock-a", kind: "thread-start", threadToken: tid, targetTid: tid, parentTid: "100" });
    emit(own, "lock-created");
    return { request, own, other, emit, acquire };
  });
  // Both threads are alive but finish their earlier critical sections one at a time
  if (history) {
    for (const { own, other, acquire, emit } of workers) {
      acquire(own);
      acquire(other);
      for (const lock of [other, own]) {
        emit(lock, "lock-release-start");
        emit(lock, "lock-released");
      }
    }
  }
  for (const worker of workers) worker.acquire(worker.own);
  for (const { request, emit, other } of workers) {
    if (request === "idle") continue;
    emit(other, request === "blocking" ? "lock-request" : "lock-try-request");
    if (request === "failed") emit(other, "lock-failed", "16");
  }
  sample.probes = journal.map(row => JSON.stringify(row)).join("\n") + "\n";
  if (changedWord) sample.futexWords[0]!.word = 0;
  if (resumed) sample.snapshot.tasks[2]!.syscall = "running";
  // Independently check the order warning, sampling trigger and stopped-state witness
  if (nativeHistory(sample.probes, nativeWaitSites)?.orders.length !== Number(history)) return false;
  const pending = left === "blocking" && right === "blocking";
  if (hasNativeCycle(sample.probes, nativeWaitSites) !== pending) return false;
  const cycles = analyzeNativeWaitCycles(sample, nativeWaitSites);
  if (!pending || changedWord || resumed) return cycles.length === 0;
  const edges = cycles[0]?.edges;
  return cycles.length === 1 && edges?.length === 2 &&
    edges.some(edge => edge.waiterTid === 101 && edge.ownerTid === 102 && edge.lockId === "2") &&
    edges.some(edge => edge.waiterTid === 102 && edge.ownerTid === 101 && edge.lockId === "1");
}
