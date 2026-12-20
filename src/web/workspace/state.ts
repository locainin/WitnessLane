// Defines the browser workspace state and actions
// Tracks documents, workers, captures and selected runs
// Applies revision checks when asynchronous results arrive

import type { CaptureJob } from "../../core/capture";
import type { Inspection } from "../../core/source/protocol";
import type { TargetEnv } from "../../core/capture/target-env";
import type { CaptureOptions } from "../../core/capture/options";
import type { Recording } from "../../core/recording";
import type { WorkerHealth, WorkerIssue, WorkerRepair } from "../../core/worker/protocol";

export type WorkerPhase = WorkerHealth["state"];
export interface WorkerState {
  phase: WorkerPhase;
  generation: string | null;
  profiles?: WorkerHealth["profiles"];
  issues: readonly WorkerIssue[];
  canRepair: boolean;
  repair: (WorkerRepair & { canceling: boolean }) | null;
  requestId: string | null;
  message: string;
}

type DocumentPhase = "empty" | "loaded" | "opening" | "queued" | "inspecting" | "ready" | "partial" | "error";
interface DocumentState {
  revision: number;
  text: string;
  name: string | null;
  identity: object;
  phase: DocumentPhase;
  inspection: Inspection | null;
  inspectionRequest: number | null;
  message: string;
  readError: string | null;
  read: { id: string; previousPhase: DocumentPhase; previousMessage: string } | null;
}

export interface WorkspaceRun {
  key: string;
  runId: string;
  revision: number | null;
  source: string;
  recording: Recording;
  text: string;
  name: string;
  provenance: "imported" | "supervised";
  workerGeneration: string | null;
  capturePlanId: string | null;
}

export interface CaptureSnapshot {
  revision: number;
  sourceName: string | null;
  inspection: Inspection;
  requestId: string;
  workerGeneration: string;
  presentationVersion: number;
  targetEnv?: TargetEnv;
  captureOptions?: CaptureOptions;
  inspectionRefreshed?: boolean;
}

export interface PendingDownload { job: CaptureJob; snapshot: CaptureSnapshot }
type CaptureState =
  | { kind: "idle"; message: string; retry: PendingDownload | null }
  | { kind: "refreshing"; snapshot: CaptureSnapshot; message: string }
  | { kind: "active"; snapshot: CaptureSnapshot; job: CaptureJob | null; message: string;
      canceling: boolean; refreshRequested: boolean; pending: PendingDownload | null };

export interface WorkspaceState {
  document: DocumentState;
  worker: WorkerState;
  capture: CaptureState;
  runs: readonly WorkspaceRun[];
  historyNotice: string | null;
  selectedKey: string | null;
  importing: { id: string; revision: number } | null;
  importError: string | null;
  playback: { phase: "no-recording" | "paused" | "playing" | "ended" };
  presentation: { view: "map" | "replay"; version: number };
}

export type WorkspaceAction =
  | { type: "document/read-started"; id: string }
  | { type: "document/read-failed"; id: string; message: string }
  | { type: "document/read-completed"; id: string; text: string; name: string }
  | { type: "inspection/queued"; revision: number; requestId: number }
  | { type: "inspection/started"; revision: number; requestId: number }
  | { type: "inspection/ready"; revision: number; requestId: number; result: Inspection }
  | { type: "inspection/failed"; revision: number; requestId: number; message: string }
  | { type: "worker/started"; id: string }
  | { type: "worker/updated"; id: string; worker: WorkerState }
  | { type: "capture/started"; snapshot: CaptureSnapshot }
  | { type: "capture/job"; requestId: string; job: CaptureJob }
  | { type: "capture/message"; requestId: string; message: string }
  | { type: "capture/canceling"; requestId: string }
  | { type: "capture/refresh-requested"; requestId: string }
  | { type: "capture/refresh-failed"; message: string }
  | { type: "capture/download"; requestId: string; pending: PendingDownload }
  | { type: "capture/finished"; requestId: string; jobId: string; run: WorkspaceRun; select?: boolean }
  | { type: "capture/idle"; requestId: string }
  | { type: "capture/retry-finished"; pending: PendingDownload; run: WorkspaceRun; selection: { revision: number; presentationVersion: number } }
  | { type: "capture/retry-error"; pending: PendingDownload; message: string }
  | { type: "view/selected"; view: "map" | "replay" }
  | { type: "run/selected"; key: string }
  | { type: "playback/changed"; key: string; phase: "paused" | "playing" | "ended" }
  | { type: "import/started"; id: string }
  | { type: "import/committed"; id: string; run: WorkspaceRun }
  | { type: "import/failed"; id: string; message: string };

type DocumentAction = Extract<WorkspaceAction, { type: `document/${string}` }>;
type InspectionAction = Extract<WorkspaceAction, { type: `inspection/${string}` }>;
type WorkerAction = Extract<WorkspaceAction, { type: `worker/${string}` }>;
type CaptureAction = Extract<WorkspaceAction, { type: `capture/${string}` }>;
type ActiveCaptureAction = Extract<CaptureAction, { type: "capture/job" | "capture/message" | "capture/canceling" |
  "capture/refresh-requested" | "capture/download" | "capture/idle" }>;
type PresentationAction = Extract<WorkspaceAction, { type: `view/${string}` | `run/${string}` | `playback/${string}` }>;
type ImportAction = Extract<WorkspaceAction, { type: `import/${string}` }>;

export function createWorkspaceState(): WorkspaceState {
  return {
    document: { revision: 0, text: "", name: null, identity: {}, phase: "empty", inspection: null, inspectionRequest: null,
      message: "Open a source file or import a recording to begin.", readError: null, read: null },
    worker: { phase: "unknown", generation: null, issues: [], canRepair: false, repair: null, requestId: null, message: "Worker status unknown." },
    capture: { kind: "idle", message: "", retry: null },
    runs: [], historyNotice: null, selectedKey: null, importing: null, importError: null,
    playback: { phase: "no-recording" }, presentation: { view: "map", version: 0 },
  };
}

function existingRun(state: WorkspaceState, run: WorkspaceRun): WorkspaceRun | undefined {
  return state.runs.find((item) => item.key === run.key ||
    (item.provenance === "supervised" && run.provenance === "supervised" && item.runId === run.runId &&
      item.workerGeneration === run.workerGeneration && item.capturePlanId === run.capturePlanId));
}

const runTextEncoder = new TextEncoder();
const runByteLengths = new WeakMap<WorkspaceRun, number>();
function runBytes(item: WorkspaceRun): number {
  let size = runByteLengths.get(item);
  if (size === undefined) {
    size = runTextEncoder.encode(item.text).byteLength;
    runByteLengths.set(item, size);
  }
  return size;
}

function addRun(state: WorkspaceState, run: WorkspaceRun, selectedKey: string | null): Pick<WorkspaceState, "runs" | "historyNotice"> {
  if (existingRun(state, run)) {
    return { runs: state.runs, historyNotice: state.historyNotice };
  }
  const runs = [...state.runs, run];
  let bytes = runs.reduce((total, item) => total + runBytes(item), 0);
  let removed = 0;
  // Keep the selected run and the newest result when trimming older recordings
  while (runs.length > 4 || bytes > 16 * 1024 * 1024) {
    const index = runs.findIndex((item) => item.key !== selectedKey && item.key !== run.key);
    if (index < 0) break;
    const [evicted] = runs.splice(index, 1);
    if (evicted) bytes -= runBytes(evicted);
    removed += 1;
  }
  return { runs, historyNotice: removed ? `${removed} older ${removed === 1 ? "run" : "runs"} removed from history.` : state.historyNotice };
}

export function selectedRun(state: WorkspaceState): WorkspaceRun | null {
  if (state.document.read !== null) return null;
  return state.runs.find((run) => run.key === state.selectedKey) ?? null;
}

function retireRefresh(capture: CaptureState): CaptureState {
  return capture.kind === "refreshing" ? { kind: "idle", message: "Recording was not started after the workspace changed.", retry: null } : capture;
}

function replaceSource(state: WorkspaceState, text: string, name: string | null): WorkspaceState {
  const revision = state.document.revision + 1;
  return { ...state, document: { ...state.document, revision, text, name, identity: {},
    phase: text ? "loaded" : "empty", inspection: null, inspectionRequest: null, readError: null, read: null,
    message: text ? `Source loaded; record revision ${revision}.` : "Open a source file or import a recording to begin." },
  capture: retireRefresh(state.capture), selectedKey: null, importing: null, importError: null, playback: { phase: "no-recording" },
  presentation: { view: "map", version: state.presentation.version + 1 } };
}

function inspectionMessage(result: Inspection, revision: number): string {
  const diagnostic = result.diagnostics.find((item) => item.range === null) ?? result.diagnostics[0];
  const prefix = result.detection.status === "resolved" ? "Inspection complete"
    : result.detection.status === "unresolved" ? "Source language unresolved" : "Partial inspection";
  return `${prefix} for revision ${revision}${diagnostic ? `: ${diagnostic.message}` : "."}`;
}

function completeInspection(state: WorkspaceState, action: Extract<InspectionAction, { type: "inspection/failed" | "inspection/ready" }>): WorkspaceState {
  if (action.type === "inspection/failed") return { ...state, document: { ...state.document, phase: "error", inspection: null, inspectionRequest: null,
    message: `Inspection failed for revision ${action.revision}: ${action.message}` } };
  const phase = action.result.detection.status === "resolved" ? "ready" : "partial";
  return { ...state, document: { ...state.document, phase, inspection: action.result, inspectionRequest: null,
    message: inspectionMessage(action.result, action.revision) } };
}

function inspection(state: WorkspaceState, action: InspectionAction): WorkspaceState {
  if (action.revision !== state.document.revision || state.document.read) return state;
  if (action.type === "inspection/queued") return { ...state, document: { ...state.document, phase: "queued", inspection: null,
    inspectionRequest: action.requestId, message: `Queued revision ${action.revision} for inspection.` } };
  if (action.type === "inspection/started") {
    // A start may claim an empty slot but may not replace a newer request
    if (state.document.inspectionRequest !== null && action.requestId !== state.document.inspectionRequest) return state;
    return { ...state, document: { ...state.document, phase: "inspecting", inspectionRequest: action.requestId,
      message: `Inspecting revision ${action.revision}…` } };
  }
  // A completion may only settle the request that currently owns the slot
  if (action.requestId !== state.document.inspectionRequest) return state;
  return completeInspection(state, action);
}

function matchesCapture(run: WorkspaceRun, job: CaptureJob, snapshot: CaptureSnapshot): boolean {
  return run.provenance === "supervised" && run.runId === job.id && run.workerGeneration === snapshot.workerGeneration &&
    run.workerGeneration === job.workerGeneration && !!run.capturePlanId && run.capturePlanId === job.capturePlanId;
}

function canSelectCapture(state: WorkspaceState, selection: { revision: number; presentationVersion: number }): boolean {
  // Late results stay in history without taking focus from newer work
  return state.document.revision === selection.revision && state.presentation.version === selection.presentationVersion &&
    !state.importing && !state.document.read;
}

function ownsCaptureResult(capture: CaptureState, action: Extract<CaptureAction, { type: "capture/finished" }>): capture is Extract<CaptureState, { kind: "active" }> {
  // A completed job must still belong to this capture and match its worker and plan
  return capture.kind === "active" && capture.snapshot.requestId === action.requestId && capture.job?.id === action.jobId &&
    matchesCapture(action.run, capture.job, capture.snapshot);
}

function finishCapture(state: WorkspaceState, action: Extract<CaptureAction, { type: "capture/finished" }>): WorkspaceState {
  const active = state.capture;
  if (!ownsCaptureResult(active, action)) return state;
  if (existingRun(state, action.run)) return state;
  const run = { ...action.run, revision: active.snapshot.revision };
  const select = action.select !== false && !active.canceling && canSelectCapture(state, active.snapshot);
  return { ...state, ...addRun(state, run, select ? run.key : state.selectedKey), capture: { ...active, pending: null },
    ...(select ? { selectedKey: run.key, playback: { phase: "paused" as const }, presentation: { view: "replay" as const, version: state.presentation.version } } : {}) };
}

function startCapture(state: WorkspaceState, action: Extract<CaptureAction, { type: "capture/started" }>): WorkspaceState {
  if (state.capture.kind === "active" || action.snapshot.revision !== state.document.revision) return state;
  // A refresh may restart only the capture that requested it
  if (state.capture.kind === "refreshing" && (!action.snapshot.inspectionRefreshed ||
      state.capture.snapshot.revision !== action.snapshot.revision || state.capture.snapshot.workerGeneration !== action.snapshot.workerGeneration)) return state;
  return { ...state, capture: { kind: "active", snapshot: action.snapshot, job: null, message: "Preparing capture…", canceling: false, refreshRequested: false, pending: null } };
}

function retryCapture(state: WorkspaceState, action: Extract<CaptureAction, { type: "capture/retry-error" | "capture/retry-finished" }>): WorkspaceState {
  // Only the retained download may change or clear its retry state
  if (state.capture.kind !== "idle" || state.capture.retry !== action.pending) return state;
  if (action.type === "capture/retry-error") return { ...state, capture: { ...state.capture, message: action.message } };
  if (!matchesCapture(action.run, action.pending.job, action.pending.snapshot)) return state;
  const run = existingRun(state, action.run) ?? { ...action.run, revision: action.pending.snapshot.revision };
  const select = canSelectCapture(state, action.selection);
  return { ...state, ...addRun(state, run, select ? run.key : state.selectedKey), capture: { ...state.capture, retry: null },
    ...(select ? { selectedKey: run.key, playback: { phase: "paused" as const },
      presentation: { view: "replay" as const, version: state.presentation.version + 1 } } : {}) };
}

function settleCapture(state: WorkspaceState, active: Extract<CaptureState, { kind: "active" }>): WorkspaceState {
  // Continue the refresh only while the same revision and view are current
  if (active.refreshRequested && !active.canceling && state.document.revision === active.snapshot.revision &&
      state.presentation.version === active.snapshot.presentationVersion && !state.importing && !state.document.read) {
    return { ...state, capture: { kind: "refreshing", snapshot: active.snapshot, message: "Refreshing source analysis…" } };
  }
  return { ...state, capture: { kind: "idle", message: active.message, retry: active.pending } };
}

function updateActiveCapture(state: WorkspaceState, action: ActiveCaptureAction): WorkspaceState {
  const active = state.capture;
  if (active.kind !== "active" || active.snapshot.requestId !== action.requestId) return state;
  switch (action.type) {
    case "capture/job": return { ...state, capture: { ...active, job: action.job } };
    case "capture/message": return { ...state, capture: { ...active, message: action.message } };
    case "capture/canceling": return { ...state, capture: { ...active, canceling: true, message: "Stopping capture…" } };
    case "capture/refresh-requested": return { ...state, capture: { ...active, refreshRequested: true, message: "Refreshing source analysis…" } };
    case "capture/download": return { ...state, capture: { ...active, pending: action.pending } };
    case "capture/idle": return settleCapture(state, active);
  }
}

function capture(state: WorkspaceState, action: CaptureAction): WorkspaceState {
  switch (action.type) {
    case "capture/refresh-failed": return state.capture.kind === "refreshing"
      ? { ...state, capture: { kind: "idle", message: action.message, retry: null } } : state;
    case "capture/started": return startCapture(state, action);
    case "capture/retry-error":
    case "capture/retry-finished": return retryCapture(state, action);
    case "capture/finished": return finishCapture(state, action);
    default: return updateActiveCapture(state, action);
  }
}

function imported(state: WorkspaceState, action: Extract<WorkspaceAction, { type: "import/committed" }>): WorkspaceState {
  if (state.importing?.id !== action.id || state.importing.revision !== state.document.revision) return state;
  const next = replaceSource(state, action.run.source, null);
  // Reuse the deduplicated run key so selectedKey never dangles outside state.runs
  const run = existingRun(state, action.run) ?? { ...action.run, revision: next.document.revision };
  return { ...next, ...addRun(state, run, run.key), selectedKey: run.key, importing: null,
    playback: { phase: "paused" }, presentation: { view: "replay", version: next.presentation.version } };
}

function startDocumentRead(state: WorkspaceState, id: string): WorkspaceState {
  // Later reads keep the original state so a failed replacement can restore it
  return { ...state, capture: retireRefresh(state.capture), importing: null, importError: null,
    presentation: { ...state.presentation, version: state.presentation.version + 1 },
    document: { ...state.document, phase: "opening", readError: null, read: { id,
      previousPhase: state.document.read?.previousPhase ?? state.document.phase,
      previousMessage: state.document.read?.previousMessage ?? state.document.message }, message: "Opening source file…" } };
}

function finishDocumentRead(state: WorkspaceState, action: Extract<DocumentAction, { type: "document/read-failed" | "document/read-completed" }>): WorkspaceState {
  // Only the latest read may restore or replace the source
  if (state.document.read?.id !== action.id) return state;
  if (action.type === "document/read-failed") return { ...state, document: { ...state.document,
    phase: state.document.read.previousPhase, read: null, readError: action.message, message: action.message } };
  return replaceSource(state, action.text, action.name);
}

function documentTransition(state: WorkspaceState, action: DocumentAction): WorkspaceState {
  switch (action.type) {
    case "document/read-started": return startDocumentRead(state, action.id);
    case "document/read-failed":
    case "document/read-completed": return finishDocumentRead(state, action);
    default: return state;
  }
}

function workerTransition(state: WorkspaceState, action: WorkerAction): WorkspaceState {
  switch (action.type) {
    case "worker/started": return { ...state, worker: { ...state.worker, requestId: action.id, phase: "checking", message: "Checking worker…" } };
    // Ignore an older status response after a newer check starts
    case "worker/updated": return state.worker.requestId === action.id ? { ...state, worker: { ...action.worker, requestId: action.id } } : state;
    default: return state;
  }
}

function presentationTransition(state: WorkspaceState, action: PresentationAction): WorkspaceState {
  switch (action.type) {
    case "view/selected": return { ...state, capture: retireRefresh(state.capture), presentation: { view: action.view, version: state.presentation.version + 1 },
      playback: action.view === "map" && state.playback.phase === "playing" ? { phase: "paused" } : state.playback };
    case "run/selected": return state.runs.some((run) => run.key === action.key) ? { ...state, capture: retireRefresh(state.capture), selectedKey: action.key, playback: { phase: "paused" },
      presentation: { view: "replay", version: state.presentation.version + 1 } } : state;
    case "playback/changed": return state.selectedKey === action.key ? { ...state, playback: { phase: action.phase } } : state;
    default: return state;
  }
}

function importTransition(state: WorkspaceState, action: ImportAction): WorkspaceState {
  switch (action.type) {
    case "import/started": return { ...state, capture: retireRefresh(state.capture), importing: { id: action.id, revision: state.document.revision }, importError: null,
      // A recording replaces a pending source read without losing its prior state
      document: state.document.read ? { ...state.document, phase: state.document.read.previousPhase,
        message: state.document.read.previousMessage, read: null } : state.document,
      presentation: { ...state.presentation, version: state.presentation.version + 1 } };
    case "import/committed": return imported(state, action);
    case "import/failed": return state.importing?.id === action.id ? { ...state, importing: null, importError: action.message } : state;
    default: return state;
  }
}

export function workspaceReducer(state: WorkspaceState, action: WorkspaceAction): WorkspaceState {
  // Prefixes group the action union; each transition handles its own variants
  if (action.type.startsWith("document/")) return documentTransition(state, action as DocumentAction);
  if (action.type.startsWith("inspection/")) return inspection(state, action as InspectionAction);
  if (action.type.startsWith("worker/")) return workerTransition(state, action as WorkerAction);
  if (action.type.startsWith("capture/")) return capture(state, action as CaptureAction);
  if (action.type.startsWith("import/")) return importTransition(state, action as ImportAction);
  if (action.type.startsWith("view/") || action.type.startsWith("run/") || action.type.startsWith("playback/")) {
    return presentationTransition(state, action as PresentationAction);
  }
  return state;
}
