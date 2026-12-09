// Qualifies mixed-language waits against the target's own worker identities
// Checks both live cycles and controls that cannot form a cycle

import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { compilerSiteId } from "../../../src/core/capture/compiler-inventory";
import { reviewWaitReportCycles } from "../../../src/core/mutex/native/custody";
import { type NativeWaitCycle } from "../../../src/core/wait/native/analysis";
import { decodeNativeJournal, nativeObservationSchema, type NativeObservation } from "../../../src/core/journal/records";
import { assessRetainedNativeWaitSample } from "../../../src/core/recording/native";
import { captureQualification } from "../../fixtures/tools/qualification/capture";
import { recordedDeadlockCandidates } from "../../../src/core/mutex/recorded/qualification/deadlock";

const directory = "tests/fixtures/native/waits";

const cases = [
  { file: "c-ring.c", workers: 3, mode: "pthread-normal", ring: true },
  { file: "rust-ring.rs", workers: 3, mode: "rust-std-mutex", ring: true },
  { file: "c-self.c", workers: 1, mode: "pthread-normal", ring: false },
  { file: "rust-self.rs", workers: 1, mode: "pthread-normal", ring: false },
] as const;

type Run = Awaited<ReturnType<typeof captureQualification>>;
type LockObservation = NativeObservation & { kind: "lock-request" | "lock-acquired" };

for (const [language, file] of [["C", "c-ring.c"], ["Rust", "rust-ring.rs"]] as const) {
test(`${language} ring rotated chains cover each cycle edge`, async () => {
  const positive = await captureQualification(join(directory, file), { deadline: 3 });
  const first = await captureQualification(join(directory, file), { deadline: 3, env: { WL_MODE: "blocked" } });
  const rotated = await captureQualification(join(directory, file), { deadline: 3, env: { WL_MODE: "blocked-1" } });
  const descriptors = (edges: NativeWaitCycle["edges"]) => edges.map(({ mode, modeSite, requestSite, acquisitionSite, size }) =>
    JSON.stringify({ mode, modeSite, requestSite, acquisitionSite, size }));
  const sample = (run: Run) => {
    const trace = run.recording.timeline;
    const evidence = run.recording.native?.envelope;
    const journal = evidence?.rawChannels?.native;
    if (!trace || !evidence?.waitSnapshot || !journal) throw new Error("Missing native wait snapshot");
    const result = assessRetainedNativeWaitSample(evidence);
    if (result?.kind !== "sampled") throw new Error("Unqualified native wait sample");
    return descriptors(result.edges);
  };
  const finding = cycles(positive);
  expect(finding).toHaveLength(1);
  const edges = descriptors(finding[0]!.edges);
  const control = sample(first);
  const other = sample(rotated);
  expect(edges).toHaveLength(3);
  expect(new Set(edges).size).toBe(3);
  expect(control).toHaveLength(2);
  expect(other).toHaveLength(2);
  expect(edges.every((edge) => control.includes(edge))).toBe(false);
  expect(edges.every((edge) => [...control, ...other].includes(edge))).toBe(true);
  // Without a closed root libc provider receipt, deadlock qualification stays withheld
  const qualification = (run: Run) => {
    if (!run.recording.timeline || !run.recording.native) throw new Error("Missing native recording");
    return recordedDeadlockCandidates(run.recording.native, run.recording.native.envelope);
  };
  expect(qualification(positive)).toBeNull();
  expect(qualification(first)).toBeNull();
  expect(qualification(rotated)).toBeNull();
}, 120_000);
}

function identities(output: string, count: number): number[] {
  // The target names each participant before the trace is inspected
  const ready = [...output.matchAll(/^ready (\d+) (\d+)$/gm)];
  expect(ready).toHaveLength(count);
  const result = new Map(ready.map((item) => [Number(item[1]), Number(item[2])]));
  expect(result.size).toBe(count);
  const threads = Array.from({ length: count }, (_, index) => {
    const tid = result.get(index);
    if (!tid) throw new Error(`Missing worker ${index}`);
    return tid;
  });
  expect(new Set(threads).size).toBe(count);
  const crossed = [...output.matchAll(/^cross (\d+)$/gm)].map((item) => Number(item[1])).sort();
  expect(crossed).toEqual(Array.from({ length: count }, (_, index) => index));
  return threads;
}

function observed(run: Run, item: { workers: number }) {
  const { recording, review } = run;
  if (!recording.native || !recording.timeline) throw new Error("Missing native timeline");
  const channel = recording.native.envelope.rawChannels?.native;
  if (!channel) throw new Error("Missing native lock journal");
  expect(recording.native.envelope.observationProfile).toBe("observe");
  expect(recording.native.envelope.rawChannels?.tsan).toBeUndefined();
  expect(channel.truncated).toBe(false);
  expect(recording.native.output.stderr).toBe("");
  const rows = channel.text.trim().split("\n").filter(Boolean)
    .map((line) => nativeObservationSchema.parse(JSON.parse(line) as unknown));
  const tids = identities(recording.native.output.stdout, item.workers);
  const locks = rows.filter((row): row is LockObservation => row.kind === "lock-request" || row.kind === "lock-acquired");
  const perWorker = tids.map((tid) => locks.filter((row) => Number(row.tid) === tid));
  const check = review.checks.find((candidate) => candidate.id === "mutex-deadlock");
  if (!check) throw new Error("Missing mutex deadlock check");
  return { recording, tids, perWorker, rows, check };
}

function pendingPair(rows: LockObservation[], requests: number) {
  const acquired = rows.filter((row) => row.kind === "lock-acquired");
  const requested = rows.filter((row) => row.kind === "lock-request");
  expect(acquired).toHaveLength(1);
  expect(requested).toHaveLength(requests);
  expect(requested[0]?.lockId).toBe(acquired[0]?.lockId);
  if (!acquired[0]) throw new Error("Missing owned lock");
  return { owned: acquired[0], pending: requested[1] };
}

function cycles(run: Run) {
  const { recording } = run;
  if (!recording.timeline || !recording.native) throw new Error("Missing native timeline");
  const evidence = recording.native.envelope;
  const raw = evidence.waitSnapshot?.raw ?? evidence.reports.find((entry) => entry.kind === "active-wait-cycle")?.raw;
  return raw ? reviewWaitReportCycles(recording.timeline, evidence, raw) : [];
}

async function sourceLines(run: Run, file: string): Promise<string[]> {
  const source = await readFile(join(directory, file), "utf8");
  expect(await readFile(join(run.directory, "authored-source.txt"), "utf8")).toBe(source);
  return source.split("\n");
}

function checkCycleSites(run: Run, found: NativeWaitCycle[], source: string[], file: string): void {
  const trace = run.recording.timeline;
  if (!trace) throw new Error("Missing native timeline");
  const c = file.endsWith(".c");
  for (const edge of found.flatMap((cycle) => cycle.edges)) for (const id of [edge.requestSite, edge.acquisitionSite]) {
    const site = trace.bundle.siteMap.find((entry) => entry.id === id);
    expect(site?.language).toBe(c ? "c" : "rust");
    expect(site?.original?.sourceId).toBe("original");
    expect(source[(site?.original?.range.startLine ?? 0) - 1]).toContain(c ? "pthread_mutex_lock(" : ".lock()");
  }
}

for (const item of cases.filter((entry) => entry.ring)) {
  for (const [setting, count] of [["disjoint", 2], ["disjoint-partial", 1]] as const) {
    test(`multi ${setting === "disjoint" ? "required" : "partial"} cycles ${item.file}`, async () => {
      const run = await captureQualification(join(directory, item.file), { deadline: 3, env: { WL_MODE: setting } });
      const source = await sourceLines(run, item.file);
      const { recording, tids, perWorker, rows, check } = observed(run, { workers: 4 });
      expect(recording.timeline!.bundle.supervisor.termination).toBe("timeout");
      expect(check.findings).toHaveLength(count);
      const found = cycles(run);
      expect(found).toHaveLength(count);
      checkCycleSites(run, found, source, item.file);
      expect(found.map((cycle) => cycle.edges.length)).toEqual(Array(count).fill(2));
      const expectedGroups = Array.from({ length: count }, (_, index) =>
        [tids[index * 2]!, tids[index * 2 + 1]!].sort((a, b) => a - b).join(":"));
      expect(found.map((cycle) => cycle.edges.map((edge) => edge.waiterTid).sort((a, b) => a - b).join(":"))
        .sort()).toEqual(expectedGroups.sort());
      const pairs = perWorker.map((records, index) => pendingPair(records, index < count * 2 ? 2 : 1));
      expect(new Set(pairs.map(({ owned }) => owned.lockId)).size).toBe(4);
      for (let index = 0; index < count * 2; index++) {
        const owner = index ^ 1;
        expect(pairs[index]?.pending?.lockId).toBe(pairs[owner]?.owned.lockId);
        expect(found.flatMap((cycle) => cycle.edges).find((edge) => edge.waiterTid === tids[index]))
          .toMatchObject({ ownerTid: tids[owner], lockId: pairs[owner]?.owned.lockId,
            address: pairs[owner]?.owned.address, mode: item.mode });
      }
      for (let index = count * 2; index < 4; index++) {
        expect(rows.some((row) => row.kind === "lock-released" && Number(row.tid) === tids[index] &&
          row.lockId === pairs[index]?.owned.lockId)).toBe(true);
      }
    }, 120_000);
  }

  for (const [setting, rejectionCount, cycleCount] of [
    ["combined", 1, 1], ["combined-rejected", 1, 0], ["combined-cycle", 0, 1],
  ] as const) {
    test(`multi ${setting === "combined" ? "required" : "partial"} rejection ${item.file} ${setting}`, async () => {
      const run = await captureQualification(join(directory, item.file), { deadline: 3, env: { WL_MODE: setting } });
      const source = await sourceLines(run, item.file);
      const { recording, tids, perWorker, rows, check } = observed(run, item);
      const misuse = run.review.checks.find((entry) => entry.id === "invalid-mutex-operation");
      expect(misuse?.findings).toHaveLength(rejectionCount);
      expect(check.findings).toHaveLength(cycleCount);
      const found = cycles(run);
      expect(found).toHaveLength(cycleCount);
      checkCycleSites(run, found, source, item.file);
      expect(recording.timeline!.bundle.supervisor.termination).toBe(cycleCount ? "timeout" : "exited");
      expect(recording.native!.output.stdout).toContain("cross -1\n");
      const failures = rows.filter((row) => row.kind === "lock-failed" && row.status === "35");
      expect(failures).toHaveLength(rejectionCount);
      const created = rows.find((row) => row.kind === "lock-created" && row.mode === "pthread-errorcheck");
      if (!created || created.kind !== "lock-created") throw new Error("Missing error-checking mutex");
      const held = rows.find((row) => row.kind === "lock-acquired" && row.lockId === created.lockId);
      const released = rows.find((row) => row.kind === "lock-released" && row.lockId === created.lockId);
      if (!held || !released) throw new Error("Missing error-checking mutex lifetime");
      expect(released.tid).toBe(held.tid);
      if (rejectionCount) {
        const failure = failures[0]!;
        const detail = misuse?.findings[0]?.detail;
        if (!detail || detail.kind !== "mutex") throw new Error("Missing rejected relock detail");
        expect(failure).toMatchObject({ lockId: created.lockId, tid: held.tid, status: "35" });
        expect(detail).toMatchObject({ subtype: "rejected-relock", mode: "pthread-errorcheck",
          statusCode: "35", operationSite: failure.site });
        expect(recording.native!.output.stdout).toContain(`rejected ${failure.tid} 35\n`);
        const site = recording.timeline!.bundle.siteMap.find((entry) => entry.id === failure.site);
        expect(site?.language).toBe("c");
        expect(site?.original?.sourceId).toBe("original");
        expect(source[(site?.original?.range.startLine ?? 0) - 1]).toContain("pthread_mutex_lock(&rejected)");
        expect(rows.indexOf(failure)).toBeLessThan(rows.indexOf(released));
        expect(rows.indexOf(released)).toBeLessThan(rows.findIndex((row) => Number(row.tid) === tids[0]));
      }
      if (cycleCount) {
        const pairs = perWorker.map((records) => pendingPair(records, 2));
        expect(found[0]?.edges).toHaveLength(3);
        for (let index = 0; index < 3; index++) {
          const owner = (index + 1) % 3;
          expect(pairs[index]?.pending?.lockId).toBe(pairs[owner]?.owned.lockId);
          expect(pairs[owner]?.owned.lockId).not.toBe(created.lockId);
          expect(found[0]?.edges.find((edge) => edge.waiterTid === tids[index]))
            .toMatchObject({ ownerTid: tids[owner], lockId: pairs[owner]?.owned.lockId, mode: item.mode });
        }
      } else expect(recording.native!.output.stdout).toContain("complete\n");
    }, 120_000);
  }
}

for (const item of cases) {
  test(`Mixed ${item.file} cycle`, async () => {
    const run = await captureQualification(join(directory, item.file), { deadline: 3 });
    const { recording, tids, perWorker, check } = observed(run, item);
    expect(recording.timeline!.bundle.supervisor.termination).toBe("timeout");
    expect(check.status).toBe("finding");
    expect(check.findings).toHaveLength(1);
    const snapshot = recording.native!.envelope.waitSnapshot;
    if (!snapshot) throw new Error("Missing frozen wait snapshot");
    const cycles = reviewWaitReportCycles(recording.timeline!, recording.native!.envelope, snapshot.raw);
    expect(cycles).toHaveLength(1);
    const edges = cycles[0]?.edges;
    if (!edges) throw new Error("Missing cycle edges");
    expect(edges).toHaveLength(item.workers);
    const pairs = perWorker.map((rows) => pendingPair(rows, 2));
    expect(new Set(pairs.map(({ owned }) => owned.lockId)).size).toBe(item.workers);
    for (let index = 0; index < item.workers; index++) {
      // Match every wait to the next worker's independently observed lock
      const pair = pairs[index]!;
      const owner = pairs[(index + 1) % item.workers]!;
      expect(pair.pending?.lockId).toBe(owner.owned.lockId);
      const matches = edges.filter((edge) => edge.waiterTid === tids[index]);
      expect(matches).toHaveLength(1);
      expect(matches[0]).toMatchObject({ ownerTid: tids[(index + 1) % item.workers],
        lockId: owner.owned.lockId, address: owner.owned.address, mode: item.mode });
    }
  }, 120_000);

  test(`Mixed ${item.file} completed control`, async () => {
    const run = await captureQualification(join(directory, item.file), { deadline: 3, env: { WL_MODE: "pass" } });
    const { recording, check } = observed(run, item);
    expect(recording.timeline!.bundle.supervisor).toMatchObject({ termination: "exited", code: "0" });
    expect(recording.native!.output.stdout).toContain("complete\n");
    expect(check.findings).toEqual([]);
    expect(recording.native!.envelope.reports.filter((entry) => entry.kind === "active-wait-cycle")).toEqual([]);
  }, 120_000);

  if (item.ring) test(`Mixed ${item.file} blocked chain`, async () => {
    const run = await captureQualification(join(directory, item.file), { deadline: 3, env: { WL_MODE: "blocked" } });
    const { recording, perWorker, check } = observed(run, item);
    expect(recording.timeline!.bundle.supervisor.termination).toBe("timeout");
    // The last owner never makes a request, so the chain cannot close
    const pairs = perWorker.map((rows, index) => pendingPair(rows, index === 2 ? 1 : 2));
    expect(pairs[0]?.pending?.lockId).toBe(pairs[1]?.owned.lockId);
    expect(pairs[1]?.pending?.lockId).toBe(pairs[2]?.owned.lockId);
    expect(check.findings).toEqual([]);
    expect(recording.native!.envelope.reports.filter((entry) => entry.kind === "active-wait-cycle")).toEqual([]);
    expect(recording.native!.envelope.waitSnapshot).toBeDefined();
    expect(check).toMatchObject({ status: "incomplete", evaluatedOccurrences: 0, findings: [] });
    const assessment = assessRetainedNativeWaitSample(recording.native!.envelope);
    expect(assessment?.kind).toBe("sampled");
    if (assessment?.kind !== "sampled") throw new Error("Unqualified sampled wait");
    expect(assessment.assessedWaits).toBe(2);
    expect(assessment.edges).toHaveLength(2);
  }, 120_000);
}

for (const item of cases.filter((entry) => !entry.ring)) test(`Mixed ${item.file} self blocked chain`, async () => {
  const source = await readFile(join(directory, item.file), "utf8");
  // Check support before launching so an older fixture cannot take its self-wait path
  expect(source).toContain('"blocked"');
  const positive = await captureQualification(join(directory, item.file), { deadline: 3 });
  const positiveObserved = observed(positive, item);
  expect(positiveObserved.recording.timeline!.bundle.supervisor.termination).toBe("timeout");
  expect(positiveObserved.check.findings).toHaveLength(1);
  const positiveCycles = cycles(positive);
  expect(positiveCycles).toHaveLength(1);
  expect(positiveCycles[0]?.edges).toHaveLength(1);
  const positiveEdge = positiveCycles[0]?.edges[0];
  if (!positiveEdge) throw new Error("Missing self-wait witness");
  expect(positiveEdge.waiterTid).toBe(positiveEdge.ownerTid);
  const run = await captureQualification(join(directory, item.file), { deadline: 3, env: { WL_MODE: "blocked" } });
  const { recording, tids, perWorker, rows, check } = observed(run, item);
  const waiter = /^waiter 0 (\d+)$/m.exec(recording.native!.output.stdout);
  if (!waiter) throw new Error("Missing waiter identity");
  const waiterTid = Number(waiter[1]);
  const ownerTid = tids[0]!;
  expect(waiterTid).not.toBe(ownerTid);
  const owned = pendingPair(perWorker[0]!, 1).owned;
  const requests = rows.filter((row) => row.kind === "lock-request" && Number(row.tid) === waiterTid);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ lockId: owned.lockId, address: owned.address, size: owned.size });
  expect(rows.filter((row) => row.kind === "lock-acquired" && Number(row.tid) === waiterTid)).toEqual([]);
  expect(recording.timeline!.bundle.supervisor.termination).toBe("timeout");
  expect(recording.native!.envelope.reports.filter((entry) => entry.kind === "active-wait-cycle")).toEqual([]);
  expect(check).toMatchObject({ status: "incomplete", evaluatedOccurrences: 0, findings: [] });
  const sample = recording.native!.envelope.waitSnapshot;
  const channel = recording.native!.envelope.rawChannels?.native;
  if (!sample || !channel) throw new Error("Missing sampled wait evidence");
  const sites = new Set(recording.timeline!.bundle.siteMap.map((site) => site.id));
  const decoded = decodeNativeJournal(channel.text, sites, channel.truncated);
  expect(decoded.status).toBe("valid");
  const assessment = assessRetainedNativeWaitSample(recording.native!.envelope);
  expect(assessment?.kind).toBe("sampled");
  if (assessment?.kind !== "sampled") throw new Error("Unqualified sampled wait");
  expect(assessment.edges).toHaveLength(1);
  expect(assessment.edges[0]).toMatchObject({ waiterTid, ownerTid, lockId: owned.lockId,
    address: owned.address, size: owned.size, requestSite: requests[0]!.site, acquisitionSite: owned.site,
    mode: positiveEdge.mode, modeSite: positiveEdge.modeSite });
  expect(assessment.edges[0]!.requestSite).toBe(positiveEdge.requestSite);
  const positiveInit = positiveObserved.recording.native!.envelope.compilerInventory?.sites
    .find((site) => compilerSiteId(site) === positiveEdge.modeSite);
  const controlInit = recording.native!.envelope.compilerInventory?.sites
    .find((site) => compilerSiteId(site) === assessment.edges[0]!.modeSite);
  if (!positiveInit || positiveInit.kind !== "pthread" || !positiveInit.closedInitSite) throw new Error("Missing static mutex proof");
  expect(controlInit).toMatchObject({ kind: "pthread", operation: "pthread_mutex_init", closedInitSite: positiveInit.closedInitSite });
  expect(source.match(/static pthread_mutex_t gate;/g)).toHaveLength(1);
  expect(recording.timeline!.bundle.sources.find((entry) => entry.id === "original")?.sha256)
    .toBe(positiveObserved.recording.timeline!.bundle.sources.find((entry) => entry.id === "original")?.sha256);
  const frozen = JSON.parse(sample.raw) as { snapshot: { before: { tid: number; state: string; wchan: string; syscall: string }[];
    tasks: { tid: number; state: string; syscall: string }[] } };
  const beforeOwner = frozen.snapshot.before.find((task) => task.tid === ownerTid);
  const stoppedOwner = frozen.snapshot.tasks.find((task) => task.tid === ownerTid);
  expect(beforeOwner?.state).toBe("S");
  expect(beforeOwner?.wchan).toMatch(item.file.endsWith(".c") ? /pause/i : /futex/i);
  expect(stoppedOwner?.state).toMatch(/^[Tt]$/);
  expect(stoppedOwner?.syscall).toBe(beforeOwner?.syscall);
  const creation = recording.timeline!.bundle.siteMap.find((site) => site.id === assessment.edges[0]!.modeSite);
  const creationLine = creation?.original?.range.startLine;
  expect(creationLine).toBeDefined();
  expect(source.split("\n")[(creationLine ?? 0) - 1]).toContain("pthread_mutex_init(&gate");
  const location = recording.timeline!.bundle.siteMap.find((site) => site.id === requests[0]!.site);
  const line = location?.original?.range.startLine;
  expect(line).toBeDefined();
  expect(source.split("\n")[(line ?? 0) - 1]).toContain("pthread_mutex_lock(&gate)");
}, 120_000);
