// Shared verification helpers for checkpoint-bridge CLI and guest qualification tests

import { expect } from "bun:test";
import { reviewWaitReportCycles } from "../../../../src/core/mutex/native/custody";
import { nativeObservationSchema, type NativeObservation } from "../../../../src/core/journal/records";
import type { Recording } from "../../../../src/core/recording/index";
import { assessRetainedNativeWaitSample } from "../../../../src/core/recording/native";
import { reviewRecording } from "../../../../src/core/review/recording";

export const checkpointFixture = "tests/fixtures/native/mixed/checkpoint-bridge.rs";
export const checkpointFixtureHash = "52cac7899e1a435295ba252157a61606342a0de354f89be539ecab221cd3b27d";
export const checkpointMixedFixture = "tests/fixtures/native/mixed/mutex.rs";
export const checkpointMixedFixtureHash = "7156d8c4deef9d6fd1e95197ba023776fdb51cbc7ce03dee17e135a7e8f61137";
const checkpointJobs = ["wl-publish", "wl-replay", "wl-notes", "wl-archive", "wl-receipt", "wl-watch"] as const;

export function assessed(recording: Recording) {
  const native = recording.native?.envelope.rawChannels?.native;
  expect(recording.native?.envelope.observationProfile).toBe("observe");
  expect(recording.native?.envelope.rawChannels?.tsan).toBeUndefined();
  expect(native?.truncated).toBe(false);
  const rows = native?.text.trim().split("\n").filter(Boolean)
    .map((line) => nativeObservationSchema.parse(JSON.parse(line) as unknown)) ?? [];
  return { recording, review: reviewRecording(recording), rows };
}

export function workerPairs(rows: readonly NativeObservation[], allPending = true) {
  type Lock = { pid: string; lockId: string; address: string; size: string };
  const threads = new Map<string, { requests: Lock[]; acquisitions: Lock[] }>();
  for (const row of rows) {
    if (row.kind !== "lock-request" && row.kind !== "lock-acquired") continue;
    const id = `${row.pid}:${row.tid}`;
    const thread = threads.get(id) ?? { requests: [], acquisitions: [] };
    const lock = { pid: row.pid, lockId: row.lockId, address: row.address, size: row.size };
    if (row.kind === "lock-request") thread.requests.push(lock);
    else if (row.status === "0") thread.acquisitions.push(lock);
    threads.set(id, thread);
  }
  const serial = [...threads.values()].filter((thread) => thread.requests.length === 2 && thread.acquisitions.length === 2);
  const live = [...threads].filter(([, thread]) => thread.requests.length >= 1 && thread.requests.length <= 2 && thread.acquisitions.length === 1);
  expect(serial).toHaveLength(checkpointJobs.length);
  expect(live).toHaveLength(checkpointJobs.length);

  // The fixture keeps one Replay alive across both rounds, so its slot addresses name the same objects
  // Rehearsal workers run and join one at a time in JOBS order
  const sameSlot = (left: Lock, right: Lock) =>
    left.pid === right.pid && left.address === right.address && left.size === right.size;
  const workers = new Map<string, { tid: number; held: string; requested: string }>();
  for (const [index, name] of checkpointJobs.entries()) {
    const rehearsal = serial[index];
    if (!rehearsal) throw new Error(`Missing rehearsal for ${name}`);
    expect(rehearsal.acquisitions).toEqual(rehearsal.requests);
    const [rehearsalHeld, rehearsalRequested] = rehearsal.requests;
    if (!rehearsalHeld || !rehearsalRequested) throw new Error(`Missing lock pair for ${name}`);
    const matches = live.filter(([, thread]) => sameSlot(thread.acquisitions[0]!, rehearsalHeld));
    expect(matches).toHaveLength(1);
    const match = matches[0];
    if (!match) throw new Error(`Missing live worker for ${name}`);
    const [id, thread] = match;
    const owners = live.filter(([, candidate]) => sameSlot(candidate.acquisitions[0]!, rehearsalRequested));
    expect(owners).toHaveLength(1);
    const held = thread.acquisitions[0]!.lockId;
    const requested = owners[0]![1].acquisitions[0]!.lockId;
    const currentPair = [held, requested];
    expect(thread.requests.map(({ lockId }) => lockId)).toEqual(allPending
      ? currentPair : currentPair.slice(0, thread.requests.length));
    workers.set(name, { tid: Number(id.split(":")[1]), held, requested });
  }

  // Both bystanders wait on the cycle but are not members of it
  const ownerByLock = new Map([...workers].map(([name, worker]) => [worker.held, name]));
  expect(ownerByLock.size).toBe(checkpointJobs.length);
  const owners = Object.fromEntries([...workers].map(([name, worker]) => [name, ownerByLock.get(worker.requested)]));
  expect(owners).toEqual({
    "wl-publish": "wl-notes", "wl-replay": "wl-archive", "wl-notes": "wl-replay",
    "wl-archive": "wl-publish", "wl-receipt": "wl-replay", "wl-watch": "wl-receipt",
  });
  return workers;
}

export function verifyCycle({ recording, review, rows }: ReturnType<typeof assessed>, origin: "cli" | "guest"): void {
  expect(recording.timeline?.bundle.supervisor.termination).toBe(origin === "guest" ? "signaled" : "timeout");
  if (origin === "guest") expect(recording.native?.output.stdout).toContain("serial rehearsal complete\n");
  else expect(recording.native?.output.stdout).toBe("serial rehearsal complete\nlive checkpoint launched\n");
  const pthread = recording.native?.envelope.compilerInventory?.sites.filter((site) =>
    site.kind === "pthread" && site.language === "rust") ?? [];
  expect(pthread.map((site) => site.kind === "pthread" ? site.operation : "").sort()).toEqual([
    "pthread_mutex_destroy", "pthread_mutex_init", "pthread_mutex_lock", "pthread_mutex_unlock",
  ]);
  const groups = new Set(pthread.map((site) => site.kind === "pthread" ? site.rustPthreadCustody : undefined));
  expect(groups.size).toBe(1);
  expect([...groups][0]).toBeGreaterThan(0);
  // A guest can stop as soon as the cycle forms, before both bystanders request their next locks
  const workers = workerPairs(rows, origin === "cli");
  const raw = recording.native?.envelope.waitSnapshot?.raw
    ?? recording.native?.envelope.reports.find(({ kind }) => kind === "active-wait-cycle")?.raw;
  if (!recording.timeline || !recording.native || !raw) throw new Error("Expected a qualified callback cycle");
  const cycles = reviewWaitReportCycles(recording.timeline, recording.native.envelope, raw);
  expect(cycles).toHaveLength(1);
  const edges = cycles[0]?.edges ?? [];
  expect(edges).toHaveLength(4);
  const members = checkpointJobs.slice(0, 4).map((name) => {
    const worker = workers.get(name);
    if (!worker) throw new Error(`Missing cycle member ${name}`);
    return worker.tid;
  }).sort();
  expect(edges.map(({ waiterTid }) => waiterTid).sort()).toEqual(members);
  expect(edges.map(({ ownerTid }) => ownerTid).sort()).toEqual(members);
  for (const edge of edges) {
    const waiter = [...workers.values()].find(({ tid }) => tid === edge.waiterTid);
    const owner = [...workers.values()].find(({ tid }) => tid === edge.ownerTid);
    if (!waiter || !owner) throw new Error("Cycle edge does not refer to a live worker");
    expect(edge.lockId).toBe(waiter.requested);
    expect(edge.lockId).toBe(owner.held);
  }
  const check = review.checks.find(({ id }) => id === "mutex-deadlock");
  if (origin === "cli") {
    expect(check?.status).toBe("finding");
    expect(check?.findings).toHaveLength(1);
  } else {
    expect(check?.status).toBe("incomplete");
    expect(check?.findings).toHaveLength(0);
    expect(review.findings.filter((finding) => finding.kind === "native" && finding.checkId === "mutex-deadlock"))
      .toMatchObject([{ qualification: "process-unproved" }]);
  }
}

export function verifyControl(
  { recording, review, rows }: ReturnType<typeof assessed>,
  mode: "drain" | "blocked",
  origin: "cli" | "guest",
): void {
  expect(recording.timeline?.bundle.supervisor).toMatchObject(mode === "drain"
    ? { termination: "exited", code: "0" } : { termination: "timeout" });
  expect(recording.native?.output.stdout).toBe(`serial rehearsal complete\nlive checkpoint launched\n${
    mode === "drain" ? "live checkpoint drained\n" : ""}`);
  expect(rows.some(({ kind }) => kind === "lock-acquired")).toBe(true);
  expect(recording.native?.envelope.reports.some(({ kind }) => kind === "active-wait-cycle")).toBe(false);
  expect(review.checks.find(({ id }) => id === "mutex-deadlock")?.findings).toEqual([]);
  if (mode === "blocked") {
    expect(recording.native?.envelope.waitCustodyRejection).toBeUndefined();
    expect(review.checks.find(({ id }) => id === "mutex-deadlock")?.status).toBe("incomplete");
    if (origin === "guest") {
      expect(recording.native?.envelope.waitSnapshot).toBeDefined();
      expect(assessRetainedNativeWaitSample(recording.native!.envelope)?.kind).toBe("sampled");
    }
  }
}

export function verifyMixedCycle({ recording, review }: ReturnType<typeof assessed>, origin: "cli" | "guest"): void {
  const raw = recording.native?.envelope.waitSnapshot?.raw
    ?? recording.native?.envelope.reports.find(({ kind }) => kind === "active-wait-cycle")?.raw;
  expect(raw).toBeDefined();
  if (!raw || !recording.native || !recording.timeline) throw new Error("Missing the frozen cycle");
  const cycles = reviewWaitReportCycles(recording.timeline, recording.native.envelope, raw);
  expect(cycles).toHaveLength(1);
  const edges = cycles[0]!.edges;
  expect(edges.map(({ mode }) => mode).sort()).toEqual(["pthread-default", "rust-std-mutex", "rust-std-mutex"]);
  const source = recording.timeline.bundle.sources.find(({ id }) => id === "original");
  if (!source) throw new Error("Missing original mixed-mutex source");
  expect(source.sha256).toBe(checkpointMixedFixtureHash);
  // Compiler sites point to each lock call even when callable IDs are absent
  const locations = new Map(([
    ["advance_checkpoint", "CHECKPOINT.lock()", "CHECKPOINT.".length],
    ["current_route_epoch", "ROUTE_EPOCH.lock()", "ROUTE_EPOCH.".length],
    ["lock", "pthread_mutex_lock(self.storage.get())", 0],
  ] as const).map(([name, expression, offset]) => {
    const fn = source.text.indexOf(`fn ${name}(`);
    expect(fn).toBeGreaterThanOrEqual(0);
    const start = source.text.indexOf(expression, fn);
    expect(start).toBeGreaterThan(fn);
    return [start + offset, name] as const;
  }));
  const sites = new Map(recording.timeline.bundle.siteMap.map((site) => [site.id, site]));
  const requests = new Map(edges.map((edge) => {
    const original = sites.get(edge.requestSite)?.original;
    expect(original?.sourceId).toBe("original");
    const name = locations.get(original?.range.start ?? -1);
    expect(name).toBeDefined();
    return [edge.waiterTid, name] as const;
  }));
  const waitsFor = edges.map((edge) => [requests.get(edge.waiterTid), requests.get(edge.ownerTid)].join(" -> "));
  expect(waitsFor.sort()).toEqual(["advance_checkpoint -> current_route_epoch", "current_route_epoch -> lock", "lock -> advance_checkpoint"]);
  const check = review.checks.find(({ id }) => id === "mutex-deadlock");
  if (origin === "cli") {
    expect(check?.findings).toHaveLength(1);
  } else {
    expect(check).toMatchObject({ status: "incomplete", findings: [] });
    expect(review.findings.filter((finding) => finding.kind === "native" && finding.checkId === "mutex-deadlock"))
      .toMatchObject([{ qualification: "process-unproved" }]);
  }
}
