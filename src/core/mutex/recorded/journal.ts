// Evaluates a retained mutex journal before process authority is established

import { pthreadMutexCustodyFailures } from "../native/custody";
import { analyzeMutexJournal } from "../native/misuse";
import type { NativeJournal } from "../../journal/records";
import type { NativeRecordingBundle } from "../../recording/native";
import { pthreadCoverage } from "../../coverage/pthread";
import type { ValidatedTrace } from "../../trace";

export function recordedMutexJournalAnalysis(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  decoded: NativeJournal | undefined) {
  const pthread = pthreadCoverage(trace, evidence, decoded);
  const hasWrapMutex = !!evidence?.compilerObserver && trace.bundle.siteMap.some((site) => site.id === "wl-wrap-mutex-unlock");
  const closedUnlocks = new Set(evidence?.compilerObserver
    ? [...pthread.sites].filter(([, site]) => site.closedUnlockSite !== undefined ||
        ((site.peerClosedSite || hasWrapMutex) && site.operation === "pthread_mutex_unlock")).map(([id]) => id) : []);
  const closedLifetimes = new Set(evidence?.compilerObserver
    ? [...pthread.sites].filter(([, site]) => hasWrapMutex || site.closedLockSite || site.closedUnlockSite || site.closedDestroySite || site.peerClosedSite).map(([id]) => id) : []);
  if (hasWrapMutex) {
    closedUnlocks.add("wl-wrap-mutex-unlock");
    for (const id of ["wl-wrap-mutex-init", "wl-wrap-mutex-lock", "wl-wrap-mutex-trylock", "wl-wrap-mutex-unlock", "wl-wrap-mutex-destroy"]) {
      closedLifetimes.add(id);
    }
  }
  const failures = pthreadMutexCustodyFailures(decoded?.records ?? [], evidence);
  const mutex = decoded ? analyzeMutexJournal(decoded, { pid: trace.bundle.process.nativeId, closedUnlocks, closedLifetimes }) : null;
  const unqualified = new Set(failures.keys());
  const findings = mutex?.findings.filter((item) =>
    (item.subtype !== "operation-after-destroy" && item.subtype !== "unowned-unlock-attempt") ||
    (item.subtype === "operation-after-destroy" && item.statusCode === "22") ||
    !unqualified.has(`${item.pid}:${item.lockId}`)) ?? [];
  return { pthread, failures, mutex, findings, withheld: (mutex?.findings.length ?? 0) - findings.length };
}
