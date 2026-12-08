// Connects capture jobs to the active workspace
// Keeps retries and downloads tied to their source and worker snapshots

import type { CaptureJob } from "../../core/capture";
import type { Inspection } from "../../core/source/protocol";
import { ApiResponseError, cancelCapture, captureRecording, captureStatus, startCapture } from "../api";
import { errorMessage } from "../display";
import type { CaptureSnapshot, PendingDownload, WorkspaceAction, WorkspaceRun, WorkspaceState } from "../workspace/state";
import { CaptureController } from "./controller";
import type { CaptureForm } from "./form";
import { validateCaptureRecording } from "./recording";
import { RegionSelection } from "./region-selection";
import { captureMessage } from "./status";

interface CaptureWorkflowDependencies {
  getState: () => WorkspaceState;
  dispatch: (action: WorkspaceAction) => void;
  scheduleInspection: () => void;
  checkWorker: () => void;
  capture: HTMLButtonElement;
  cancel: HTMLButtonElement;
  openCapture: HTMLButtonElement;
  form: CaptureForm;
}

const phases: Record<CaptureJob["phase"], string> = {
  preparing: "Preparing capture…", compiling: "Compiling C and Rust…", recording: "Recording execution…",
  stopping: "Stopping capture…", validating: "Validating recording…", ready: "Capture ready.",
  failed: "Capture failed.", canceled: "Capture canceled.",
};

class RegionSelectionCanceled extends Error {}

async function loadCapture(pending: PendingDownload, signal: AbortSignal): Promise<WorkspaceRun> {
  const { job, snapshot } = pending;
  const text = await captureRecording(job.id, signal);
  const recording = await validateCaptureRecording(text, job, snapshot.inspection, snapshot.targetEnv, snapshot.captureOptions);
  // Validation may finish after a canceled download has released the controller
  if (signal.aborted) throw signal.reason;
  return { key: crypto.randomUUID(), runId: job.id, revision: snapshot.revision, source: snapshot.inspection.submittedText,
    recording, text, name: snapshot.sourceName ?? "Recorded source", provenance: "supervised", workerGeneration: job.workerGeneration ?? null,
    capturePlanId: job.capturePlanId ?? null };
}

export function createCaptureWorkflow({ getState, dispatch, scheduleInspection, checkWorker, capture, cancel, openCapture, form }:
  CaptureWorkflowDependencies): { resume: (previous: CaptureSnapshot, inspection: Inspection) => void; dispose: () => void } {
  const regionSelection = new RegionSelection();
  let restoreCaptureFocus = false;
  const controller = new CaptureController({
    create: async (request) => {
      try { return await startCapture(request); }
      catch (error) {
        const state = getState();
        if (!(error instanceof ApiResponseError) || error.code !== "REGION_SELECTION_REQUIRED" ||
            state.capture.kind !== "active" || state.capture.canceling ||
            state.capture.snapshot.requestId !== request.clientRequestId) throw error;
        const snapshot = state.capture.snapshot;
        const selected = await regionSelection.choose(snapshot.inspection.canonicalText, error.regions, error.allowNone);
        if (selected === null) throw new RegionSelectionCanceled();
        const current = getState();
        if (current.capture.kind !== "active" || current.capture.canceling ||
            current.capture.snapshot.requestId !== request.clientRequestId || current.document.revision !== snapshot.revision) {
          throw new Error("Capture canceled or source changed.");
        }
        // Keep the chosen unit when a lost response requires another request
        request.regionSelection = selected;
        return startCapture(request);
      }
    }, status: captureStatus, cancel: cancelCapture, pollMs: 400,
    onUpdate: (job) => {
      const state = getState();
      if (state.capture.kind !== "active") return;
      const requestId = state.capture.snapshot.requestId;
      dispatch({ type: "capture/job", requestId, job });
      dispatch({ type: "capture/message", requestId, message: phases[job.phase] });
    },
    onRetry: () => {
      const state = getState();
      if (state.capture.kind !== "active") return;
      const requestId = state.capture.snapshot.requestId;
      dispatch({ type: "capture/message", requestId, message: state.capture.pending
        ? "Connection interrupted. Retrying recording download…" : "Connection interrupted. Retrying capture status…" });
    },
    onComplete: async (job, signal) => {
      const state = getState();
      if (state.capture.kind !== "active") return;
      if (job.error?.code === "WORKER_CHANGED") checkWorker();
      const snapshot = state.capture.snapshot;
      const requestId = snapshot.requestId;
      if (!job.recordingAvailable) {
        dispatch({ type: "capture/message", requestId, message: captureMessage(job) });
        return;
      }
      const pending = { job, snapshot };
      dispatch({ type: "capture/download", requestId, pending });
      const run = await loadCapture(pending, signal);
      // An older download must not change a later capture or retry
      const current = getState();
      if (signal.aborted || current.capture.kind !== "active" || current.capture.pending !== pending) return;
      dispatch({ type: "capture/finished", requestId, jobId: job.id, run, select: job.phase === "ready" });
      dispatch({ type: "capture/message", requestId, message: captureMessage(job) });
    },
    onError: (error) => {
      const state = getState();
      if (state.capture.kind !== "active") return;
      if (error instanceof ApiResponseError && error.code === "WORKER_CHANGED") checkWorker();
      const { snapshot, pending } = state.capture;
      if (error instanceof RegionSelectionCanceled) {
        restoreCaptureFocus = state.document.revision === snapshot.revision && !state.document.read && !state.importing;
        dispatch({ type: "capture/message", requestId: snapshot.requestId, message: "Recording canceled." });
        return;
      }
      // Refresh only once and only while the original source and view remain current
      if (error instanceof ApiResponseError && ["INSPECTION_EXPIRED", "INSPECTION_NOT_FOUND"].includes(error.code ?? "") &&
          !state.capture.job && !state.capture.canceling && !snapshot.inspectionRefreshed &&
          state.document.revision === snapshot.revision && state.presentation.version === snapshot.presentationVersion &&
          !state.document.read && !state.importing) {
        dispatch({ type: "capture/refresh-requested", requestId: snapshot.requestId });
        return;
      }
      const message = pending && error instanceof DOMException && error.name === "AbortError"
        ? "Recording download canceled. Retry loading capture." : `Capture could not be completed: ${errorMessage(error)}`;
      dispatch({ type: "capture/message", requestId: snapshot.requestId, message });
    },
    onIdle: () => {
      const state = getState();
      if (state.capture.kind !== "active") return;
      dispatch({ type: "capture/idle", requestId: state.capture.snapshot.requestId });
      // The record button can receive focus once the capture has finished
      if (restoreCaptureFocus && !capture.disabled) capture.focus();
      restoreCaptureFocus = false;
      if (getState().capture.kind === "refreshing") scheduleInspection();
    },
  });

  let retryAbort: AbortController | null = null;

  function startSnapshot(snapshot: CaptureSnapshot): void {
    retryAbort?.abort();
    retryAbort = null;
    openCapture.disabled = false;
    dispatch({ type: "capture/started", snapshot });
    const current = getState().capture;
    if (current.kind !== "active" || current.snapshot.requestId !== snapshot.requestId) return;
    controller.start({ inspectionId: snapshot.inspection.id, expectedSourceHash: snapshot.inspection.sourceHash,
      clientRequestId: snapshot.requestId, expectedWorkerGeneration: snapshot.workerGeneration,
      ...(snapshot.targetEnv?.length ? { targetEnv: snapshot.targetEnv } : {}),
      ...(snapshot.captureOptions ? { captureOptions: snapshot.captureOptions } : {}) });
  }

  function resume(previous: CaptureSnapshot, inspection: Inspection): void {
    const state = getState();
    if (state.capture.kind !== "refreshing" || state.worker.phase !== "ready" || state.worker.generation !== previous.workerGeneration) {
      dispatch({ type: "capture/refresh-failed", message: "Worker changed while refreshing source. Check readiness and record again." });
      return;
    }
    startSnapshot({ ...previous, inspection, requestId: crypto.randomUUID(), inspectionRefreshed: true });
  }

  capture.addEventListener("click", () => {
    const state = getState();
    const { document: sourceDocument, worker } = state;
    if (capture.disabled || !sourceDocument.inspection || !worker.generation) return;
    const settings = form.read();
    if (!settings) return;
    const snapshot: CaptureSnapshot = { revision: sourceDocument.revision, sourceName: sourceDocument.name, inspection: sourceDocument.inspection,
      requestId: crypto.randomUUID(), workerGeneration: worker.generation, presentationVersion: state.presentation.version, ...settings };
    // Keep the source name and worker generation with the inspected revision
    startSnapshot(snapshot);
    const current = getState().capture;
    // A fresh request must opt in again; retries retain the captured options
    if (current.kind === "active" && current.snapshot.requestId === snapshot.requestId) form.resetTsan();
  });

  cancel.addEventListener("click", () => {
    const state = getState();
    if (state.capture.kind === "refreshing") {
      dispatch({ type: "capture/refresh-failed", message: "Recording canceled." });
      return;
    }
    if (state.capture.kind !== "active" || state.capture.canceling) return;
    regionSelection.cancel();
    dispatch({ type: "capture/canceling", requestId: state.capture.snapshot.requestId });
    controller.cancel();
  });
  openCapture.addEventListener("click", async () => {
    const state = getState();
    if (state.capture.kind !== "idle" || !state.capture.retry) return;
    const pending = state.capture.retry;
    // A delayed download must not replace a newer source or selected view
    const selection = { revision: state.document.revision, presentationVersion: state.presentation.version };
    openCapture.disabled = true;
    const abort = new AbortController();
    retryAbort = abort;
    try {
      const run = await loadCapture(pending, abort.signal);
      if (abort.signal.aborted) return;
      dispatch({ type: "capture/retry-finished", pending, run, selection });
    } catch (error) {
      if (abort.signal.aborted) return;
      dispatch({ type: "capture/retry-error", pending, message: `Recording could not be loaded: ${errorMessage(error)}` });
    } finally {
      if (retryAbort === abort) {
        retryAbort = null;
        openCapture.disabled = false;
      }
    }
  });

  return {
    resume,
    dispose: () => {
      retryAbort?.abort();
      retryAbort = null;
      regionSelection.cancel();
      controller.dispose();
    },
  };
}
