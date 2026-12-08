// Identifies pthread mutex lifetimes without compiler custody evidence
// Binds Rust proofs to recorded mutex instances and observed operations
// Keeps existing C and standard Rust mutex qualifications

import { compilerSiteId, RUST_PTHREAD_CUSTODY_PROFILE } from "../../capture/compiler-inventory";
import type { NativeRecordingBundle } from "../../recording/native";
import { parseNativeWaitReportCycles, type NativeWaitCycle } from "../../wait/native/analysis";
import { decodeNativeChannel, decodeNativeJournal, type NativeObservation } from "../../journal/records";
import { matchesPthreadRecord } from "../../coverage/pthread";
import { assessProcessBoundaryCoverage } from "../../coverage/process-boundary";
import type { ValidatedTrace } from "../../trace";
import { parseUnambiguousJson } from "../../recording/input";

export type MutexCustodyEvidence = Pick<NativeRecordingBundle, "compilerObserver" | "compilerInventory"> &
  Partial<Pick<NativeRecordingBundle, "timeline">>;

export type MutexCustodyFailure = { reason: "missing-custody-proof" | "operation-mismatch" | "destruction-failed"; site: string };

function custodyState(evidence?: MutexCustodyEvidence) {
  const locks = new Map<string, { address: string; size: string }>();
  const failures = new Map<string, MutexCustodyFailure>();
  const closedCreations = new Set(evidence?.compilerObserver ? evidence.compilerInventory?.sites.flatMap((site) =>
    site.kind === "pthread" && (site.closedInitSite || site.closedLockSite || site.closedUnlockSite || site.closedDestroySite || site.peerClosedSite) ? [compilerSiteId(site)] : []) ?? [] : []);
  const profile = evidence?.compilerInventory?.rustPthreadCustodyProfile;
  const rustSites = new Map(evidence?.compilerObserver && profile?.compiler === RUST_PTHREAD_CUSTODY_PROFILE.compiler &&
    profile.proof === RUST_PTHREAD_CUSTODY_PROFILE.proof ? evidence.compilerInventory?.sites.flatMap((site) =>
    site.kind === "pthread" && site.language === "rust" && site.abi === "c" && site.rustPthreadCustody !== undefined
      ? [[compilerSiteId(site), site] as const] : []) ?? [] : []);
  const rustLocks = new Map<string, { address: string; size: string; group: number; valid: boolean }>();
  const closedUnlocks = new Set(evidence?.compilerObserver ? evidence.compilerInventory?.sites.flatMap((site) =>
    site.kind === "pthread" && (site.closedUnlockSite || (site.peerClosedSite && site.operation === "pthread_mutex_unlock")) ? [compilerSiteId(site)] : []) ?? [] : []);
  const hasWrapMutex = !!evidence?.compilerObserver &&
    !!evidence.timeline?.siteMap.some((site) => site.id === "wl-wrap-mutex-lock");
  const register = (item: NativeObservation): void => {
    if (item.kind !== "lock-created" || item.mode === "rust-std-mutex" || closedCreations.has(item.site)) return;
    // Process-wide link-time pthread interposition observes every pthread_mutex_* call in the process;
    // trust any private creation with verified libc handoff or wrapped site without requiring a static allow-list.
    if (hasWrapMutex && item.mode !== "pthread-unknown" &&
        (item.site.startsWith("wl-wrap-mutex-") || item.site.startsWith("g-c-pthread-") || item.site.startsWith("g-r-pthread-") ||
         item.site.startsWith("c-lock-"))) {
      return;
    }
    const key = `${item.pid}:${item.lockId}`;
    locks.set(key, { address: item.address, size: item.size });
    failures.set(key, { reason: "missing-custody-proof", site: item.site });
    const site = rustSites.get(item.site);
    // A Rust proof starts only with the observed successful private initialization
    if (site?.operation === "pthread_mutex_init" && site.rustPthreadCustody !== undefined && item.status === "0" &&
        (item.mode === "pthread-default" || item.mode === "pthread-normal") && item.handoff === "normal-private-v1") {
      rustLocks.set(key, { address: item.address, size: item.size, group: site.rustPthreadCustody, valid: true });
    }
  };
  const operation = (item: NativeObservation): void => {
    if (!evidence?.compilerObserver || !("lockId" in item)) return;
    const key = `${item.pid}:${item.lockId}`;
    const rust = rustLocks.get(key);
    if (rust) {
      // A different operation or storage identity invalidates this lifetime
      const site = rustSites.get(item.site);
      if (!rust.valid) return;
      if (!site || site.rustPthreadCustody !== rust.group || item.address !== rust.address || item.size !== rust.size ||
          !matchesPthreadRecord(site, item)) {
        rust.valid = false;
        failures.set(key, { reason: "operation-mismatch", site: item.site });
      } else if (item.kind === "lock-destroy-failed") {
        // Drop may unwind and release this box even though pthread still considers the mutex live
        rust.valid = false;
        failures.set(key, { reason: "destruction-failed", site: item.site });
      }
      return;
    }
    if (item.kind !== "lock-release-start" || !closedUnlocks.has(item.site)) return;
    const lock = locks.get(key);
    if (lock && item.address === lock.address && item.size === lock.size) failures.delete(key);
  };
  const result = (): ReadonlyMap<string, MutexCustodyFailure> => {
    const snapshot = new Map(failures);
    for (const [key, rust] of rustLocks) if (rust.valid) snapshot.delete(key);
    return snapshot;
  };
  return { register, operation, result };
}

// Live journals add each validated creation before later operations on that mutex
export function createPthreadMutexCustody(evidence?: MutexCustodyEvidence) {
  const state = custodyState(evidence);
  return { observe(item: NativeObservation): void { state.register(item); state.operation(item); }, failures: state.result };
}

export function pthreadMutexCustodyFailures(records: readonly NativeObservation[],
  evidence?: MutexCustodyEvidence): ReadonlyMap<string, MutexCustodyFailure> {
  const state = custodyState(evidence);
  // Keep the full-history API independent of the order in which records were supplied
  for (const item of records) state.register(item);
  for (const item of records) state.operation(item);
  return state.result();
}

export function unqualifiedPthreadMutexes(records: readonly NativeObservation[],
  evidence?: MutexCustodyEvidence): ReadonlySet<string> {
  return new Set(pthreadMutexCustodyFailures(records, evidence).keys());
}

// Candidate cycles remain unqualified until the process boundary is established
export function waitReportCycleCandidates(trace: ValidatedTrace, evidence: NativeRecordingBundle, raw: string): NativeWaitCycle[] {
  if (evidence.rawChannels?.native.truncated) return [];
  const sites = new Set(trace.bundle.siteMap.map((site) => site.id));
  const retained = evidence.rawChannels?.native.text;
  const cycles = parseNativeWaitReportCycles(raw, sites, retained);
  if (!cycles.length) return [];
  let journal = retained;
  if (journal === undefined) {
    try {
      const report = parseUnambiguousJson(raw);
      if (report && typeof report === "object" && "probes" in report && typeof report.probes === "string") journal = report.probes;
    } catch { return []; }
  }
  if (journal === undefined) return [];
  const channel = evidence.rawChannels?.native;
  const decoded = channel && journal === channel.text
    ? decodeNativeChannel(channel, sites)
    : decodeNativeJournal(journal, sites, channel?.truncated ?? false);
  if (decoded.status === "invalid") return [];
  const unqualified = unqualifiedPthreadMutexes(decoded.records, evidence);
  return cycles.filter((cycle) => cycle.edges.every((edge) => edge.mode === "thread-join" || !unqualified.has(`${edge.pid}:${edge.lockId}`)));
}

// Presentation can show bound local cycles without granting process authority
export function reviewWaitReportCycles(trace: ValidatedTrace, evidence: NativeRecordingBundle, raw: string): NativeWaitCycle[] {
  const assessment = assessProcessBoundaryCoverage(evidence, trace);
  if (assessment.reasons.includes("mismatched-recording") || assessment.reasons.includes("observed-boundary")) return [];
  return waitReportCycleCandidates(trace, evidence, raw);
}
