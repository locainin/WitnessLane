// Browser workspace reducer must refine the state model and preserve selection validity, refresh retirement, and stale-reply isolation
import type { CaptureJob } from "../../../src/core/capture";
import type { Recording } from "../../../src/core/recording";
import type { Inspection } from "../../../src/core/source/protocol";
import {
  createWorkspaceState,
  selectedRun,
  workspaceReducer,
  type CaptureSnapshot,
  type PendingDownload,
  type WorkerState,
  type WorkspaceRun,
  type WorkspaceState,
} from "../../../src/web/workspace/state";

type CapKind = "idle" | "active" | "refreshing";

let trace = "_";
let reading = false;
let importing = false;
let cap: CapKind = "idle";
let hasRetry = false;
let dirty = false;

function retire(c: CapKind): CapKind {
  return c === "refreshing" ? "idle" : c;
}

export function startRead() {
  if (trace.length >= 5) return;
  trace += "r";
  reading = true;
  importing = false;
  cap = retire(cap);
  dirty = true;
}

export function finishRead(ok: boolean) {
  if (trace.length >= 5 || !reading) return;
  trace += ok ? "o" : "x";
  reading = false;
  if (ok) {
    cap = retire(cap);
    dirty = true;
  }
}

export function startImport() {
  if (trace.length >= 5 || importing) return;
  trace += "i";
  reading = false;
  importing = true;
  cap = retire(cap);
  dirty = true;
}

export function finishImport(outcome: "fresh" | "dup" | "fail") {
  if (trace.length >= 5 || !importing) return;
  trace += outcome === "fresh" ? "c" : outcome === "dup" ? "m" : "a";
  importing = false;
  if (outcome !== "fail") {
    cap = retire(cap);
    dirty = true;
  }
}

export function startCapture() {
  if (trace.length >= 5 || cap === "active") return;
  trace += "s";
  cap = "active";
  hasRetry = false;
  dirty = false;
}

export function settleCapture(outcome: "finish" | "refresh" | "download") {
  if (trace.length >= 5 || cap !== "active") return;
  if (outcome === "finish") {
    trace += "f";
    cap = "idle";
    hasRetry = false;
  } else if (outcome === "refresh") {
    trace += "h";
    cap = reading || importing || dirty ? "idle" : "refreshing";
    hasRetry = false;
    dirty = false;
  } else {
    trace += "d";
    cap = "idle";
    hasRetry = true;
  }
}

export function retryCapture() {
  if (trace.length >= 5 || cap !== "idle" || !hasRetry) return;
  trace += "t";
  hasRetry = false;
  dirty = true;
}

export function selectViewOrRun() {
  if (trace.length >= 5) return;
  trace += "v";
  cap = retire(cap);
  dirty = true;
}

const GENERATION = "a".repeat(64);
const PLAN_ID = "f19153fd-7575-4387-9dbc-bf1999994413";
const BASE_INSPECTION: Inspection = {
  id: "9c9e2446-1ed0-4a47-89c3-cfdc89970e06",
  provenance: "source",
  sourceHash: "b".repeat(64),
  submittedText: "int main(void) { return 0; }\n",
  canonicalText: "int main(void) { return 0; }\n",
  regions: [],
  functions: [],
  relationships: [],
  resources: [],
  accesses: [],
  bindings: [],
  diagnostics: [],
  limitations: [],
  detection: {
    status: "resolved",
    languages: ["c", "rust"],
    entryPoint: { kind: "c", functionIds: [], reason: "" },
    metrics: { attempts: 1, parsedBytes: 29 },
  },
};
const FAKE_RECORDING = {} as unknown as Recording;

function makeRun(key: string, runId: string, provenance: "imported" | "supervised"): WorkspaceRun {
  return {
    key,
    runId,
    revision: null,
    source: `int fn_${key}(void) { return 0; }\n`,
    recording: FAKE_RECORDING,
    text: `{"runId":"${runId}"}`,
    name: `${key}.json`,
    provenance,
    workerGeneration: provenance === "supervised" ? GENERATION : null,
    capturePlanId: provenance === "supervised" ? PLAN_ID : null,
  };
}

function makeJob(id: string): CaptureJob {
  return {
    id,
    inspectionId: BASE_INSPECTION.id,
    sourceHash: BASE_INSPECTION.sourceHash,
    phase: "ready",
    outcome: { kind: "failed-check" },
    error: null,
    recordingAvailable: true,
    workerGeneration: GENERATION,
    capturePlanId: PLAN_ID,
  };
}

function checkInvariants(state: WorkspaceState, stale: {
  readId: string;
  importId: string;
  captureReqId: string;
  workerId: string;
  pending: PendingDownload;
  run: WorkspaceRun;
  job: CaptureJob;
}): boolean {
  if (state.selectedKey !== null && !state.runs.some((r) => r.key === state.selectedKey)) return false;

  const activeRun = selectedRun(state);
  if (state.document.read !== null) {
    if (activeRun !== null || state.document.phase !== "opening") return false;
  } else {
    if ((activeRun?.key ?? null) !== state.selectedKey) return false;
  }

  if (state.document.read !== null && state.importing !== null) return false;
  if (state.selectedKey === null && state.playback.phase !== "no-recording") return false;
  if (state.runs.length > 4) return false;
  if (new Set(state.runs.map((r) => r.key)).size !== state.runs.length) return false;

  const staleWorker: WorkerState = { ...state.worker, phase: "ready", generation: GENERATION, requestId: stale.workerId };
  const staleActions = [
    { type: "document/read-completed" as const, id: stale.readId, text: "int stale;", name: "stale.c" },
    { type: "document/read-failed" as const, id: stale.readId, message: "stale failure" },
    { type: "inspection/ready" as const, revision: -1, requestId: 999, result: BASE_INSPECTION },
    { type: "inspection/failed" as const, revision: -1, requestId: 999, message: "stale" },
    { type: "import/committed" as const, id: stale.importId, run: stale.run },
    { type: "import/failed" as const, id: stale.importId, message: "stale" },
    { type: "capture/finished" as const, requestId: stale.captureReqId, jobId: stale.job.id, run: stale.run },
    { type: "capture/idle" as const, requestId: stale.captureReqId },
    { type: "capture/retry-finished" as const, pending: { ...stale.pending }, run: stale.run,
      selection: { revision: state.document.revision, presentationVersion: state.presentation.version } },
    { type: "worker/updated" as const, id: stale.workerId, worker: staleWorker },
  ];
  for (const action of staleActions) {
    if (workspaceReducer(state, action) !== state) return false;
  }
  return true;
}

export function refinesWorkspaceReducer() {
  let state = createWorkspaceState();
  state = workspaceReducer(state, { type: "worker/started", id: "w0" });
  state = workspaceReducer(state, { type: "document/read-started", id: "r0" });
  state = workspaceReducer(state, { type: "document/read-completed", id: "r0", text: BASE_INSPECTION.submittedText, name: "seed.c" });
  state = workspaceReducer(state, { type: "inspection/queued", revision: state.document.revision, requestId: 1 });
  state = workspaceReducer(state, { type: "inspection/started", revision: state.document.revision, requestId: 1 });
  state = workspaceReducer(state, { type: "inspection/ready", revision: state.document.revision, requestId: 1, result: BASE_INSPECTION });

  const seedSnapshot: CaptureSnapshot = {
    revision: state.document.revision,
    sourceName: state.document.name,
    inspection: BASE_INSPECTION,
    requestId: "cap0",
    workerGeneration: GENERATION,
    presentationVersion: state.presentation.version,
  };
  const seedJob = makeJob("job0");
  const seedRun = makeRun("k0", "job0", "supervised");
  state = workspaceReducer(state, { type: "capture/started", snapshot: seedSnapshot });
  state = workspaceReducer(state, { type: "capture/job", requestId: "cap0", job: seedJob });
  state = workspaceReducer(state, { type: "capture/finished", requestId: "cap0", jobId: "job0", run: seedRun, select: false });
  state = workspaceReducer(state, { type: "capture/idle", requestId: "cap0" });

  const stale = {
    readId: "stale-read",
    importId: "stale-import",
    captureReqId: "stale-cap",
    workerId: "stale-worker",
    pending: { job: seedJob, snapshot: seedSnapshot },
    run: makeRun("stale-key", "stale-job", "supervised"),
    job: makeJob("stale-job"),
  };

  if (!checkInvariants(state, stale)) return false;

  let seq = 0;
  let lastReadId = "r0";
  let lastImportId = "i0";
  let activeReqId = "cap0";
  let activeJob: CaptureJob = seedJob;
  let activeSnapshot: CaptureSnapshot = seedSnapshot;
  let activePending: PendingDownload | null = null;

  for (const ch of trace.slice(1)) {
    seq += 1;
    const prev = state;
    if (ch === "r") {
      lastReadId = `read-${seq}`;
      state = workspaceReducer(state, { type: "document/read-started", id: lastReadId });
      if (state.capture.kind === "refreshing") return false;
    } else if (ch === "o") {
      state = workspaceReducer(state, { type: "document/read-completed", id: lastReadId, text: `int rev_${seq};`, name: `f${seq}.c` });
      if (state.capture.kind === "refreshing") return false;
    } else if (ch === "x") {
      state = workspaceReducer(state, { type: "document/read-failed", id: lastReadId, message: "read error" });
    } else if (ch === "i") {
      lastImportId = `imp-${seq}`;
      state = workspaceReducer(state, { type: "import/started", id: lastImportId });
      if (state.capture.kind === "refreshing") return false;
    } else if (ch === "c") {
      const run = makeRun(`imp-${seq}`, `run-imp-${seq}`, "imported");
      state = workspaceReducer(state, { type: "import/committed", id: lastImportId, run });
      if (state.capture.kind === "refreshing") return false;
    } else if (ch === "m") {
      const dupRun = makeRun(`dup-${seq}`, "job0", "supervised");
      state = workspaceReducer(state, { type: "import/committed", id: lastImportId, run: dupRun });
      if (state.capture.kind === "refreshing") return false;
    } else if (ch === "a") {
      state = workspaceReducer(state, { type: "import/failed", id: lastImportId, message: "import failed" });
    } else if (ch === "s") {
      activeReqId = `cap-${seq}`;
      const refreshed = state.capture.kind === "refreshing";
      const captureRevision = state.capture.kind === "refreshing" ? state.capture.snapshot.revision : state.document.revision;
      activeSnapshot = {
        revision: captureRevision,
        sourceName: state.document.name,
        inspection: BASE_INSPECTION,
        requestId: activeReqId,
        workerGeneration: GENERATION,
        presentationVersion: state.presentation.version,
        ...(refreshed ? { inspectionRefreshed: true } : {}),
      };
      activeJob = makeJob(`job-${seq}`);
      state = workspaceReducer(state, { type: "capture/started", snapshot: activeSnapshot });
      state = workspaceReducer(state, { type: "capture/job", requestId: activeReqId, job: activeJob });
    } else if (ch === "f") {
      const run = makeRun(`cap-${seq}`, activeJob.id, "supervised");
      state = workspaceReducer(state, { type: "capture/finished", requestId: activeReqId, jobId: activeJob.id, run });
      state = workspaceReducer(state, { type: "capture/idle", requestId: activeReqId });
    } else if (ch === "h") {
      state = workspaceReducer(state, { type: "capture/refresh-requested", requestId: activeReqId });
      state = workspaceReducer(state, { type: "capture/idle", requestId: activeReqId });
    } else if (ch === "d") {
      activePending = { job: activeJob, snapshot: activeSnapshot };
      state = workspaceReducer(state, { type: "capture/download", requestId: activeReqId, pending: activePending });
      state = workspaceReducer(state, { type: "capture/idle", requestId: activeReqId });
    } else if (ch === "t") {
      if (activePending) {
        const run = makeRun(`retry-${seq}`, activePending.job.id, "supervised");
        state = workspaceReducer(state, {
          type: "capture/retry-finished",
          pending: activePending,
          run,
          selection: { revision: state.document.revision, presentationVersion: state.presentation.version },
        });
      }
    } else if (ch === "v") {
      state = state.selectedKey
        ? workspaceReducer(state, { type: "view/selected", view: "map" })
        : workspaceReducer(state, { type: "run/selected", key: "k0" });
      if (state.capture.kind === "refreshing") return false;
    }

    if (state.document.revision < prev.document.revision) return false;
    if (!checkInvariants(state, stale)) return false;
  }

  // Verify exact refinement against the model's abstract state variables
  const actualRetry = state.capture.kind === "idle" && state.capture.retry !== null;
  return (state.document.read !== null) === reading &&
    (state.importing !== null) === importing &&
    state.capture.kind === cap &&
    actualRetry === hasRetry;
}
