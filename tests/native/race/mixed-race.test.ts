// What: Tests native data-race admission, C-hosted Rust positives, custody rejection, and mixed mutex ordering.
// Why: Exercises real compiled C/Rust binaries and race analyzers to verify sound qualification and fail-closed custody checks.
// Expected: Unordered mixed accesses are detected in candidate models; damaged custody or ordered handoffs withhold race findings.

import { beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { nativeMutexLinks } from "../../../src/core/mutex/native/order";
import { candidateOrderingGraph } from "../../../src/core/ordering/candidates";
import { orderingPath } from "../../../src/core/ordering/graph";
import { analyzeNativeRaces } from "../../../src/core/race/native/analyze";
import { analyzeRecordedDataRaces } from "../../../src/core/race/recorded/analyze";
import { recordedNativeRaceModelCandidate } from "../../../src/core/race/recorded/native-model";
import { buildRaceOrdering, raceOrderingCandidate } from "../../../src/core/race/recorded/ordering";
import { raceQualificationCandidate, recordedRaceQualification } from "../../fixtures/qualification/race";
import { readRecording } from "../../../src/core/recording/index";
import type { NativeRecordingBundle } from "../../../src/core/recording/native";
import type { TraceEvent } from "../../../src/core/trace";
import { captureObserved } from "../../fixtures/tools/observer/capture";

describe("Mixed race admission", () => {
  let serial: NativeRecordingBundle;

  beforeAll(async () => {
    const source = (await readFile("tests/fixtures/native/threads/rust-leaf.c", "utf8"))
      .replace("COUNTER = COUNTER + 1", "COUNTER = 1");
    const { recording } = await captureObserved(source);
    if (!recording.native) throw new Error("Expected mixed native evidence");
    serial = recording.native.envelope;
  }, 120_000);

  function unorderedModel(): NativeRecordingBundle {
    const model = structuredClone(serial);
    const journal = model.rawChannels!.native;
    const rows = journal.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
    const pid = model.timeline.process.nativeId;
    const parent = rows.filter((row) => row["tid"] === pid);
    if (parent.map((row) => row["kind"]).join(",") !==
        "thread-create-start,thread-create-end,join-start,join-end,thread-create-start,thread-create-end,join-start,join-end") {
      throw new Error("Expected the serial two-worker history");
    }
    const reordered = [parent[0]!, parent[1]!, parent[4]!, parent[5]!, parent[2]!, parent[3]!, parent[6]!, parent[7]!];
    const orders = parent.map((row) => row["observationOrder"]!);
    let index = 0;
    for (const [position, row] of rows.entries()) {
      if (row["tid"] !== pid) continue;
      const next = reordered[index]!;
      next["seq"] = String(index + 1);
      next["observationOrder"] = orders[index]!;
      rows[position] = next;
      index++;
    }
    journal.text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    return model;
  }

  test("Evaluates serial Rust leaf writes", async () => {
    expect(serial.compilerInventory?.cThreadCustody?.rustSourceSha256).toBeDefined();
    expect(serial.rawChannels?.tsan).toBeUndefined();
    const recording = await readRecording(JSON.stringify(serial));
    if (!recording.timeline || !recording.native) throw new Error("Expected native evidence");
    // A joined pair is still evaluated even when whole-program coverage is incomplete
    const review = analyzeRecordedDataRaces(recording.timeline, recording.native.envelope);
    expect(review).toMatchObject({ status: "incomplete", findings: [] });
    expect(review.evaluatedOccurrences).toBeGreaterThan(0);
    const candidate = recordedNativeRaceModelCandidate(recording.timeline, recording.native.envelope);
    if (!candidate || "coverageGap" in candidate) throw new Error("Expected candidate race model");
    expect(analyzeNativeRaces(candidate.input)).toMatchObject({ status: "no-witness", evaluatedPairs: 1, findings: [] });
    expect(buildRaceOrdering(recording.timeline, recording.native.envelope)).toBeUndefined();
  });

  test("Finds a modeled unordered Rust pair", async () => {
    const model = unorderedModel();
    const recording = await readRecording(JSON.stringify(model));
    if (!recording.timeline || !recording.native) throw new Error("Expected modeled evidence");
    expect(analyzeRecordedDataRaces(recording.timeline, recording.native.envelope).findings.length).toBeGreaterThan(0);
    const candidate = recordedNativeRaceModelCandidate(recording.timeline, recording.native.envelope);
    if (!candidate || "coverageGap" in candidate) throw new Error("Expected candidate race model");
    const race = analyzeNativeRaces(candidate.input);
    expect(race).toMatchObject({
      status: "findings", evaluatedPairs: 1,
      findings: [{ firstSite: expect.stringMatching(/^g-r-writeaddr/), secondSite: expect.stringMatching(/^g-r-writeaddr/) }],
    });
    const ordering = raceOrderingCandidate(candidate.input, candidate.handoffs);
    expect(ordering?.findings).toHaveLength(1);
    model.raceOrdering = ordering;
    const reopened = await readRecording(JSON.stringify(model));
    expect(reopened.native?.unqualifiedRaceOrdering).toEqual(ordering);
  });

  test("Withholds a modeled race when custody is damaged", async () => {
    const model = unorderedModel();
    const baseline = await readRecording(JSON.stringify(model));
    if (!baseline.timeline || !baseline.native) throw new Error("Expected modeled timeline");
    const baselineCandidate = recordedNativeRaceModelCandidate(baseline.timeline, baseline.native.envelope);
    if (!baselineCandidate || "coverageGap" in baselineCandidate) throw new Error("Expected candidate race model");
    const ordering = raceOrderingCandidate(baselineCandidate.input, baselineCandidate.handoffs);
    if (!ordering) throw new Error("Expected modeled race ordering");
    for (const damage of ["custody", "rust-hash", "root-provider", "join-provider", "thread-token", "truncated-journal", "tsan", "fence"] as const) {
      const changed = structuredClone(model);
      const inventory = changed.compilerInventory!;
      if (damage === "custody") delete inventory.cThreadCustody;
      if (damage === "rust-hash") inventory.cThreadCustody!.rustSourceSha256 = "0".repeat(64);
      if (damage === "root-provider") {
        const rows = changed.rawChannels!.events.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
        delete rows.find((row) => row["kind"] === "threadstart" && row["pid"] === row["tid"])!["libcThreadProvider"];
        changed.rawChannels!.events.text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
      }
      if (damage === "join-provider" || damage === "thread-token") {
        const rows = changed.rawChannels!.native.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, string>);
        const row = rows.find((item) => item["kind"] === "join-end")!;
        if (damage === "thread-token") row["threadToken"] = "999999";
        else delete row["libcThreadProvider"];
        changed.rawChannels!.native.text = rows.map((item) => JSON.stringify(item)).join("\n") + "\n";
      }
      if (damage === "truncated-journal") changed.rawChannels!.native.truncated = true;
      if (damage === "tsan") changed.observationProfile = "observe-tsan";
      if (damage === "fence") inventory.skipped.push({ language: "rust", functionName: "rust_step", line: 1, column: 1,
        operation: "atomic-fence", reason: "unsupported-operation" });
      const damagedCandidate = recordedNativeRaceModelCandidate(baseline.timeline, changed);
      expect(!damagedCandidate || "coverageGap" in damagedCandidate ? [] : analyzeNativeRaces(damagedCandidate.input).findings, damage).toEqual([]);
      expect(buildRaceOrdering(baseline.timeline, changed), damage).toBeUndefined();
      if (damage === "join-provider" || damage === "thread-token" || damage === "fence") {
        await expect(readRecording(JSON.stringify({ ...changed, raceOrdering: ordering }))).rejects.toThrow(/ordering/i);
      }
    }
  });
});

describe("Mixed race native positive", () => {
  const cHostedRaceSource = `#include <pthread.h>
#include <stdlib.h>
static int race_mode;
extern void rust_step(void);
static void *first_worker(void *unused) { (void)unused; if (race_mode) rust_step(); return NULL; }
static void *second_worker(void *unused) { (void)unused; rust_step(); return NULL; }
int main(void) {
    const char *mode = getenv("WL_RACE");
    race_mode = mode != NULL && mode[0] == '1' && mode[1] == '\\0';
    pthread_t first, second;
    if (pthread_create(&first, NULL, first_worker, NULL) != 0) return 1;
    if (!race_mode) rust_step();
    if (pthread_create(&second, NULL, second_worker, NULL) != 0) return 2;
    if (pthread_join(first, NULL) != 0) return 3;
    if (pthread_join(second, NULL) != 0) return 4;
    return 0;
}
/*
static mut COUNTER: u32 = 0;
#[unsafe(no_mangle)]
pub extern "C" fn rust_step() { unsafe { COUNTER = 1; } }
*/
`;

  test("Qualifies C hosted Rust race and rejects escaping environment", async () => {
    const faulty = await captureObserved(cHostedRaceSource, { WL_RACE: "1" });
    const control = await captureObserved(cHostedRaceSource);
    if (!faulty.recording.timeline || !faulty.recording.native || !control.recording.timeline || !control.recording.native) {
      throw new Error("Expected native recordings");
    }
    expect(faulty.inventory.cThreadCustody?.rustSourceSha256).toBeDefined();
    expect(analyzeRecordedDataRaces(faulty.recording.timeline, faulty.recording.native.envelope).findings.length).toBeGreaterThan(0);
    expect(recordedRaceQualification(faulty.recording.timeline, faulty.recording.native.envelope)).toBeNull();
    const faultyModel = recordedNativeRaceModelCandidate(faulty.recording.timeline, faulty.recording.native.envelope);
    const controlModel = recordedNativeRaceModelCandidate(control.recording.timeline, control.recording.native.envelope);
    if (!faultyModel || "coverageGap" in faultyModel || !controlModel || "coverageGap" in controlModel) {
      throw new Error("Expected candidate race models");
    }
    expect(analyzeNativeRaces(faultyModel.input)).toMatchObject({
      status: "findings",
      findings: [expect.objectContaining({ firstSite: expect.stringMatching(/^g-r-writeaddr-/), secondSite: expect.stringMatching(/^g-r-writeaddr-/) })],
    });
    expect(analyzeNativeRaces(controlModel.input)).toMatchObject({ status: "no-witness", findings: [] });
    const positivePairs = raceQualificationCandidate(faulty.recording.timeline, faulty.recording.native.envelope, faultyModel);
    const controlPairs = raceQualificationCandidate(control.recording.timeline, control.recording.native.envelope, controlModel);
    const unordered = positivePairs?.pairs.filter((pair) => !pair.ordered && pair.languages.join("/") === "rust/rust") ?? [];
    const ordered = controlPairs?.pairs.filter((pair) => pair.ordered && pair.languages.join("/") === "rust/rust") ?? [];
    const endpoints = (key: string) => JSON.stringify((JSON.parse(key) as { endpoints: string[] }).endpoints);
    expect(unordered.length).toBeGreaterThan(0);
    expect(ordered.map((pair) => endpoints(pair.key))).toContain(endpoints(unordered[0]!.key));

    const escaped = cHostedRaceSource
      .replace("static int race_mode;", "static int race_mode;\nstatic const char *escaped_mode;")
      .replace("    race_mode = mode", "    escaped_mode = mode;\n    race_mode = mode");
    const escapedCapture = await captureObserved(escaped);
    expect(escapedCapture.inventory.cThreadCustody).toBeUndefined();
    expect(recordedRaceQualification(escapedCapture.recording.timeline!, escapedCapture.recording.native!.envelope)).toBeNull();
  }, 120_000);
});

describe("Mixed race ordering", () => {
  test("Orders mixed mutex accesses", async () => {
    const source = await readFile("tests/fixtures/native/race/wide-shared.c", "utf8");
    const { recording, inventory, stdout } = await captureObserved(source, {}, {}, { recordBinaryHash: true });
    expect(stdout).toBe("inbound=100000000000023 outbound=900000000000025\n");
    if (!recording.timeline || !recording.native?.envelope.rawChannels) throw new Error("Expected native evidence");
    const { timeline } = recording;
    const { envelope } = recording.native;
    const channels = envelope.rawChannels!;
    expect(channels.tsan).toBeUndefined();
    expect(inventory.closedThreadProfile).toBeUndefined();
    const handoff = nativeMutexLinks(timeline, channels, envelope).find((link) => link.handoff.owner.tid !== link.handoff.acquire.tid);
    if (!handoff) throw new Error("Expected a qualified mutex handoff");
    const graph = candidateOrderingGraph(timeline, channels, envelope);
    const sites = new Map(timeline.bundle.siteMap.map((site) => [site.id, site]));
    const accesses = timeline.orderedEvents.filter((event) => event.memory?.atomicity === "non-atomic" && event.siteId &&
      (event.kind === "valueread" || event.kind === "valuewrite"));
    const overlaps = (first: TraceEvent, second: TraceEvent): boolean => {
      if (!first.memory || !second.memory || first.threadId === second.threadId ||
          (first.kind === "valueread" && second.kind === "valueread")) return false;
      const left = BigInt(first.memory.address), right = BigInt(second.memory.address);
      return left < right + BigInt(second.memory.widthBytes) && right < left + BigInt(first.memory.widthBytes);
    };
    const pairs = accesses.flatMap((first) => accesses.flatMap((second) => {
      if (!overlaps(first, second) || sites.get(first.siteId!)?.language !== "c" || sites.get(second.siteId!)?.language !== "rust") return [];
      const path = orderingPath(graph, first.id, second.id, { remaining: 20_000 }) ??
        orderingPath(graph, second.id, first.id, { remaining: 20_000 });
      return path?.some((step) => step.kind === "mutex-handoff") ? [[first, second] as const] : [];
    }));
    expect(pairs.length).toBeGreaterThan(0);
    // The runtime must account for the independently identified cross-language pairs
    const review = analyzeRecordedDataRaces(timeline, envelope);
    expect(review).toMatchObject({ status: "incomplete", findings: [] });
    expect(review.evaluatedOccurrences).toBeGreaterThanOrEqual(pairs.length);
  }, 120_000);
});
