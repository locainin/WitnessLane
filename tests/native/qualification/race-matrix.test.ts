// Checks mixed native race qualification, catalog controls, and default single-execution behavior
// Keeps observed ordering distinct from complete synchronization coverage

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { candidateOrderingGraph } from "../../../src/core/ordering/candidates";
import { orderingGraph, orderingPath } from "../../../src/core/ordering/graph";
import { compilerSiteId } from "../../../src/core/capture/compiler-inventory";
import { isMemoryAccess } from "../../../src/core/trace/memory-access";
import { nativeMutexLinks } from "../../../src/core/mutex/native/order";
import { nativeThreadHandoffs } from "../../../src/core/thread/native/handoffs";
import { nativeThreadOrdering } from "../../../src/core/thread/native/order";
import { analyzeRecordedDataRaces } from "../../../src/core/race/recorded/analyze";
import { qualifiedStaticStorage } from "../../../src/core/race/recorded/storage";
import { readRecording } from "../../../src/core/recording/index";
import { captureObserved } from "../../fixtures/tools/observer/capture";
import { captureQualification, verifyCatalogRecording } from "../../fixtures/tools/qualification/capture";
import { createScratch } from "../../fixtures/scratch-cleanup";

test("Counts created pairs in rust-entry.rs", async () => {
  const host = "rust-entry.rs";
  const { recording, review } = await captureQualification(`tests/fixtures/native/race/${host}`);
  if (!recording.timeline || !recording.native?.envelope.rawChannels) throw new Error("Expected native evidence");
  const trace = recording.timeline;
  const envelope = recording.native.envelope;
  const channels = envelope.rawChannels!;
  expect(envelope.observationProfile).toBe("observe");
  expect(channels.tsan).toBeUndefined();
  expect(envelope.compilerInventory?.closedThreadProfile).toBeUndefined();
  expect(trace.bundle.supervisor).toMatchObject({ termination: "exited", code: "0", completeness: "complete" });
  const rawEvents = channels.events.text.trimEnd().split("\n").map((line) => JSON.parse(line) as {
    pid: string; tid: string; seq: string; kind: string; site: string | null; extra: string; value: string | null;
  });
  expect(new Set(rawEvents.map((row) => row.pid))).toEqual(new Set([trace.bundle.process.nativeId]));
  expect(new Set(rawEvents.map((row) => `${row.tid}:${row.seq}`)).size).toBe(rawEvents.length);
  const handoffs = nativeThreadHandoffs(channels.native.text, new Set(trace.bundle.siteMap.map((site) => site.id)),
    trace.bundle.process.nativeId, channels.native.truncated);
  expect(handoffs.status).toBe("qualified");
  if (handoffs.status !== "qualified") throw new Error(handoffs.reason);
  expect(handoffs.edges.filter((item) => item.kind === "create")).toHaveLength(2);
  expect(handoffs.edges.filter((item) => item.kind === "join")).toHaveLength(2);
  const admitted = nativeThreadOrdering(trace, channels, envelope);
  expect(admitted.handoffs.map(({ handoff }) => handoff.kind)).toEqual(["create", "create", "join", "join"]);

  const storage = qualifiedStaticStorage(trace, envelope);
  expect(storage.size).toBe(0);
  const compilerSites = new Map(envelope.compilerInventory!.sites.map((site) => [compilerSiteId(site), site]));
  const sites = new Map(trace.bundle.siteMap.map((site) => [site.id, site]));
  const accesses = trace.orderedEvents.filter((event) => {
    const site = event.siteId ? compilerSites.get(event.siteId) : undefined;
    return event.memory?.atomicity === "non-atomic" && (event.kind === "valueread" || event.kind === "valuewrite") &&
      site && "storage" in site && site.storage?.kind === "static-global";
  });
  const nativeThreads = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  for (const access of accesses) {
    const row = rawEvents.find((item) => item.tid === nativeThreads.get(access.threadId) && item.seq === access.sequence);
    expect(row).toMatchObject({ pid: trace.bundle.process.nativeId, kind: access.kind, site: access.siteId,
      extra: access.memory!.address, value: access.value });
  }
  expect(new Set(accesses.map((event) => sites.get(event.siteId!)?.language))).toEqual(new Set(["c", "rust"]));
  expect(new Set(accesses.map((event) => event.threadId)).size).toBe(3);
  const graph = orderingGraph(trace, channels, envelope);
  const pairs = accesses.flatMap((first, index) => accesses.slice(index + 1).flatMap((second) => {
    if (first.threadId === second.threadId || (first.kind === "valueread" && second.kind === "valueread")) return [];
    const firstStart = BigInt(first.memory!.address);
    const secondStart = BigInt(second.memory!.address);
    if (firstStart >= secondStart + BigInt(second.memory!.widthBytes) ||
        secondStart >= firstStart + BigInt(first.memory!.widthBytes)) return [];
    const path = orderingPath(graph, first.id, second.id, { remaining: 50_000 }) ??
      orderingPath(graph, second.id, first.id, { remaining: 50_000 });
    if (!path) return [];
    expect(path.some((step) => step.kind === "thread-create" || step.kind === "thread-join")).toBe(true);
    return [[first, second] as const];
  }));
  expect(accesses).toHaveLength(18);
  expect(pairs.length).toBeGreaterThanOrEqual(12);
  const [firstCreateEdge, secondCreateEdge] = handoffs.edges.filter((item) => item.kind === "create");
  const firstWrite = accesses.find((event) => event.kind === "valuewrite" &&
    nativeThreads.get(event.threadId) === firstCreateEdge!.after.tid);
  const secondWrite = accesses.find((event) => event.kind === "valuewrite" &&
    nativeThreads.get(event.threadId) === secondCreateEdge!.after.tid && event.memory?.address === firstWrite?.memory?.address);
  expect(firstWrite).toBeDefined();
  expect(secondWrite).toBeDefined();
  expect(orderingPath(graph, firstWrite!.id, secondWrite!.id, { remaining: 50_000 })?.some((step) => step.kind === "thread-join")).toBe(true);
  expect(orderingPath(graph, secondWrite!.id, firstWrite!.id, { remaining: 50_000 })).toBeNull();
  expect(new Set(pairs.map(([first]) => sites.get(first.siteId!)?.language))).toEqual(new Set(["c", "rust"]));
  const result = analyzeRecordedDataRaces(trace, envelope);
  expect(result.observedAccesses).toBeGreaterThan(0);
  expect(result.evaluatedOccurrences).toBeGreaterThanOrEqual(pairs.length);
  expect(result).toMatchObject({ status: "incomplete", observedAccesses: trace.orderedEvents.filter(isMemoryAccess).length, findings: [] });
  expect(review.checks.find((check) => check.id === "data-race")).toMatchObject({
    status: "incomplete", evaluatedOccurrences: 0, findings: [],
  });

  // A valid lifecycle journal alone cannot prove the pthread provider
  const noProvider = structuredClone(envelope);
  const providerRows = noProvider.rawChannels!.native.text.trimEnd().split("\n")
    .map((line) => JSON.parse(line) as Record<string, string>);
  const receipts = providerRows.filter((row) => row["libcThreadProvider"] === "glibc");
  expect(receipts).toHaveLength(4);
  for (const row of receipts) delete row["libcThreadProvider"];
  noProvider.rawChannels!.native.text = providerRows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  expect(nativeThreadHandoffs(noProvider.rawChannels!.native.text, new Set(trace.bundle.siteMap.map((site) => site.id)),
    trace.bundle.process.nativeId, false).status).toBe("qualified");
  expect(analyzeRecordedDataRaces(trace, noProvider)).toMatchObject({ status: "incomplete", evaluatedOccurrences: 0, findings: [] });
  const reopened = await readRecording(JSON.stringify(noProvider));
  if (!reopened.timeline || !reopened.native) throw new Error("Expected replayed evidence");
  expect(analyzeRecordedDataRaces(reopened.timeline, reopened.native.envelope)).toMatchObject({
    status: "incomplete", evaluatedOccurrences: 0, findings: [],
  });

  // Join receipts cannot add a path without handle custody
  const partial = structuredClone(envelope);
  const partialRows = partial.rawChannels!.native.text.trimEnd().split("\n")
    .map((line) => JSON.parse(line) as Record<string, string>);
  const firstJoin = partialRows.find((row) => row["kind"] === "join-end" && row["libcThreadProvider"] === "glibc");
  if (!firstJoin) throw new Error("Expected a join provider receipt");
  delete firstJoin["libcThreadProvider"];
  partial.rawChannels!.native.text = partialRows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  const partialReopened = await readRecording(JSON.stringify(partial), "supervised");
  const partialResult = analyzeRecordedDataRaces(partialReopened.timeline!, partialReopened.native!.envelope);
  expect(partialResult).toMatchObject({ status: "incomplete", findings: [] });
  expect(partialResult.evaluatedOccurrences).toBeGreaterThan(0);
  expect(partialResult.evaluatedOccurrences).toBeLessThan(result.evaluatedOccurrences);

  // A valid join cannot identify a child created by an unverified provider
  const missingCreate = structuredClone(envelope);
  const createRows = missingCreate.rawChannels!.native.text.trimEnd().split("\n")
    .map((line) => JSON.parse(line) as Record<string, string>);
  const firstCreate = createRows.find((row) => row["kind"] === "thread-create-end" && row["libcThreadProvider"] === "glibc");
  if (!firstCreate) throw new Error("Expected a create provider receipt");
  delete firstCreate["libcThreadProvider"];
  missingCreate.rawChannels!.native.text = createRows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  const missingCreateReopened = await readRecording(JSON.stringify(missingCreate), "supervised");
  const missingCreateResult = analyzeRecordedDataRaces(missingCreateReopened.timeline!, missingCreateReopened.native!.envelope);
  expect(missingCreateResult).toMatchObject({ status: "incomplete", findings: [] });
  expect(missingCreateResult.evaluatedOccurrences).toBeGreaterThan(0);
  expect(missingCreateResult.evaluatedOccurrences).toBeLessThan(pairs.length);

  // Removing certified call sites without join custody fails schema validation; removing both drops custody sites
  const noSites = structuredClone(envelope);
  expect(noSites.compilerInventory?.cThreadHandoffSites).toHaveLength(4);
  delete noSites.compilerInventory!.cThreadHandoffSites;
  delete noSites.compilerInventory!.cJoinHandleCustody;
  const noSitesReopened = await readRecording(JSON.stringify(noSites), "supervised");
  expect(analyzeRecordedDataRaces(noSitesReopened.timeline!, noSitesReopened.native!.envelope)).toMatchObject({
    status: "incomplete", findings: [],
  });
  const noCreateSite = structuredClone(envelope);
  const siteList = noCreateSite.compilerInventory?.cThreadHandoffSites;
  if (!siteList) throw new Error("Expected certified thread sites");
  noCreateSite.compilerInventory!.cThreadHandoffSites = siteList.filter((site) => site.siteId !== firstCreate["site"]);
  const noCreateSiteReopened = await readRecording(JSON.stringify(noCreateSite), "supervised");
  const noCreateSiteResult = analyzeRecordedDataRaces(noCreateSiteReopened.timeline!, noCreateSiteReopened.native!.envelope);
  expect(noCreateSiteResult).toMatchObject({ status: "incomplete", findings: [] });
  expect(noCreateSiteResult.evaluatedOccurrences).toBeGreaterThan(0);

  // An unknown join token leaves independent creation evidence intact
  const changed = structuredClone(envelope);
  const rows = changed.rawChannels!.native.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
  const join = rows.find((row) => row["kind"] === "join-end");
  if (!join) throw new Error("Expected joined worker record");
  join["threadToken"] = "999999";
  changed.rawChannels!.native.text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  const changedReopened = await readRecording(JSON.stringify(changed), "supervised");
  const changedResult = analyzeRecordedDataRaces(changedReopened.timeline!, changedReopened.native!.envelope);
  expect(changedResult).toMatchObject({ status: "incomplete", findings: [] });
  expect(changedResult.evaluatedOccurrences).toBeLessThan(result.evaluatedOccurrences);

  // A different process cannot supply the static identity
  const foreign = structuredClone(envelope);
  const firstRaw = JSON.parse(foreign.rawChannels!.events.text.split("\n")[0]!) as { pid: string };
  firstRaw.pid = "1";
  const lines = foreign.rawChannels!.events.text.split("\n");
  lines[0] = JSON.stringify(firstRaw);
  foreign.rawChannels!.events.text = lines.join("\n");
  expect(qualifiedStaticStorage(trace, foreign).size).toBe(0);
  expect(analyzeRecordedDataRaces(trace, foreign)).toMatchObject({ status: "incomplete", evaluatedOccurrences: 0, findings: [] });
}, 120_000);

test("Orders separate locked objects", async () => {
  const { recording } = await captureQualification("tests/fixtures/native/race/per-object.c");
  if (!recording.timeline || !recording.native?.envelope.rawChannels) throw new Error("Expected native evidence");
  const trace = recording.timeline;
  const envelope = recording.native.envelope;
  const channels = envelope.rawChannels!;
  expect(envelope.observationProfile).toBe("observe");
  expect(channels.tsan).toBeUndefined();
  expect(envelope.compilerInventory?.closedThreadProfile).toBeUndefined();
  const links = nativeMutexLinks(trace, channels, envelope).filter(({ handoff }) => handoff.owner.tid !== handoff.acquire.tid);
  expect(new Set(links.map(({ handoff }) => handoff.lockId)).size).toBe(2);
  const sites = new Map(trace.bundle.siteMap.map((site) => [site.id, site]));
  expect(qualifiedStaticStorage(trace, envelope).size).toBe(0);
  const accesses = trace.orderedEvents.filter((event) => event.siteId && event.memory?.atomicity === "non-atomic" &&
    (event.kind === "valueread" || event.kind === "valuewrite"));
  expect(new Set(accesses.map((event) => sites.get(event.siteId!)?.language))).toEqual(new Set(["c", "rust"]));
  const graph = orderingGraph(trace, channels, envelope);
  const ordered = accesses.flatMap((first, index) => accesses.slice(index + 1).flatMap((second) => {
    if (!first.memory || !second.memory || first.threadId === second.threadId ||
        (first.kind === "valueread" && second.kind === "valueread")) return [];
    const firstStart = BigInt(first.memory.address), secondStart = BigInt(second.memory.address);
    if (firstStart >= secondStart + BigInt(second.memory.widthBytes) ||
        secondStart >= firstStart + BigInt(first.memory.widthBytes)) return [];
    const path = orderingPath(graph, first.id, second.id, { remaining: 50_000 }) ??
      orderingPath(graph, second.id, first.id, { remaining: 50_000 });
    return path?.some((step) => step.kind === "mutex-handoff") &&
      path.every((step) => step.kind === "thread" || step.kind === "mutex-handoff") ? [[first.id, second.id]] : [];
  }));
  expect(ordered.length).toBeGreaterThan(0);
  const result = analyzeRecordedDataRaces(trace, envelope);
  expect(result).toMatchObject({ status: "incomplete", findings: [], reason: expect.stringMatching(/qualified synchronization paths ordered/i) });
  expect(result.observedAccesses).toBe(trace.orderedEvents.filter(isMemoryAccess).length);
  expect(result.observedAccesses).toBeGreaterThan(0);
  expect(result.evaluatedOccurrences).toBeGreaterThanOrEqual(ordered.length);
}, 120_000);

for (const firstLanguage of ["c", "rust"] as const) test(`Orders C and Rust writes to shared bytes ${firstLanguage} first`, async () => {
  const { recording, review, directory } = await captureQualification("tests/fixtures/native/race/c-rust-shared.c", {
    env: { WL_FIRST_WRITER: firstLanguage },
  });
  if (!recording.timeline || !recording.native?.envelope.rawChannels) throw new Error("Expected native evidence");
  const trace = recording.timeline;
  const envelope = recording.native.envelope;
  const channels = envelope.rawChannels!;
  expect(envelope.observationProfile).toBe("observe");
  expect(channels.tsan).toBeUndefined();
  expect(trace.bundle.supervisor).toMatchObject({ termination: "exited", code: "0", completeness: "complete" });
  const sites = new Map(trace.bundle.siteMap.map((site) => [site.id, site]));
  const original = trace.bundle.sources.find((source) => source.id === "original");
  if (!original || !envelope.compilerInventory) throw new Error("Expected original source and compiler inventory");
  const sourceLines = original.text.split("\n");
  const compilerSites = new Map(envelope.compilerInventory.sites.map((site) => [compilerSiteId(site), site]));
  // A later stack copy can contain the same value, so bind each write to its authored function and line
  const findWrite = (language: "c" | "rust", value: string, functionName: string, source: string) =>
    trace.orderedEvents.filter((event) => {
      if (event.kind !== "valuewrite" || event.value !== value || !event.siteId ||
          event.memory?.atomicity !== "non-atomic" || event.memory.widthBytes !== 8) return false;
      const site = sites.get(event.siteId);
      return site?.language === language && site.original?.sourceId === "original" &&
        sourceLines[site.original.range.startLine - 1]?.includes(source) &&
        compilerSites.get(event.siteId)?.functionName === functionName;
    });
  const cWrites = findWrite("c", "101", "c_writer", "shared = UINT64_C(101)");
  const rustWrites = findWrite("rust", "202", "rust_write", "*value = 202");
  expect(cWrites).toHaveLength(1);
  expect(rustWrites).toHaveLength(1);
  const cWrite = cWrites[0]!;
  const rustWrite = rustWrites[0]!;
  expect(cWrite.id).not.toBe(rustWrite.id);
  expect(cWrite.threadId).not.toBe(rustWrite.threadId);
  expect(cWrite.memory?.address).toBe(rustWrite.memory?.address);
  const finalReads = trace.orderedEvents.filter((event) => event.kind === "valueread" && event.siteId &&
    compilerSites.get(event.siteId)?.functionName === "main" &&
    sourceLines[(sites.get(event.siteId)?.original?.range.startLine ?? 0) - 1]?.includes("uint64_t final = shared"));
  expect(finalReads).toHaveLength(1);
  expect(finalReads[0]?.value).toBe(firstLanguage === "c" ? "202" : "101");
  expect(finalReads[0]?.memory?.address).toBe(cWrite.memory?.address);
  const cSite = sites.get(cWrite.siteId!);
  const rustSite = sites.get(rustWrite.siteId!);
  if (!cSite?.original || !rustSite?.original || !original) throw new Error("Expected both original source locations");
  expect(cSite.original.sourceId).toBe("original");
  expect(rustSite.original.sourceId).toBe("original");
  expect(sourceLines[cSite.original.range.startLine - 1]).toContain("shared = UINT64_C(101)");
  expect(sourceLines[rustSite.original.range.startLine - 1]).toContain("*value = 202");

  const nativeThreads = new Map(trace.bundle.threads.map((thread) => [thread.id, thread.nativeId]));
  const raw = channels.events.text.trimEnd().split("\n").map((line) => JSON.parse(line) as {
    pid: string; tid: string; seq: string; observationOrder: string; kind: string; site: string; extra: string; value: string;
  });
  const rawWrite = (event: typeof cWrite) => raw.filter((row) => row.tid === nativeThreads.get(event.threadId) && row.seq === event.sequence);
  const cRaw = rawWrite(cWrite);
  const rustRaw = rawWrite(rustWrite);
  expect(cRaw).toHaveLength(1);
  expect(rustRaw).toHaveLength(1);
  expect(cRaw[0]).toMatchObject({ pid: trace.bundle.process.nativeId, kind: "valuewrite", site: cWrite.siteId,
    extra: cWrite.memory!.address, value: "101" });
  expect(rustRaw[0]).toMatchObject({ pid: trace.bundle.process.nativeId, kind: "valuewrite", site: rustWrite.siteId,
    extra: rustWrite.memory!.address, value: "202" });

  const graph = orderingGraph(trace, channels, envelope);
  const cFirst = orderingPath(graph, cWrite.id, rustWrite.id, { remaining: 50_000 });
  const path = cFirst ?? orderingPath(graph, rustWrite.id, cWrite.id, { remaining: 50_000 });
  expect(cFirst !== null).toBe(firstLanguage === "c");
  const step = path?.find((item) => item.kind === "mutex-handoff");
  if (!step?.handoff) throw new Error("The exact cross-language pair has no qualified mutex handoff");
  const links = nativeMutexLinks(trace, channels, envelope);
  expect(links.some(({ handoff }) => handoff.pid === step.handoff!.pid && handoff.lockId === step.handoff!.lockId &&
    handoff.token === step.handoff!.token)).toBe(true);
  const earlier = cFirst ? cRaw[0]! : rustRaw[0]!;
  const later = cFirst ? rustRaw[0]! : cRaw[0]!;
  expect(step.handoff).toMatchObject({ pid: trace.bundle.process.nativeId,
    owner: { tid: earlier.tid }, acquire: { tid: later.tid } });
  expect(BigInt(earlier.observationOrder)).toBeLessThan(BigInt(step.handoff.release.observationOrder));
  expect(BigInt(later.observationOrder)).toBeGreaterThan(BigInt(step.handoff.acquire.observationOrder));
  const result = analyzeRecordedDataRaces(trace, envelope);
  expect(result).toMatchObject({ status: "incomplete", findings: [],
    reason: expect.stringMatching(/qualified synchronization paths ordered/i) });
  expect(result.evaluatedOccurrences).toBeGreaterThan(0);
  expect(result.observedAccesses).toBe(trace.orderedEvents.filter(isMemoryAccess).length);
  expect(review.checks.find((check) => check.id === "data-race")).toMatchObject({
    status: "incomplete", findings: [], evaluatedOccurrences: 0,
  });
  // Removing the mutex predecessor removes this pair without inventing an order
  const damaged = structuredClone(envelope);
  const journal = damaged.rawChannels!.native.text.trimEnd().split("\n")
    .map((line) => JSON.parse(line) as Record<string, string>);
  const acquired = journal.find((row) => row["kind"] === "lock-acquired" && row["tid"] === step.handoff!.acquire.tid &&
    row["seq"] === step.handoff!.acquire.seq);
  if (!acquired) throw new Error("Expected the successor acquisition record");
  acquired["predecessorToken"] = "999999";
  damaged.rawChannels!.native.text = journal.map((row) => JSON.stringify(row)).join("\n") + "\n";
  expect(nativeMutexLinks(trace, damaged.rawChannels, damaged)).toHaveLength(0);
  const damagedGraph = orderingGraph(trace, damaged.rawChannels, damaged);
  expect(orderingPath(damagedGraph, cWrite.id, rustWrite.id, { remaining: 50_000 })).toBeNull();
  expect(orderingPath(damagedGraph, rustWrite.id, cWrite.id, { remaining: 50_000 })).toBeNull();
  const damagedResult = analyzeRecordedDataRaces(trace, damaged);
  expect(damagedResult).toMatchObject({ status: "incomplete", findings: [] });
  expect(damagedResult.evaluatedOccurrences).toBeLessThan(result.evaluatedOccurrences);
  const reopened = await readRecording(JSON.stringify(damaged));
  if (!reopened.timeline || !reopened.native) throw new Error("Expected replayed evidence");
  expect(analyzeRecordedDataRaces(reopened.timeline, reopened.native.envelope)).toMatchObject({
    status: "incomplete", findings: [], evaluatedOccurrences: 0,
  });
  // Preserve the exact pair and native handoff next to the full CLI recording
  const column = (offset: number) => offset - original.text.lastIndexOf("\n", offset - 1);
  await writeFile(join(directory, "cross-language-evidence.json"), JSON.stringify({
    pid: trace.bundle.process.nativeId,
    c: { id: cWrite.id, tid: cRaw[0]!.tid, seq: cWrite.sequence, observationOrder: cRaw[0]!.observationOrder,
      site: cWrite.siteId, language: "c", source: "original", line: cSite.original.range.startLine,
      column: column(cSite.original.range.start), value: cWrite.value, address: cWrite.memory!.address, width: cWrite.memory!.widthBytes },
    rust: { id: rustWrite.id, tid: rustRaw[0]!.tid, seq: rustWrite.sequence, observationOrder: rustRaw[0]!.observationOrder,
      site: rustWrite.siteId, language: "rust", source: "original", line: rustSite.original.range.startLine,
      column: column(rustSite.original.range.start), value: rustWrite.value, address: rustWrite.memory!.address, width: rustWrite.memory!.widthBytes },
    handoff: step.handoff, observedAccesses: result.observedAccesses, evaluatedOccurrences: result.evaluatedOccurrences,
  }, null, 2) + "\n", { mode: 0o600 });
}, 120_000);

test("Counts shared mutex and create proof once", async () => {
  const source = await readFile("tests/fixtures/native/race/per-object.c", "utf8");
  const joined = source.replace(
    "if (pthread_create(&second, NULL, right_first, NULL) != 0) return 2;\n    if (pthread_join(first, NULL) != 0) return 3;",
    "if (pthread_join(first, NULL) != 0) return 3;\n    if (pthread_create(&second, NULL, right_first, NULL) != 0) return 2;");
  expect(joined).not.toBe(source);
  const serial = joined.replace("    pthread_t second;", "    pthread_t second;\n" +
    "    pthread_mutex_lock(&left_lock);\n    totals.left = 10;\n    pthread_mutex_unlock(&left_lock);");
  expect(serial).not.toBe(joined);
  const { recording } = await captureObserved(serial);
  if (!recording.timeline || !recording.native?.envelope.rawChannels) throw new Error("Expected native evidence");
  const trace = recording.timeline;
  const envelope = recording.native.envelope;
  const storage = qualifiedStaticStorage(trace, envelope);
  expect(storage.size).toBe(0);
  const graph = candidateOrderingGraph(trace, envelope.rawChannels, envelope);
  const mutexGraph = { anchors: graph.anchors, edges: new Map([...graph.edges].map(([id, edges]) =>
    [id, edges.filter((edge) => edge.kind === "thread" || edge.kind === "mutex-handoff")])) };
  const threadGraph = { anchors: graph.anchors, edges: new Map([...graph.edges].map(([id, edges]) =>
    [id, edges.filter((edge) => edge.kind === "thread" || edge.kind === "thread-create" || edge.kind === "thread-join")])) };
  const accesses = trace.orderedEvents.filter((event) => event.memory?.atomicity === "non-atomic" &&
    (event.kind === "valueread" || event.kind === "valuewrite"));
  const mutexPairs = new Set<string>();
  const threadPairs = new Set<string>();
  for (const [index, first] of accesses.entries()) for (const second of accesses.slice(index + 1)) {
    if (first.threadId === second.threadId || (first.kind === "valueread" && second.kind === "valueread")) continue;
    const left = BigInt(first.memory!.address), right = BigInt(second.memory!.address);
    if (left >= right + BigInt(second.memory!.widthBytes) || right >= left + BigInt(first.memory!.widthBytes)) continue;
    const key = JSON.stringify(first.id < second.id ? [first.id, second.id] : [second.id, first.id]);
    const mutexPath = orderingPath(mutexGraph, first.id, second.id, { remaining: 50_000 }) ??
      orderingPath(mutexGraph, second.id, first.id, { remaining: 50_000 });
    if (mutexPath?.filter((step) => step.kind === "mutex-handoff").length === 1) mutexPairs.add(key);
    const threadPath = orderingPath(threadGraph, first.id, second.id, { remaining: 50_000 }) ??
      orderingPath(threadGraph, second.id, first.id, { remaining: 50_000 });
    if (threadPath?.some((step) => step.kind === "thread-create" || step.kind === "thread-join")) threadPairs.add(key);
  }
  expect([...mutexPairs].filter((pair) => threadPairs.has(pair)).length).toBeGreaterThan(0);
  const result = analyzeRecordedDataRaces(trace, envelope);
  expect(result).toMatchObject({ status: "incomplete", findings: [], evaluatedOccurrences: 0 });
}, 120_000);

describe("Catalog control and default qualification", () => {
  test("Finds catalog race and orders catalog control", async () => {
    const fixture = "tests/fixtures/native/mixed/catalog-replay.c";
    const source = await readFile(fixture, "utf8");
    const racing = await captureQualification(fixture);
    expect(racing.stderr).toContain("Automatic review: 1 WitnessLane finding(s).");
    expect(racing.stderr).toContain("TSan not run");
    expect(racing.stderr).toContain("Data race: finding");
    verifyCatalogRecording(racing.recording, source, false);

    const ordered = await captureQualification(fixture, { env: { WL_CATALOG_ORDERED: "1" } });
    expect(ordered.stderr).toContain("Automatic review: findings withheld; raw diagnostics only.");
    expect(ordered.stderr).toContain("TSan not run");
    expect(ordered.stderr).not.toContain("Data race: finding");
    verifyCatalogRecording(ordered.recording, source, true);
  }, 180_000);

  test("Default single execution", async () => {
    const root = process.env["WITNESS_QUALIFICATION_DIR"] ?? createScratch("wl-default-count-");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const count = join(await mkdtemp(join(root, "invocations-")), "count");
    await writeFile(count, "", { mode: 0o600 });
    const runCountSource = join(await mkdtemp(join(root, "source-")), "run-count.c");
    await writeFile(runCountSource, `#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
int main(void) {
    if (getenv("WL_REQUIRE_CORE_LIMIT")) {
        struct rlimit limit;
        if (getrlimit(RLIMIT_CORE, &limit) != 0 || limit.rlim_cur != 0 || limit.rlim_max != 0) return 4;
        puts("core=0");
    }
    const char *path = getenv("WL_COUNT_FILE");
    if (!path) return 1;
    FILE *file = fopen(path, "a");
    if (!file) return 2;
    if (fputs("run\\n", file) == EOF) return 3;
    return fclose(file) != 0;
}
`);
    const { recording, directory } = await captureQualification(runCountSource, {
      env: { WL_COUNT_FILE: count, ...(process.env["WITNESS_QUALIFICATION_NO_TSAN"] === "1" ? { WL_REQUIRE_CORE_LIMIT: "1" } : {}) },
    });
    const receipt = JSON.parse(await readFile(join(directory, "cli.json"), "utf8")) as { command: string[] };
    expect(receipt.command).not.toContain("--no-tsan");
    expect(receipt.command).not.toContain("--tsan");
    expect(receipt.command).not.toContain("--tsan-companion");
    expect(await readFile(count, "utf8")).toBe("run\n");
    if (process.env["WITNESS_QUALIFICATION_DIR"]) expect(relative(root, directory)).toStartWith("run-count.c-");
    expect(recording.native?.envelope.observationProfile).toBe("observe");
    expect(recording.native?.envelope.rawChannels?.tsan).toBeUndefined();
    expect(recording.timeline?.bundle.supervisor).toMatchObject({ termination: "exited", code: "0" });
    if (process.env["WITNESS_QUALIFICATION_NO_TSAN"] === "1") expect(recording.native?.output.stdout).toBe("core=0\n");
  }, 120_000);
});
