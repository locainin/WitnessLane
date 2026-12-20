// Interleaved mutex releases must preserve superseded owners while keeping incomplete releases out of ordering
import { inspectNativeObservations, type NativeLockMode, type NativeObservation } from "../../../../src/core/journal/records";

type Mode = "default_handoff" | "default_plain" | "errorcheck" | "recursive";
type Interleaving = "none" | "acq_match" | "acq_mismatch" | "acq_notoken" | "foreign_unlock";
type SecondRelease = "none" | "inflight" | "done";
type FirstEnd = "inflight" | "done" | "abandoned";

let mode: Mode = "default_handoff";
let nested = false;
let interleaving: Interleaving = "none";
let secondRelease: SecondRelease = "none";
let firstEnd: FirstEnd = "inflight";

export function chooseMode(next: "default_plain" | "errorcheck" | "recursive") {
  if (mode === "default_handoff" && !nested && interleaving === "none" && secondRelease === "none" && firstEnd === "inflight") {
    mode = next;
  }
}

export function chooseNested() {
  if (mode === "recursive" && !nested && (interleaving === "none" || interleaving === "foreign_unlock")) {
    nested = true;
  }
}

export function chooseInterleaving(next: "acq_match" | "acq_mismatch" | "acq_notoken" | "foreign_unlock") {
  if (interleaving !== "none" || secondRelease !== "none") return;
  if ((next === "acq_mismatch" || next === "acq_notoken") && mode !== "default_handoff") return;
  if (nested && next !== "foreign_unlock") return;
  interleaving = next;
}

export function chooseSecondRelease(next: "inflight" | "done") {
  if (secondRelease === "none" && (interleaving === "acq_match" || interleaving === "acq_mismatch" || interleaving === "acq_notoken")) {
    secondRelease = next;
  }
}

export function chooseFirstEnd(next: "done" | "abandoned") {
  if (firstEnd === "inflight") firstEnd = next;
}

const modeMap: Record<Mode, NativeLockMode> = {
  default_handoff: "pthread-default",
  default_plain: "pthread-default",
  errorcheck: "pthread-errorcheck",
  recursive: "pthread-recursive",
};

export function preservesSupersededOwnership() {
  const withToken = mode === "default_handoff";
  const lockMode = modeMap[mode];
  const common = { pid: "1", address: "4096", lockId: "1", size: "40", status: "0", site: "lock" };
  const seq = [0, 0, 0];
  const next = (tid: 1 | 2) => ({ ...common, tid: String(tid), seq: String(++seq[tid]!) });
  const rows: NativeObservation[] = [
    { ...next(1), kind: "lock-created", mode: lockMode, ...(withToken ? { handoff: "normal-private-v1" as const } : {}) },
    { ...next(1), kind: "lock-request" },
    { ...next(1), kind: "lock-acquired" },
  ];
  if (nested) {
    rows.push({ ...next(1), kind: "lock-request" }, { ...next(1), kind: "lock-acquired" });
  }

  if (interleaving === "foreign_unlock") {
    rows.push({ ...next(2), kind: "lock-release-start", ...(withToken ? { unowned: "1" as const } : {}) });
    if (firstEnd === "done") {
      rows.push({ ...next(2), kind: "lock-release-failed", status: "1" });
    } else if (firstEnd === "abandoned") {
      rows.push({ pid: "1", tid: "2", seq: String(++seq[2]!), status: "0", site: "lock",
        kind: "thread-function-return", threadToken: "0", targetTid: "0", parentTid: "0" });
    }
    const observed = inspectNativeObservations(rows);
    if (firstEnd === "done" && (mode === "default_handoff" || mode === "default_plain")) return observed === null;
    if (!observed) return false;
    const lock = observed.locks.get("1:1");
    if (!lock) return false;
    if (firstEnd === "done") {
      return lock.owner?.tid === 1 && lock.depth === (nested ? 2 : 1) && !observed.uncertainReleases.has("1:1");
    }
    return lock.owner === null && lock.depth === 0 && observed.uncertainReleases.has("1:1");
  }

  rows.push({ ...next(1), kind: "lock-release-start", ...(withToken ? { releaseToken: "1" } : {}) });

  const acquired = interleaving === "acq_match" || interleaving === "acq_mismatch" || interleaving === "acq_notoken";
  if (acquired) {
    const predecessor = withToken
      ? interleaving === "acq_match" ? { predecessorToken: "1" }
        : interleaving === "acq_mismatch" ? { predecessorToken: "2" } : {}
      : {};
    rows.push({ ...next(2), kind: "lock-request" }, { ...next(2), kind: "lock-acquired", ...predecessor });
    if (secondRelease !== "none") {
      rows.push({ ...next(2), kind: "lock-release-start", ...(withToken ? { releaseToken: "2" } : {}) });
      if (secondRelease === "done") {
        rows.push({ ...next(2), kind: "lock-released", ...(withToken ? { releaseToken: "2" } : {}) });
      }
    }
  }

  if (firstEnd === "done") {
    rows.push({ ...next(1), kind: "lock-released", ...(withToken ? { releaseToken: "1" } : {}) });
  } else if (firstEnd === "abandoned") {
    rows.push({ pid: "1", tid: "1", seq: String(++seq[1]!), status: "0", site: "lock",
      kind: "thread-function-return", threadToken: "0", targetTid: "0", parentTid: "0" });
  }

  const observed = inspectNativeObservations(rows);
  if (!observed) return false;
  const lock = observed.locks.get("1:1");
  if (!lock) return false;

  const expectUncertain = firstEnd !== "done" || secondRelease === "inflight";
  if (observed.uncertainReleases.has("1:1") !== expectUncertain) return false;

  if (!acquired) {
    const expectOwner = nested && firstEnd === "done" ? 1 : null;
    const expectDepth = expectOwner ? 1 : 0;
    return (lock.owner?.tid ?? null) === expectOwner && lock.depth === expectDepth;
  }

  if (secondRelease !== "none") return lock.owner === null && lock.depth === 0;

  const superseded = (withToken && interleaving === "acq_match") || mode === "errorcheck" || mode === "recursive";
  const ownerVisible = firstEnd === "done" || (firstEnd === "inflight" && superseded);
  return (lock.owner?.tid ?? null) === (ownerVisible ? 2 : null) && lock.depth === (ownerVisible ? 1 : 0);
}
