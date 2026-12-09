import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { readRecording, type Recording } from "../../../../src/core/recording/index";
import { reviewRecording, reviewSummary } from "../../../../src/core/review/recording";
import { createScratch } from "../../scratch-cleanup";
import { sharedTestCache } from "../observer/cache";
import type { NativeRecordingBundle } from "../../../../src/core/recording/native";
import { expect } from "bun:test";
import { analyzeRecordedDataRaces, type RecordedRaceAnalysis } from "../../../../src/core/race/recorded/analyze";
import { qualifiedStaticStorage, recordedStaticStorageCandidate } from "../../../../src/core/race/recorded/storage";
import type { TraceEvent, ValidatedTrace } from "../../../../src/core/trace";
import { fileURLToPath } from "node:url";
import type { RaceOrdering } from "../../../../src/core/race/recorded/ordering";
import type { recordedRaceQualification } from "../../../../src/core/race/recorded/qualification";

let sharedScratch: string | undefined;

function scratchDirectory(): string {
  if (sharedScratch) return sharedScratch;
  const path = createScratch("wl-qualification-");
  if (process.env["WITNESS_QUALIFICATION_NO_TSAN"] === "1") {
    const cache = join(path, "cache", "witnesslane");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    // A file prevents setup from creating a prepared sanitizer sysroot
    writeFileSync(join(cache, "tsan"), "runtime unavailable\n", { flag: "wx", mode: 0o600 });
  }
  // Share the compiler cache while keeping test viewers and state out of the user's session
  sharedScratch = path;
  return path;
}

export function resolveQualificationCli(): string {
  if (process.env["WITNESS_TEST_CLI"]) return resolve(process.env["WITNESS_TEST_CLI"]);
  const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
  for (const candidate of [join(repoRoot, "target/release/wl"), join(repoRoot, "target/debug/wl")]) {
    if (existsSync(candidate)) return candidate;
  }
  return "wl";
}

export async function captureQualification(source: string, options: {
  env?: Record<string, string>;
  deadline?: number;
} = {}) {
  const scratch = scratchDirectory();
  const root = resolve(process.env["WITNESS_QUALIFICATION_DIR"] || scratch);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const state = await mkdtemp(join(root, basename(source) + "-"));
  const executable = resolveQualificationCli();
  const args = [resolve(source)];
  if (options.deadline !== undefined) args.push("--deadline", String(options.deadline));
  for (const [key, value] of Object.entries(options.env ?? {})) args.push("--env", `${key}=${value}`);
  const command = [executable, ...args];
  const cache = process.env["WITNESS_QUALIFICATION_NO_TSAN"] === "1" ? join(scratch, "cache") : sharedTestCache();
  const child = spawnSync(executable, args, {
    encoding: "utf8", timeout: 120_000 + (options.deadline ?? 10) * 1000, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache,
      DISPLAY: "", WAYLAND_DISPLAY: "" },
  });
  const { stdout, stderr, status, signal } = child;
  const receipt = JSON.stringify({ command, status, signal, stdout, stderr,
    error: child.error?.message }, null, 2) + "\n";
  // Keep the invocation even if output validation or recording import fails
  const receiptPath = join(state, "cli.json");
  await writeFile(receiptPath, receipt, { flag: "wx" });
  if (child.error || status !== 0) {
    throw new Error(`WitnessLane capture failed for ${source}: ${child.error?.message ?? stderr}`);
  }
  const executions = stderr.match(/^Recording one execution\.\.\.$/gm) ?? [];
  if (executions.length !== 1) throw new Error(`Expected one default execution for ${source}: ${stderr}`);
  const runsRoot = join(state, "witnesslane", "runs");
  const runs = (await readdir(runsRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  if (runs.length !== 1) throw new Error(`Expected one retained run for ${source}`);
  const runId = runs[0]!.name;
  const directory = join(runsRoot, runId);
  const path = join(directory, "trace.json");
  if (stdout.trimEnd() !== path || await realpath(path) !== join(await realpath(state), "witnesslane", "runs", runId, "trace.json")) {
    throw new Error(`CLI output does not identify the retained recording for ${source}`);
  }
  const recording = await readRecording(await readFile(path, "utf8"), "supervised");
  if (recording.runId !== runId) throw new Error(`Recording identity differs from its run directory for ${source}`);
  const review = reviewRecording(recording);
  if (process.env["WITNESS_QUALIFICATION_DIR"]) {
    await writeFile(join(directory, "review-summary.json"), JSON.stringify(reviewSummary(review), null, 2) + "\n");
  }
  await rename(receiptPath, join(directory, "cli.json"));
  return { recording, review, stdout, stderr, directory, status, signal };
}

// Keeps the original pointer route and derives a direct custody control
// Preserves the same lock order, mutex modes and thread synchronization

export function directLongMutex(source: string): string {
  const start = source.indexOf("static void *worker(void *argument) {");
  const end = source.indexOf("\nint main(void) {", start);
  const pairs = `    struct Pair first = { &left, &right };
    struct Pair second = blocked ? (struct Pair){ &right, &left } : (struct Pair){ &left, &right };`;
  if (start < 0 || end < 0 || !source.includes(pairs)) throw new Error("Long mutex fixture changed");
  const direct = `static void acquire(int reverse, int second) {
    if (reverse == second) check(pthread_mutex_lock(&left));
    else check(pthread_mutex_lock(&right));
}

static void release(int reverse, int second) {
    if (reverse == second) check(pthread_mutex_unlock(&left));
    else check(pthread_mutex_unlock(&right));
}

static void *worker(void *argument) {
    int reverse = *(const int *)argument;
    acquire(reverse, 0);
    if (recursive) {
        acquire(reverse, 0);
        release(reverse, 0);
    }
    if (blocked) {
        int status = pthread_barrier_wait(&gate);
        if (status != 0 && status != PTHREAD_BARRIER_SERIAL_THREAD) abort();
    }
    acquire(reverse, 1);
    release(reverse, 1);
    release(reverse, 0);
    return NULL;
}
`;
  return (source.slice(0, start) + direct + source.slice(end)).replace(pairs, "    int first = 0;\n    int second = blocked;");
}

// Checks recorded catalog accesses and their native ordering evidence


function access(trace: ValidatedTrace, storage: ReadonlyMap<string, string>,
  kind: TraceEvent["kind"], outer: string): TraceEvent {
  const callables = new Map(trace.bundle.callables.map((item) => [item.id, item.name]));
  const calls = new Map(trace.bundle.calls.map((item) => [item.id, item]));
  const matches = trace.orderedEvents.filter((event) => {
    if (event.kind !== kind || !event.callId || !event.memory || !storage.has(event.id)) return false;
    const inner = calls.get(event.callId);
    const parent = inner?.parentId ? calls.get(inner.parentId) : undefined;
    return callables.get(parent?.callableId ?? "") === outer;
  });
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

export function verifyCatalogRecording(recording: Recording, source: string, ordered: boolean): void {
  if (!recording.timeline || !recording.native) throw new Error("Expected native evidence");
  const trace = recording.timeline;
  expect(recording.native.output.stdout).toBe("catalog replay complete\n");
  expect(recording.native.envelope.observationProfile).toBe("observe");
  expect(recording.native.envelope.rawChannels?.tsan).toBeUndefined();
  const supervised = recording.native.provenance === "supervised";
  const storage = supervised ? qualifiedStaticStorage(trace, recording.native.envelope)
    : recordedStaticStorageCandidate(trace, recording.native.envelope);
  const read = access(trace, storage, "valueread", "check_manifest");
  const write = access(trace, storage, "valuewrite", "flush_checkpoint");
  expect(storage.get(read.id)).toBe(storage.get(write.id));
  expect(read.threadId).not.toBe(write.threadId);
  expect(read.memory).toMatchObject({ address: write.memory?.address, widthBytes: 4, atomicity: "non-atomic" });
  for (const event of [read, write]) {
    const site = trace.bundle.siteMap.find((item) => item.id === event.siteId);
    expect(site?.original?.sourceId).toBe("original");
    const line = site?.original?.range.startLine;
    expect(source.split("\n")[(line ?? 0) - 1]).toContain("catalog_stamp");
  }
  const result = analyzeRecordedDataRaces(trace, recording.native.envelope);
  const check = reviewRecording(recording).checks.find(({ id }) => id === "data-race");
  const excluded = trace.orderedEvents.filter((event) => event.memory && !storage.has(event.id));
  if (!supervised) {
    expect(result.findings).toEqual([]);
    expect(check?.findings).toEqual([]);
    return;
  }
  expect(result.evaluatedOccurrences).toBe(7);
  if (ordered) {
    expect(result.findings).toEqual([]);
    expect(check?.findings).toEqual([]);
    expect(recording.native.envelope.raceOrdering).toBeUndefined();
  } else {
    expect(check?.excludedAccessSites?.reduce((count, site) => count + site.count, 0)).toBe(excluded.length);
    expect(check?.excludedAccessSites?.map((site) => site.siteId).sort()).toEqual([...new Set(excluded.map((event) => event.siteId))].sort());
    expect(result.status).toBe("finding");
    expect(result.findings).toHaveLength(1);
    expect(new Set([result.findings[0]!.firstEventId, result.findings[0]!.secondEventId]))
      .toEqual(new Set([read.id, write.id]));
    expect(check?.status).toBe("finding");
    expect(check?.findings).toHaveLength(1);
    expect(new Set(check?.findings[0]?.eventIds)).toEqual(new Set([read.id, write.id]));
    const ordering = recording.native.envelope.raceOrdering ?? recording.native.unqualifiedRaceOrdering;
    const explanation = ordering?.findings.find((item) => item.firstEventId === result.findings[0]!.firstEventId &&
      item.secondEventId === result.findings[0]!.secondEventId);
    expect(explanation?.nodes).toHaveLength(5);
    expect(explanation?.edges).toHaveLength(5);
    if (!ordering || !explanation) throw new Error("Expected retained ordering");
    const node = (id: string) => explanation.nodes.findIndex((item) => item.kind === "access" && item.eventId === id);
    const join = explanation.nodes.findIndex((item) => item.kind === "handoff" && ordering.handoffs[item.handoff]?.kind === "join");
    const reaches = (from: number, to: number) => {
      const visited = new Set([from]);
      for (const current of visited) for (const edge of explanation.edges) if (edge.from === current) visited.add(edge.to);
      return visited.has(to);
    };
    expect(node(read.id)).toBeGreaterThanOrEqual(0);
    expect(node(write.id)).toBeGreaterThanOrEqual(0);
    expect(join).toBeGreaterThanOrEqual(0);
    expect(reaches(node(write.id), join)).toBe(true);
    expect(reaches(node(read.id), join)).toBe(false);
    expect(reaches(node(read.id), node(write.id))).toBe(false);
    expect(reaches(node(write.id), node(read.id))).toBe(false);
    expect(explanation.edges.flatMap((edge) => edge.via).length).toBeGreaterThan(0);
    for (const reference of explanation.edges.flatMap((edge) => edge.via)) {
      const handoff = ordering.handoffs[reference];
      expect(trace.bundle.siteMap.some((site) => site.id === handoff?.before.site)).toBe(true);
      expect(trace.bundle.siteMap.some((site) => site.id === handoff?.after.site)).toBe(true);
    }
  }
}

// Runs guarded wrapper checks in a separate synthetic reference process


export interface RaceReferenceResult {
  readonly analysis: RecordedRaceAnalysis;
  readonly ordering?: RaceOrdering;
  readonly storedOrdering?: RaceOrdering;
  readonly serialized?: string;
  readonly checks: ReturnType<typeof reviewRecording>["checks"];
  readonly findings: ReturnType<typeof reviewRecording>["findings"];
  readonly summary: ReturnType<typeof reviewSummary>;
  readonly qualification: ReturnType<typeof recordedRaceQualification>;
}

export function raceReference(evidence: NativeRecordingBundle, prepare = false): RaceReferenceResult {
  const args = [fileURLToPath(new URL("./race-reference.ts", import.meta.url)), "--inspect"];
  if (prepare) args.push("--prepare");
  const run = spawnSync(process.execPath, args, {
    input: JSON.stringify(evidence), encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(run.stderr || "Reference process failed");
  return JSON.parse(run.stdout) as RaceReferenceResult;
}
