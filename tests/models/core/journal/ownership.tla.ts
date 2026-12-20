// Exhaust short two-thread histories of try-locks and unlocks on one pthread mutex
import { inspectNativeObservations, type NativeObservation } from "../../../../src/core/journal/records";

let operations = "";
let recursive = false;

export function chooseRecursive() { if (!operations) recursive = true; }
export function step(op: "a" | "b" | "A" | "B") {
  if (operations.length < 4) operations += op;
}

export function matchesOwner() {
  const common = { pid: "1", address: "4096", lockId: "1", size: "40", status: "0", site: "lock" };
  const rows: NativeObservation[] = [{ ...common, tid: "1", seq: "1", kind: "lock-created",
    mode: recursive ? "pthread-recursive" : "pthread-errorcheck" }];
  const seq = [0, 1, 0];
  // Lowercase requests a try-lock and uppercase releases on the corresponding thread
  const stack: number[] = [];
  for (const op of operations) {
    const tid = op.toLowerCase() === "a" ? 1 : 2;
    const row = () => ({ ...common, tid: String(tid), seq: String(++seq[tid]!) });
    if (op === op.toLowerCase()) {
      rows.push({ ...row(), kind: "lock-try-request" });
      if (stack.length === 0 || (recursive && stack.at(-1) === tid)) {
        stack.push(tid);
        rows.push({ ...row(), kind: "lock-acquired" });
      } else rows.push({ ...row(), kind: "lock-failed", status: "16" });
    } else {
      rows.push({ ...row(), kind: "lock-release-start" });
      if (stack.at(-1) === tid) {
        stack.pop();
        rows.push({ ...row(), kind: "lock-released" });
      } else rows.push({ ...row(), kind: "lock-release-failed", status: "1" });
    }
  }
  const observed = inspectNativeObservations(rows);
  const lock = observed?.locks.get("1:1");
  return lock !== undefined && lock.depth === stack.length && lock.owner?.tid === stack.at(-1) &&
    observed?.uncertainReleases.size === 0;
}
