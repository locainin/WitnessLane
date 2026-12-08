// Relates compiled pthread sites to retained native journal records
// Keeps unsupported and unobserved calls separate from executed operations
// Retains the source site used for each unsupported compiler call

import { compilerSiteId, compilerSkippedSiteId, isPthreadOperation, type CompilerSite } from "../capture/compiler-inventory";
import type { NativeRecordingBundle } from "../recording/native";
import { isLockAttempt, type NativeJournal, type NativeObservation } from "../journal/records";
import type { ValidatedTrace } from "../trace";

type PthreadSite = Extract<CompilerSite, { kind: "pthread" }>;
const accepted: Record<PthreadSite["operation"], readonly NativeObservation["kind"][]> = {
  pthread_mutex_init: ["lock-created"],
  pthread_mutex_lock: ["lock-created", "lock-request", "lock-acquired", "lock-failed"],
  pthread_mutex_trylock: ["lock-created", "lock-try-request", "lock-acquired", "lock-failed"],
  pthread_mutex_unlock: ["lock-created", "lock-release-start", "lock-released", "lock-release-failed"],
  pthread_mutex_destroy: ["lock-created", "lock-destroyed", "lock-destroy-failed"],
};

export function matchesPthreadRecord(site: PthreadSite, record: NativeObservation, allowWrappedUnlock = false): boolean {
  return accepted[site.operation].includes(record.kind) &&
    (record.kind !== "lock-release-start" || record.unowned === undefined ||
      site.closedUnlockSite !== undefined ||
      ((site.peerClosedSite === true || allowWrappedUnlock) && site.operation === "pthread_mutex_unlock"));
}

export function pthreadCoverage(trace: ValidatedTrace, evidence: NativeRecordingBundle | undefined,
  decoded: NativeJournal | undefined) {
  const inventory = evidence?.compilerInventory;
  const sites = new Map(inventory?.sites.filter((site): site is PthreadSite => site.kind === "pthread")
    .map((site) => [compilerSiteId(site), site]));
  const skipped = (inventory?.skipped ?? []).flatMap((site, index) => isPthreadOperation(site.operation)
    ? [{ ...site, siteId: compilerSkippedSiteId(site, index) }] : []);
  const observed = new Set<string>();
  const counts = new Map<string, { attempts: number; results: number }>();
  const allowWrappedUnlock = trace.bundle.siteMap.some((site) => site.id === "wl-wrap-mutex-unlock");
  if (decoded && decoded.status !== "invalid") {
    for (const record of decoded.records) {
      const site = sites.get(record.site);
      if (!site || record.pid !== trace.bundle.process.nativeId || !matchesPthreadRecord(site, record, allowWrappedUnlock)) continue;
      observed.add(record.site);
      const total = counts.get(record.site) ?? { attempts: 0, results: 0 };
      if (isLockAttempt(record.kind) || record.kind === "lock-release-start") total.attempts++;
      else if (record.kind !== "lock-created" || site.operation === "pthread_mutex_init") total.results++;
      counts.set(record.site, total);
    }
  }
  return { sites, skipped, observed, counts, journal: !decoded ? "unavailable" : decoded.status } as const;
}
