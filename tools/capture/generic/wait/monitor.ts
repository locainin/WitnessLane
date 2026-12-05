// Collects supported wait evidence during a native capture
// Combines frozen thread observations with lock history
// Returns a witness only when its required evidence is available

import { analyzeNativeWaitCycles, observedNativeCycles, type LinkedNativeWaitEvidence, type NativeWaitEvidence,
  type WaitSamplingFailure } from "../../../../src/core/wait/native/analysis";
import { waitCustodyRejection, type WaitCustodyRejection } from "../../../../src/core/wait/native/custody-rejections";
import { pthreadMutexCustodyFailures, type MutexCustodyEvidence } from "../../../../src/core/mutex/native/custody";
import { decodeNativeJournal } from "../../../../src/core/journal/records";
import { parseFutexWait, type FrozenWaitSnapshot } from "../../../../src/core/wait/native/snapshot";
import { sha256 } from "../../../../src/core/trace";
import type { NativeRecordingBundle } from "../../../../src/core/recording/native";
import type { ProcessObservation } from "../../supervisor";
import { createWaitJournal } from "./journal";
import { waitSnapshotRanges } from "./ranges";
import { freezeWaitSnapshot, readFrozenFutexWord, resumeWaitSnapshot } from "./snapshot";

type WaitSample = { readonly kind: "witness" | "snapshot"; readonly evidence: NativeWaitEvidence | LinkedNativeWaitEvidence }
  | { readonly kind: "unavailable"; readonly failure: WaitSamplingFailure; readonly rejection?: WaitCustodyRejection };

async function frozenWords(snapshot: FrozenWaitSnapshot, ranges: readonly { start: bigint; end: bigint }[],
  signal: AbortSignal): Promise<NativeWaitEvidence["futexWords"]> {
  const words: NativeWaitEvidence["futexWords"] = [];
  for (const task of snapshot.tasks) {
    if (signal.aborted) break;
    // Exited zombie tasks cannot hold a live futex wait
    if (task.state !== "T" && task.state !== "t") continue;
    const wait = parseFutexWait(task.syscall, snapshot.architecture);
    if (!wait) continue;
    const address = BigInt(wait.address);
    // Copy only a word belonging to a validated live mutex
    if (!ranges.some(({ start, end }) => address >= start && address + 4n <= end)) continue;
    const word = await readFrozenFutexWord(snapshot, task.pid, wait.address, signal);
    if (word !== null) words.push({ pid: task.pid, tid: task.tid, address: wait.address, word });
  }
  return words;
}

async function frozenEvidence(observation: ProcessObservation, sites: ReadonlySet<string>, signal: AbortSignal,
  custody?: MutexCustodyEvidence, cutoff = false): Promise<WaitSample> {
  const release = observation.control?.retain();
  const snapshot = await freezeWaitSnapshot(observation.pid, signal, false, observation.control).catch((error: unknown) => {
    release?.();
    throw error;
  });
  if (!snapshot) { release?.(); return { kind: "unavailable", failure: "sample-failed" }; }
  let accepted = false;
  try {
    if (signal.aborted) return { kind: "unavailable", failure: "sample-failed" };
    // The regular file includes every completed write from the frozen group
    const probes = observation.native(true);
    if (observation.nativeTruncated()) return { kind: "unavailable", failure: "journal-limit" };
    const journal = decodeNativeJournal(probes, sites, false);
    if (journal.status !== "valid") return { kind: "unavailable", failure: "incomplete-mutex-history" };
    if (snapshot.pid !== observation.pid || [...snapshot.before, ...snapshot.tasks].some((task) => task.pid !== observation.pid)) {
      return { kind: "unavailable", failure: "sample-failed" };
    }
    const ranges = waitSnapshotRanges(journal, observation.pid);
    if (!ranges) return { kind: "unavailable", failure: "incomplete-mutex-history" };
    const futexWords = await frozenWords(snapshot, ranges, signal);
    if (signal.aborted) return { kind: "unavailable", failure: "sample-failed" };
    const common = { snapshot: { ...snapshot, architecture: "x64" as const }, futexWords, streamComplete: true as const };
    const encoder = new TextEncoder();
    const journalBytes = encoder.encode(probes).length;
    const embedded: NativeWaitEvidence | null = journalBytes <= 192 * 1024 ? { schemaVersion: 1, probes, ...common } : null;
    const evidence: NativeWaitEvidence | LinkedNativeWaitEvidence = embedded && encoder.encode(JSON.stringify(embedded)).length <= 262_144
      ? embedded : { schemaVersion: 2, journalBytes, journalSha256: await sha256(probes), ...common };
    if (signal.aborted || encoder.encode(JSON.stringify(evidence)).length > 262_144) {
      return { kind: "unavailable", failure: "sample-failed" };
    }
    // Deadline capture retains the bounded state before any wait graph analysis
    if (cutoff) {
      accepted = true;
      return { kind: "snapshot", evidence };
    }
    const failures = pthreadMutexCustodyFailures(journal.records, custody);
    const cycles = analyzeNativeWaitCycles(evidence, sites, probes);
    if (!cycles.some((cycle) => cycle.edges.every((edge) => edge.mode === "thread-join" || !failures.has(`${edge.pid}:${edge.lockId}`)))) {
      const rejection = waitCustodyRejection(cycles, failures);
      return rejection ? { kind: "unavailable", failure: "snapshot-custody-unqualified", rejection }
        : { kind: "unavailable", failure: "snapshot-rejected" };
    }
    accepted = true;
    return { kind: "witness", evidence };
  } finally {
    // Only a verified witness remains stopped for the supervisor to reap
    try { if (!accepted && !cutoff && !signal.aborted) await resumeWaitSnapshot(snapshot, observation.control); }
    finally { release?.(); }
  }
}

export function waitMonitor(runId: string, sites: ReadonlySet<string>, custody?: MutexCustodyEvidence) {
  let retainedSnapshot: NonNullable<NativeRecordingBundle["waitSnapshot"]> | null = null;
  let failure: WaitSamplingFailure | null = null;
  let custodyRejection: WaitCustodyRejection | null = null;
  return {
    get snapshot(): NonNullable<NativeRecordingBundle["waitSnapshot"]> | null { return retainedSnapshot; },
    get failure(): WaitSamplingFailure | null { return failure; },
    get custodyRejection(): WaitCustodyRejection | null { return custodyRejection; },
    async stopWhen(signal: AbortSignal, observation: ProcessObservation, hardStop = signal): Promise<boolean> {
      if (process.platform !== "linux" || process.arch !== "x64") {
        failure = "unsupported-host";
        return false;
      }
      let previousJournal: string | null = null;
      let candidate = false;
      const updateJournal = createWaitJournal(sites, custody);
      while (!signal.aborted) {
        const journal = observation.native();
        if (observation.nativeTruncated()) {
          failure = "journal-limit";
          custodyRejection = null;
          return false;
        }
        // An unchanged journal cannot establish a new candidate
        if (journal !== previousJournal) {
          const decoded = updateJournal(journal, false);
          candidate = false;
          custodyRejection = null;
          if (decoded.status === "invalid") {
            failure = "invalid-journal";
          } else if (decoded.status === "incomplete") {
            failure = "incomplete-mutex-history";
          } else if (decoded.status === "no-mutex-records") {
            failure = "no-mutex-records";
          } else {
            const cycles = observedNativeCycles(decoded.observations);
            candidate = cycles.some(({ edges }) => edges.every((edge) => edge.mode === "thread-join" || !decoded.failures.has(`${edge.pid}:${edge.lockId}`)));
            const rejection = !candidate && waitCustodyRejection(cycles, decoded.failures);
            if (rejection) {
              failure = "candidate-custody-unqualified";
              custodyRejection = rejection;
            } else failure = "no-candidate-cycle";
          }
          previousJournal = journal;
        }
        if (candidate) {
          const sample = await frozenEvidence(observation, sites, hardStop, custody);
          if (sample.kind === "witness") {
            const raw = JSON.stringify(sample.evidence);
            const digest = await sha256(raw);
            if (hardStop.aborted) return false;
            retainedSnapshot = { runId, producer: "linux-futex-snapshot", producerVersion: "1", raw, sha256: digest };
            failure = null;
            return true;
          }
          // A later failed attempt cannot erase an already rejected snapshot
          if (sample.kind === "unavailable" && (sample.failure !== "sample-failed" ||
              (failure !== "snapshot-rejected" && failure !== "snapshot-custody-unqualified"))) {
            failure = sample.failure;
            custodyRejection = sample.rejection ?? null;
          }
        }
        await Bun.sleep(25);
      }
      return false;
    },
    async atDeadline(signal: AbortSignal, observation: ProcessObservation): Promise<void> {
      if (process.platform !== "linux" || process.arch !== "x64") { failure = "unsupported-host"; return; }
      if (observation.nativeTruncated()) { failure = "journal-limit"; return; }
      if (!observation.native(true)) { failure = "no-mutex-records"; return; }
      failure = "sample-failed";
      custodyRejection = null;
      const result = await frozenEvidence(observation, sites, signal, custody, true);
      if (signal.aborted) return;
      if (result.kind === "unavailable") {
        failure = result.failure;
        custodyRejection = result.rejection ?? null;
        return;
      }
      const raw = JSON.stringify(result.evidence);
      const digest = await sha256(raw);
      if (signal.aborted) return;
      retainedSnapshot = { runId, producer: "linux-futex-snapshot", producerVersion: "1", raw, sha256: digest };
      failure = null;
      custodyRejection = null;
    },
  };
}
