// Binds retained wait evidence to the recorded process and native journal

import { sha256, TraceError, type TraceBundle } from "../trace";
import { assessNativeWaitSample, validateNativeWaitSnapshot, validateNativeWaitSnapshotShape } from "../wait/native/analysis";
import { pthreadMutexCustodyFailures } from "../mutex/native/custody";
import { decodeNativeChannel } from "../journal/records";
import { parseUnambiguousJson } from "./input";
import type { NativeRecordingBundle } from "./native";

async function parseWaitPayload(raw: string, expectedSha256: string, truncated: boolean,
  targetPid: number, errorMessage: string): Promise<unknown> {
  if (await sha256(raw) !== expectedSha256) throw new TraceError(errorMessage);
  let input: unknown;
  try { input = parseUnambiguousJson(raw); } catch { throw new TraceError(errorMessage); }
  // A truncated journal can preserve the stopped tasks but cannot prove the waits
  if (truncated && !validateNativeWaitSnapshotShape(input, targetPid)) throw new TraceError(errorMessage);
  return input;
}

export async function checkNativeWaitEvidence(evidence: Pick<NativeRecordingBundle,
  "waitSample" | "waitSnapshot" | "rawChannels" | "compilerObserver" | "compilerInventory">,
  timeline: TraceBundle): Promise<string | undefined> {
  const { rawChannels } = evidence;
  const targetPid = Number(timeline.process.nativeId);
  if (!Number.isSafeInteger(targetPid) || targetPid <= 0) throw new TraceError("Invalid target process ID in wait evidence");
  let decoded: { waitJournalSha256: string; sites: Set<string>; journal: ReturnType<typeof decodeNativeChannel> } | undefined;
  const loadJournal = async () => {
    if (!decoded && rawChannels) {
      const waitJournalSha256 = await sha256(rawChannels.native.text);
      const sites = new Set(timeline.siteMap.map((site) => site.id));
      decoded = { waitJournalSha256, sites, journal: decodeNativeChannel(rawChannels.native, sites, false) };
    }
    return decoded!;
  };
  if (evidence.waitSample) {
    const sample = evidence.waitSample;
    if (timeline.supervisor.termination !== "timeout" || !rawChannels) throw new TraceError("Invalid sampled wait evidence");
    const input = await parseWaitPayload(sample.raw, sample.sha256, rawChannels.native.truncated,
      targetPid, "Invalid sampled wait evidence");
    if (!rawChannels.native.truncated) {
      const { waitJournalSha256, sites, journal } = await loadJournal();
      // Exclude mutexes with failed custody from sampled wait claims
      const unqualifiedLocks = new Set(pthreadMutexCustodyFailures(journal.records, { ...evidence, timeline }).keys());
      const result = assessNativeWaitSample(input, { sites, journal: rawChannels.native.text, journalChannel: rawChannels.native,
        journalTruncated: false, verifiedJournalSha256: waitJournalSha256, targetPid, unqualifiedLocks });
      if (journal.status !== "valid" || result.kind !== "sampled") throw new TraceError("Invalid sampled wait evidence");
    }
  }
  if (evidence.waitSnapshot) {
    const sample = evidence.waitSnapshot;
    if (sample.runId !== timeline.runId || (timeline.supervisor.termination !== "timeout" && timeline.supervisor.termination !== "signaled") ||
        !rawChannels) throw new TraceError("Invalid retained wait snapshot");
    const input = await parseWaitPayload(sample.raw, sample.sha256, rawChannels.native.truncated,
      targetPid, "Invalid retained wait snapshot");
    if (!rawChannels.native.truncated) {
      const { waitJournalSha256, sites, journal } = await loadJournal();
      // Retain the stopped snapshot without granting custody to its mutexes
      const snapshot = validateNativeWaitSnapshot(input, { sites, journal: rawChannels.native.text, journalChannel: rawChannels.native,
        journalTruncated: false, verifiedJournalSha256: waitJournalSha256, targetPid, unqualifiedLocks: new Set() });
      // Every retained journal record must belong to the recorded process
      if (journal.status !== "valid" || !snapshot || journal.records.some((record) => record.pid !== timeline.process.nativeId)) {
        throw new TraceError("Invalid retained wait snapshot or journal");
      }
    }
  }
  return decoded?.waitJournalSha256;
}
