// What: Tests native KVM worker launch, corpus scenarios, capacity/cancellation, cleanup, and zombie-leader deadlocks.
// Why: Exercises real KVM guest builds and captures across C/Rust fixtures to catch worker, protocol, or deadlock regressions.
// Expected: Corpus scenarios produce exact check, race, and wait-cycle evidence; build errors and busy locks fail closed.

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCapturePlan } from "../../../src/core/capture/index";
import { compilerSiteId } from "../../../src/core/capture/compiler-inventory";
import { validateRecording } from "../../../src/core/recording/index";
import { type ValidatedNativeTrace, assessRetainedNativeWaitSample } from "../../../src/core/recording/native";
import { reviewTimeline } from "../../../src/core/review/recording";
import { createInspectionService } from "../../../src/server/inspect";
import { createCaptureWorker } from "../../../src/server/worker/capture/run";
import { captureThroughApi, expectGuestBuildReceipt } from "../../fixtures/server/capture";
import { assertUnqualifiedCallbackCycle } from "../../fixtures/tools/observer/probes";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const parser = new URL("../../../src/server/parser-child.ts", import.meta.url);

describe("KVM worker", () => {
  const available = createCaptureWorker().available;
  type Scenario = "check" | "race" | "self" | "cycle" | "join";
  const scenarios: readonly { name: string; kind: Scenario }[] = [
    { name: "lost_update", kind: "check" },
    { name: "data_race", kind: "race" },
    { name: "callback_reentry", kind: "self" },
    { name: "lock_order", kind: "cycle" },
    { name: "shutdown_cycle", kind: "join" },
  ];

  function failedCheck(trace: ValidatedNativeTrace, host: "c" | "rust", source: string): void {
    const check = trace.bundle.events.find((event) => event.kind === "check" && event.passed === false);
    expect(check).toBeDefined();
    expect(check?.value).toBe("0");
    expect(check?.expected).toBe("1");
    const site = trace.bundle.siteMap.find((item) => item.id === check?.siteId);
    expect(site?.language).toBe(host);
    expect(site?.original?.sourceId).toBe("original");
    if (!site?.original) throw new Error("Missing the original check range");
    expect(source.slice(site.original.range.start, site.original.range.end)).toMatch(host === "c" ? /==/ : /assert_eq!/);
  }

  function raceEvidence(trace: ValidatedNativeTrace): void {
    const report = trace.reports.find((item) => item.kind === "data-race");
    if (!report || report.kind !== "data-race") throw new Error("Missing the ThreadSanitizer report");
    expect(report.producer).toBe("ThreadSanitizer");
    expect(report.raw).toContain("WARNING: ThreadSanitizer: data race");
    expect(trace.envelope.rawChannels?.tsan?.text).toContain(report.raw);
    expect(report.accesses).toHaveLength(2);
    const languages = new Set(report.accesses.flatMap((item) => item.frames.map((frame) => frame.sourceId)));
    expect(languages.has("c") && languages.has("rust")).toBe(true);
  }

  function waitEvidence(trace: ValidatedNativeTrace, length: number): void {
    const snapshot = trace.envelope.waitSnapshot;
    const sample = assessRetainedNativeWaitSample(trace.envelope);
    if (!snapshot || sample?.kind !== "cycle" || sample.cycles.length !== 1) throw new Error("Missing frozen wait cycle");
    expect(snapshot).toMatchObject({ runId: trace.bundle.runId, producer: "linux-futex-snapshot", producerVersion: "1" });
    const cycle = sample.cycles[0]!;
    expect(cycle.edges).toHaveLength(length);
    const review = reviewTimeline(trace, trace.envelope);
    expect(review.checks.find(({ id }) => id === "mutex-deadlock")).toMatchObject({ status: "incomplete", findings: [] });
    expect(review.findings.filter((finding) => finding.kind === "native" && finding.checkId === "mutex-deadlock"))
      .toMatchObject([{ qualification: "process-unproved", detail: { kind: "wait-cycle", cycle } }]);
    const inventory = trace.envelope.compilerInventory!;
    for (const edge of cycle.edges) {
      for (const id of [edge.requestSite, edge.acquisitionSite]) {
        const site = trace.bundle.siteMap.find((item) => item.id === id);
        expect(site?.original?.sourceId).toBe("original");
        if (edge.mode === "rust-std-mutex") {
          expect(inventory.sites.find((item) => compilerSiteId(item) === id)).toMatchObject({ kind: "rust-mutex", language: "rust" });
        } else {
          expect(site?.language).toBe("c");
        }
      }
      expect(edge.waiterTid === edge.ownerTid).toBe(length === 1);
    }
    const evidence = JSON.parse(snapshot.raw) as { snapshot: { tasks: { state: string }[] }; futexWords: unknown[] };
    expect(evidence.snapshot.tasks.every((task) => task.state === "T" || task.state === "t")).toBe(true);
    expect(evidence.futexWords.length).toBeGreaterThanOrEqual(length);
  }

  for (const host of ["c", "rust"] as const) for (const scenario of scenarios) {
    const path = host === "c" ? `tests/fixtures/samples/CinRust/${scenario.name}/${scenario.name}.c` : `tests/fixtures/samples/RustInC/${scenario.name}/${scenario.name}.rs`;
    test(`KVM API ${host} ${scenario.name}`, async () => {
      const source = await readFile(join(root, path), "utf8");
      const profile = scenario.kind === "race" ? "observe-tsan" : "observe";
      const { inspection, job, trace } = await captureThroughApi(source, "recording", profile);
      expect(inspection.canonicalText).toBe(source);
      expect(trace.envelope.observationProfile).toBe(profile);
      expectGuestBuildReceipt(trace.envelope, job.id, { host, c: true, rust: true, profile });
      if (scenario.kind === "check") {
        expect(job.outcome?.kind).toBe("incomplete");
        failedCheck(trace, host, source);
      } else if (scenario.kind === "race") {
        expect(job.outcome?.kind).toBe("incomplete");
        raceEvidence(trace);
      } else if (scenario.kind === "cycle" && host === "c") {
        assertUnqualifiedCallbackCycle(trace, job.outcome?.kind);
      } else if (scenario.kind === "self" || scenario.kind === "cycle") {
        expect(["deadline", "signaled", "incomplete"]).toContain(job.outcome?.kind ?? "");
        waitEvidence(trace, scenario.kind === "self" ? 1 : 2);
      } else {
        expect(["deadline", "signaled", "incomplete"]).toContain(job.outcome?.kind ?? "");
        expect(trace.bundle.supervisor.completeness).toBe("incomplete");
      }
    }, 150_000);
  }

  test("KVM API passing control", async () => {
    const source = await readFile(join(root, "tests/fixtures/native/mixed/atomic-control.rs"), "utf8");
    const { job, trace } = await captureThroughApi(source);
    expect(trace.envelope.observationProfile).toBe("observe");
    expect(trace.envelope.rawChannels?.tsan).toBeUndefined();
    expect(job.outcome?.kind).toBe("incomplete");
    expect(trace.bundle.events.some((event) => event.kind === "check" && event.passed === true)).toBe(true);
    expect(trace.reports).toHaveLength(0);
    expectGuestBuildReceipt(trace.envelope, job.id, { host: "rust", c: true, rust: true });
  }, 150_000);

  test("KVM compilation failure and observer requirement", async () => {
    const failed = await captureThroughApi("int main(void) { return missing_variable; }\n", "build-failure");
    expect(failed.job.error?.code).toBe("BUILD_FAILED");
    expect(failed.job.error?.message).toMatch(/missing_variable|Compilation failed/i);

    const noProbe = '#include <stdio.h>\nint main(void) {\n#ifdef atomic_load\n    puts("WRONG");\n#else\n    puts("FALLBACK");\n#endif\n    return 0;\n}\n';
    const unsupported = await captureThroughApi(noProbe, "unsupported");
    expect(unsupported.job.error?.message).toContain("Source probes unavailable");
  }, 150_000);

  test.skipIf(!available)("KVM cancellation releases capacity", async () => {
    const source = await readFile(join(root, "tests/fixtures/samples/CinRust/lost_update/lost_update.c"), "utf8");
    const inspections = createInspectionService({ parserChildUrl: parser, parseTimeoutMs: 2000, snapshotTtlMs: 60_000 });
    try {
      const plan = createCapturePlan(await inspections.inspect({ text: source }), crypto.randomUUID());
      const controller = new AbortController();
      const worker = createCaptureWorker();
      const stopped = await worker.capture(plan, { signal: controller.signal, onPhase: (phase) => { if (phase === "compiling") controller.abort(); } });
      expect(stopped.outcome.kind).toBe("canceled");
      const nextPlan = { ...plan, runId: crypto.randomUUID() };
      const next = await worker.capture(nextPlan, { signal: new AbortController().signal, onPhase: () => {} });
      expect(next.error).toBeNull();
      const recording = await validateRecording(next.recording!, "supervised");
      expect(recording.kind).toBe("native");
    } finally { await inspections.stop(); }
  }, 120_000);

  test.skipIf(!available)("KVM occupied capacity lock", async () => {
    const source = await readFile(join(root, "tests/fixtures/samples/CinRust/lost_update/lost_update.c"), "utf8");
    const inspections = createInspectionService({ parserChildUrl: parser, parseTimeoutMs: 2000, snapshotTtlMs: 60_000 });
    try {
      const plan = createCapturePlan(await inspections.inspect({ text: source }), crypto.randomUUID());
      const lock = join(root, ".local-runs/worker/capacity.lock");
      const holder = spawn("/usr/bin/flock", ["--nonblock", "--no-fork", lock, process.execPath, "-e", 'console.log("locked"); setTimeout(() => {}, 30000);'], { stdio: ["ignore", "pipe", "ignore"] });
      const closed = new Promise<number | null>((resolve) => holder.once("close", resolve));
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Lock holder did not start")), 3000);
          holder.stdout.once("data", (data: Buffer) => {
            clearTimeout(timer);
            if (data.toString().trim() === "locked") resolve();
            else reject(new Error("Lock holder sent an invalid reply"));
          });
          holder.once("error", (error) => { clearTimeout(timer); reject(error); });
          holder.once("close", () => { clearTimeout(timer); reject(new Error("Lock holder exited early")); });
        });
        const phases: string[] = [];
        const result = await createCaptureWorker().capture(plan, { signal: new AbortController().signal, onPhase: (phase) => phases.push(phase) });
        expect(result).toEqual({ recording: null, outcome: { kind: "incomplete" }, error: { code: "WORKER_BUSY", message: "Another capture is running. Wait for it to finish and try again." } });
        expect(phases).toEqual([]);
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGTERM");
        await closed;
      }
    } finally { await inspections.stop(); }
  }, 30_000);
});

describe("KVM cleanup", () => {
  test.skipIf(!createCaptureWorker().available)("cleanup preserves evidence", async () => {
    const child = spawn(process.execPath, ["run", "tests/fixtures/server/children/capture-worker-cleanup-kvm.ts"], {
      cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 110_000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
    } finally { clearTimeout(timeout); }
  }, 120_000);
});

describe("KVM deadlock", () => {
  test.skipIf(!createCaptureWorker().available)("Zombie leader cycle", async () => {
    const source = await readFile(join(root, "tests/fixtures/native/waits/zombie-wait.c"), "utf8");
    const { job, trace } = await captureThroughApi(source, "recording", "observe");
    const sample = assessRetainedNativeWaitSample(trace.envelope);
    const review = reviewTimeline(trace, trace.envelope);
    expect(review.checks.find(({ id }) => id === "mutex-deadlock")).toMatchObject({ status: "incomplete", findings: [] });
    expect(["deadline", "signaled", "incomplete"]).toContain(job.outcome?.kind ?? "");
    const snapshot = trace.envelope.waitSnapshot;
    if (!snapshot || sample?.kind !== "cycle") throw new Error("Missing validated frozen wait cycle");
    expect(sample.cycles).toHaveLength(1);
    expect(sample.cycles[0]?.edges).toHaveLength(2);
    const evidence = JSON.parse(snapshot.raw) as { snapshot: { pid: number; tasks: { tid: number; state: string }[] } };
    expect(evidence.snapshot.tasks.some(({ tid, state }) => tid === evidence.snapshot.pid && state === "Z")).toBe(true);
    expect(evidence.snapshot.tasks.every(({ state }) => state === "Z" || state === "T" || state === "t")).toBe(true);
  }, 150_000);
});
