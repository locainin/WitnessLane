// What: Tests workspace state reducer, run history, auto-inspect, and layout.
// Why: Protects the src/core/capture/index, src/core/recording/index, src/core/source/protocol, and src/web/workspace invariants.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import type { CaptureJob } from "../../../src/core/capture/index";
import { readRecording, recordingEvidence } from "../../../src/core/recording/index";
import type { Inspection } from "../../../src/core/source/protocol";
import { AutoInspect } from "../../../src/web/workspace/auto-inspect";
import { paneSizeAfterMove } from "../../../src/web/workspace/layout";
import { type WorkerState, type WorkspaceRun, type WorkspaceState, createWorkspaceState, selectedRun, workspaceReducer } from "../../../src/web/workspace/state";
import { fixture, recordingJson } from "../../fixtures/core/trace";

const text = recordingJson(await fixture());
const recording = await readRecording(text);
const original = recordingEvidence(recording).bundle.sources[0]!;
const run: WorkspaceRun = {
  key: "run-a", runId: recordingEvidence(recording).bundle.runId, revision: null, source: original.text,
  recording, text, name: "run-a.json", provenance: "imported", workerGeneration: null, capturePlanId: null,
};
const inspection: Inspection = {
  id: "9c9e2446-1ed0-4a47-89c3-cfdc89970e06", provenance: "source", sourceHash: original.sha256,
  submittedText: original.text, canonicalText: original.text, regions: [], functions: [], relationships: [],
  resources: [], accesses: [], bindings: [], diagnostics: [], limitations: [],
  detection: { status: "resolved", languages: ["c", "rust"], entryPoint: { kind: "c", functionIds: [], reason: "" },
    metrics: { attempts: 1, parsedBytes: new TextEncoder().encode(original.text).byteLength } },
};
const generation = "a".repeat(64);
const capturePlanId = "f19153fd-7575-4387-9dbc-bf1999994413";
const job: CaptureJob = {
  id: recordingEvidence(recording).bundle.runId, inspectionId: inspection.id, sourceHash: inspection.sourceHash,
  phase: "ready", outcome: { kind: "failed-check" }, error: null, recordingAvailable: true,
  workerGeneration: generation, capturePlanId,
};

function imported() {
  let state = createWorkspaceState();
  state = workspaceReducer(state, { type: "import/started", id: "import-a" });
  return workspaceReducer(state, { type: "import/committed", id: "import-a", run });
}

function openSource(state: WorkspaceState, source: string): WorkspaceState {
  const reading = workspaceReducer(state, { type: "document/read-started", id: "source" });
  return workspaceReducer(reading, { type: "document/read-completed", id: "source", text: source, name: "sample.c" });
}

test("Tracks source reads, view/playback state, and ignores stale reads or retired imports", () => {
  let state = openSource(createWorkspaceState(), "int current;");
  expect(state.document.name).toBe("sample.c");
  state = workspaceReducer(state, { type: "document/read-started", id: "first" });
  state = workspaceReducer(state, { type: "document/read-started", id: "second" });
  state = workspaceReducer(state, { type: "document/read-completed", id: "first", text: "int stale;", name: "stale.c" });
  expect(state.document.name).toBe("sample.c");
  state = workspaceReducer(state, { type: "document/read-failed", id: "second", message: "Read failed" });
  expect(state.document.name).toBe("sample.c");

  state = imported();
  expect(workspaceReducer(state, { type: "playback/changed", key: "other", phase: "playing" })).toBe(state);
  state = workspaceReducer(state, { type: "playback/changed", key: run.key, phase: "playing" });
  state = workspaceReducer(state, { type: "view/selected", view: "map" });
  expect(state.playback.phase).toBe("paused");

  state = workspaceReducer(state, { type: "import/started", id: "delayed" });
  state = openSource(state, "int newer(void) { return 4; }");
  const current = state;
  expect(workspaceReducer(state, { type: "import/committed", id: "delayed", run: { ...run, key: "delayed" } })).toEqual(current);
  expect(state.runs.map((i) => i.runId)).toEqual([run.runId]);
  expect(selectedRun(workspaceReducer(state, { type: "run/selected", key: "run-a" }))?.source).toBe(original.text);
});

test("Ignores stale/out-of-order inspections and reports partial inspection diagnostics", () => {
  let state = openSource(createWorkspaceState(), original.text);
  const rev = state.document.revision;
  state = workspaceReducer(state, { type: "inspection/queued", revision: rev, requestId: 1 });
  state = workspaceReducer(state, { type: "inspection/started", revision: rev, requestId: 1 });
  state = workspaceReducer(state, { type: "inspection/queued", revision: rev, requestId: 2 });
  const before = state;
  expect(workspaceReducer(state, { type: "inspection/ready", revision: rev, requestId: 1, result: inspection })).toEqual(before);

  const partial: Inspection = { ...inspection, detection: { ...inspection.detection, status: "partial" },
    diagnostics: [{ language: "source", message: "Unclosed block", range: null }] };
  state = workspaceReducer(state, { type: "inspection/started", revision: rev, requestId: 2 });
  state = workspaceReducer(state, { type: "inspection/ready", revision: rev, requestId: 2, result: partial });
  expect(state.document.message).toContain("Unclosed block");

  state = openSource(state, "int newer(void) { return 2; }");
  const afterEdit = state;
  expect(workspaceReducer(state, { type: "inspection/ready", revision: rev, requestId: 2, result: inspection })).toEqual(afterEdit);
});

test("Handles capture deduplication, late retention, identity verification, retry ownership, and stale worker health", () => {
  let state = openSource(createWorkspaceState(), original.text);
  const snapshot = { revision: state.document.revision, sourceName: state.document.name, inspection,
    requestId: "request-a", workerGeneration: generation, presentationVersion: state.presentation.version };
  state = workspaceReducer(state, { type: "capture/started", snapshot });
  expect(workspaceReducer(state, { type: "capture/started", snapshot: { ...snapshot, requestId: "request-b" } }).capture).toEqual(state.capture);
  state = workspaceReducer(state, { type: "capture/job", requestId: snapshot.requestId, job });

  for (const bad of [{ workerGeneration: "b".repeat(64), capturePlanId }, { workerGeneration: generation, capturePlanId: "other" }]) {
    expect(workspaceReducer(state, { type: "capture/finished", requestId: snapshot.requestId, jobId: job.id,
      run: { ...run, provenance: "supervised", ...bad } }).runs).toHaveLength(0);
  }

  const edited = openSource(state, "int next(void) { return 3; }");
  const late = workspaceReducer(edited, { type: "capture/finished", requestId: snapshot.requestId, jobId: job.id,
    run: { ...run, revision: snapshot.revision, provenance: "supervised", workerGeneration: generation, capturePlanId } });
  expect(late.runs).toHaveLength(1);
  expect(selectedRun(late)).toBeNull();
  expect(late.presentation.view).toBe("map");

  const pending = { job, snapshot };
  let retrying = workspaceReducer(state, { type: "capture/download", requestId: snapshot.requestId, pending });
  retrying = workspaceReducer(retrying, { type: "capture/idle", requestId: snapshot.requestId });
  const sel = { revision: retrying.document.revision, presentationVersion: retrying.presentation.version };
  const captured = { ...run, provenance: "supervised" as const, workerGeneration: generation, capturePlanId };
  expect(workspaceReducer(retrying, { type: "capture/retry-finished", pending: { ...pending }, run: captured, selection: sel }).runs).toHaveLength(0);
  retrying = workspaceReducer(retrying, { type: "capture/retry-finished", pending, run: captured, selection: sel });
  expect(selectedRun(retrying)?.runId).toBe(job.id);

  // Re-importing a supervised run matching an existing history entry reuses its key instead of dangling
  let dup = workspaceReducer(retrying, { type: "import/started", id: "dup-import" });
  dup = workspaceReducer(dup, { type: "import/committed", id: "dup-import", run: { ...captured, key: "fresh-key" } });
  expect(dup.runs).toHaveLength(1);
  expect(dup.selectedKey).toBe(captured.key);
  expect(selectedRun(dup)?.key).toBe(captured.key);

  let w = workspaceReducer(createWorkspaceState(), { type: "worker/started", id: "old" });
  w = workspaceReducer(w, { type: "worker/started", id: "new" });
  const worker = { ...w.worker, phase: "ready", generation, requestId: "old" } satisfies WorkerState;
  expect(workspaceReducer(w, { type: "worker/updated", id: "old", worker }).worker.phase).toBe("checking");
});

test("Enforces history count and byte eviction limits", () => {
  let state = imported();
  for (let i = 0; i < 7; i++) {
    state = workspaceReducer(state, { type: "import/started", id: `i-${i}` });
    state = workspaceReducer(state, { type: "import/committed", id: `i-${i}`, run: { ...run, key: `run-${i}` } });
  }
  expect(state.runs.length).toBeLessThanOrEqual(4);
  expect(selectedRun(state)?.key).toBe("run-6");
  expect(state.historyNotice).toMatch(/removed from history/i);

  let large = imported();
  for (let i = 0; i < 3; i++) {
    large = workspaceReducer(large, { type: "import/started", id: `l-${i}` });
    large = workspaceReducer(large, { type: "import/committed", id: `l-${i}`, run: { ...run, key: `large-${i}`, text: text + " ".repeat(6 * 1024 * 1024) } });
  }
  expect(large.runs.length).toBeLessThanOrEqual(2);
  expect(selectedRun(large)?.key).toBe("large-2");
});

describe("Workspace auto-inspect and layout", () => {
  function deferred<T>() {
    let resolve!: (v: T) => void, reject!: (r: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  test("Coalesces pending inspections, recovers after errors, and honors cancelPending", async () => {
    const first = deferred<string>(), last = deferred<string>();
    const calls: string[] = [], results: string[] = [], errors: string[] = [];
    const scheduler = new AutoInspect<string, string>({
      inspect: (v) => { calls.push(v); return calls.length === 1 ? first.promise : last.promise; },
      onResult: (v, r) => results.push(`${v}:${r}`),
      onError: (v, e) => errors.push(`${v}:${(e as Error).message}`),
    });
    scheduler.schedule("first"); scheduler.schedule("intermediate"); scheduler.schedule("latest");
    first.reject(new Error("busy"));
    await Bun.sleep(0);
    expect(errors).toEqual(["first:busy"]);
    expect(calls).toEqual(["first", "latest"]);
    scheduler.schedule("discarded");
    scheduler.cancelPending();
    last.resolve("ok");
    await Bun.sleep(0);
    expect(calls).toEqual(["first", "latest"]);
    expect(results).toEqual(["latest:ok"]);
  });

  test("Clamps pane resize within bounds and preserves unmeasured size", () => {
    expect(paneSizeAfterMove(30, -100, 1000, 15, 70)).toBe(40);
    expect(paneSizeAfterMove(30, 1000, 1000, 15, 70)).toBe(15);
    expect(paneSizeAfterMove(30, -1000, 1000, 15, 70)).toBe(70);
    expect(paneSizeAfterMove(30, 20, 0, 15, 70)).toBe(30);
  });
});
