import type { NativeWaitEvidence } from "../../../src/core/wait/native/analysis";
import { sha256 } from "../../../src/core/trace";
import { emptyNativeFixture, addFixtureProcessProof } from "./native";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";

// Build native wait evidence fixtures
// Provide thread and lock relationships for tests
// Keep wait evidence linked to recorded sites

export const nativeWaitSites = new Set(["lock-a", "lock-b", "wait-a", "wait-b"]);
export const futexCall = (address: string) => `202 ${address} 0x80 0x2 0x0 0x0 0x0 0x7fff 0x7fff`;

export function nativeWaitFixture(): NativeWaitEvidence {
  const lock = (kind: string, tid: number, seq: number, lockId: number, address: number, site: string) => ({
    kind, site, pid: "100", tid: String(tid), seq: String(seq), lockId: String(lockId), address: String(address), size: "40", status: "0",
    ...(kind === "lock-created" ? { mode: lockId === 1 ? "pthread-default" : "rust-std-mutex" } : {}),
  });
  const events = [
    lock("lock-created", 101, 1, 1, 4096, "lock-a"), lock("lock-request", 101, 2, 1, 4096, "lock-a"),
    lock("lock-acquired", 101, 3, 1, 4096, "lock-a"), lock("lock-created", 102, 1, 2, 8192, "lock-b"),
    lock("lock-request", 102, 2, 2, 8192, "lock-b"), lock("lock-acquired", 102, 3, 2, 8192, "lock-b"),
    lock("lock-request", 101, 4, 2, 8192, "wait-b"), lock("lock-request", 102, 4, 1, 4096, "wait-a"),
  ];
  const tasks = [
    { pid: 100, tid: 100, state: "T", wchan: "do_signal_stop", syscall: "running" },
    { pid: 100, tid: 101, state: "T", wchan: "do_signal_stop", syscall: futexCall("0x2000") },
    { pid: 100, tid: 102, state: "T", wchan: "do_signal_stop", syscall: futexCall("0x1000") },
  ];
  const before = tasks.map((task) => ({ ...task, state: "S", wchan: "futex_wait_queue" }));
  return { schemaVersion: 1, probes: events.map((event) => JSON.stringify(event)).join("\n") + "\n", streamComplete: true,
    snapshot: { pid: 100, architecture: "x64", before, tasks },
    futexWords: [{ pid: 100, tid: 101, address: "8192", word: 2 }, { pid: 100, tid: 102, address: "4096", word: 2 }] };
}

// Builds a frozen open-chain wait sample for evidence tests


export function openWaitChain(): NativeWaitEvidence {
  const sample = nativeWaitFixture();
  const records = sample.probes.trimEnd().split("\n").map((line) => JSON.parse(line));
  const third = { site: "lock-c", pid: "100", tid: "103", lockId: "3", address: "12288", size: "40", status: "0" };
  records.splice(6, 0,
    { ...third, kind: "lock-created", seq: "1", mode: "rust-std-mutex" },
    { ...third, kind: "lock-request", seq: "2" },
    { ...third, kind: "lock-acquired", seq: "3" });
  Object.assign(records[records.length - 1]!, { lockId: "3", address: "12288", site: "wait-c" });
  sample.probes = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  sample.snapshot.before[2]!.syscall = futexCall("0x3000");
  sample.snapshot.tasks[2]!.syscall = futexCall("0x3000");
  sample.futexWords[1]!.address = "12288";
  sample.snapshot.before.push({ pid: 100, tid: 103, state: "S", wchan: "do_pause", syscall: "running" });
  sample.snapshot.tasks.push({ pid: 100, tid: 103, state: "T", wchan: "do_signal_stop", syscall: "running" });
  return sample;
}

// Provides a frozen snapshot with two independent mutex wait cycles
// Uses one existing two-thread cycle and one blocked self-cycle
// Keeps the witness source references in the recorded site map


export function twoWaitCycles() {
  const evidence = nativeWaitFixture();
  const event = (kind: string, seq: number, site: string) => ({ kind, site, pid: "100", tid: "103",
    seq: String(seq), lockId: "3", address: "12288", size: "40", status: "0",
    ...(kind === "lock-created" ? { mode: "pthread-default" } : {}) });
  evidence.probes += [event("lock-created", 1, "lock-b"), event("lock-request", 2, "lock-b"),
    event("lock-acquired", 3, "lock-b"), event("lock-request", 4, "wait-b")]
    .map((item) => JSON.stringify(item)).join("\n") + "\n";
  evidence.snapshot.tasks.push({ pid: 100, tid: 103, state: "T", wchan: "do_signal_stop", syscall: futexCall("0x3000") });
  evidence.snapshot.before.push({ pid: 100, tid: 103, state: "S", wchan: "futex_wait_queue", syscall: futexCall("0x3000") });
  evidence.futexWords.push({ pid: 100, tid: 103, address: "12288", word: 2 });
  return evidence;
}

export async function twoWaitRecording() {
  const bundle = await emptyNativeFixture();
  const evidence = twoWaitCycles();
  bundle.timeline.process.nativeId = String(evidence.snapshot.pid);
  const sites = new Map(["lock-a", "lock-b", "wait-a", "wait-b"].map((id, index) => [id, bundle.timeline.siteMap[index]!.id]));
  evidence.probes = evidence.probes.trimEnd().split("\n").map((line) => {
    const item = JSON.parse(line) as { site: string; size: string; kind: string; mode?: string };
    item.site = sites.get(item.site)!;
    item.size = "4";
    if (item.kind === "lock-created") item.mode = "rust-std-mutex";
    return JSON.stringify(item);
  }).join("\n") + "\n";
  const raw = JSON.stringify(evidence);
  bundle.reports = [{ id: "wait-1", runId: bundle.timeline.runId, kind: "active-wait-cycle", producer: "linux-futex-snapshot",
    producerVersion: "test", raw, sha256: await sha256(raw) }];
  return bundle;
}

// Synthetic proof allows the view tests to exercise qualified presentation
export async function qualifyWaitPresentation(bundle: NativeRecordingBundle): Promise<void> {
  const report = bundle.reports.find(({ kind }) => kind === "active-wait-cycle");
  if (!report) throw new Error("Expected a retained wait report");
  const { probes } = JSON.parse(report.raw) as { probes: string };
  bundle.rawChannels = { events: { text: "", truncated: false }, native: { text: probes, truncated: false } };
  await addFixtureProcessProof(bundle);
}

// Builds a long valid journal followed by a stopped wait cycle
// Keeps the retained byte count and journal digest with its snapshot
// Uses ordinary completed locks before the blocked operations


export function longMutexJournal(): string {
  const rows: object[] = [];
  let sequence = 0;
  const lock = (kind: string, extra: Record<string, string> = {}) => ({ kind, pid: "100", tid: "100",
    seq: String(++sequence), lockId: "3", address: "12288", size: "40", status: "0", site: "lock-a", ...extra });
  rows.push(lock("lock-created", { mode: "pthread-normal" }));
  for (let i = 0; i < 700; i++) {
    rows.push(lock("lock-request"), lock("lock-acquired"), lock("lock-release-start"), lock("lock-released"));
  }
  rows.push(lock("lock-destroyed"));
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

export async function linkedWait() {
  const old = nativeWaitFixture();
  const journal = longMutexJournal() + old.probes;
  const evidence = { schemaVersion: 2, journalBytes: new TextEncoder().encode(journal).length,
    journalSha256: await sha256(journal), streamComplete: true, snapshot: old.snapshot, futexWords: old.futexWords };
  return { journal, evidence };
}

export async function linkedWaitRecording() {
  const bundle = await emptyNativeFixture();
  const { journal, evidence } = await linkedWait();
  bundle.timeline.process.nativeId = String(evidence.snapshot.pid);
  const sites = new Map(["lock-a", "lock-b", "wait-a", "wait-b"].map((id, index) => [id, bundle.timeline.siteMap[index]!.id]));
  const native = journal.trimEnd().split("\n").map((line) => {
    const row = JSON.parse(line) as { site: string; lockId: string; size: string; kind: string; mode?: string };
    row.site = sites.get(row.site)!;
    if (row.lockId === "1") {
      row.size = "4";
      if (row.kind === "lock-created") row.mode = "rust-std-mutex";
    }
    return JSON.stringify(row);
  }).join("\n") + "\n";
  const linked = { ...evidence, journalBytes: new TextEncoder().encode(native).length, journalSha256: await sha256(native) };
  const raw = JSON.stringify(linked);
  bundle.reports = [{ id: "wait-1", runId: bundle.timeline.runId, kind: "active-wait-cycle", producer: "linux-futex-snapshot",
    producerVersion: "test", raw, sha256: await sha256(raw) }];
  return { ...bundle, rawChannels: { events: { text: "", truncated: false }, native: { text: native, truncated: false } } };
}
