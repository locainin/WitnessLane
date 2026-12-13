// Starts the browser workspace and connects its controls
// Coordinates inspection, capture, import and run history
// Keeps source revisions and selected recordings separate

import type { Inspection } from "../core/source/protocol";
import { canonicalize, SourceError } from "../core/source/input";
import { MAX_RECORDING_DOCUMENT_BYTES, readRecording, recordingEvidence, type Recording } from "../core/recording";
import { hasSession, inspectSource } from "./api";
import { icon } from "./icons";
import { bindFileEntry } from "./workspace/file-entry";
import { AutoInspect } from "./workspace/auto-inspect";
import { createCaptureWorkflow } from "./capture/workflow";
import { boundedText, errorMessage } from "./display";
import { ReplayView } from "./replay-view";
import { WorkerEffects } from "./worker/effects";
import { WorkerStatusView } from "./worker/status";
import { CaptureForm } from "./capture/form";
import { SettingsMenu } from "./workspace/settings-menu";
import { createWorkspaceState, selectedRun, workspaceReducer,
  type WorkspaceAction, type WorkspaceRun, type WorkspaceState } from "./workspace/state";
import { clearInspection, disposeInspection, renderInspection, setTab } from "./workspace/workbench";

const welcome = document.querySelector<HTMLElement>(".empty-workspace")!;
const sourceName = document.querySelector<HTMLElement>("#source-name")!;
const caption = document.querySelector<HTMLElement>(".workspace-caption")!;
const drawer = document.querySelector<HTMLDetailsElement>("#source-drawer")!;
const source = document.querySelector<HTMLElement>("#source")!;
const file = document.querySelector<HTMLInputElement>("#file")!;
const recordingFile = document.querySelector<HTMLInputElement>("#recording-file")!;
const inspect = document.querySelector<HTMLButtonElement>("#inspect")!;
const capture = document.querySelector<HTMLButtonElement>("#capture")!;
const cancel = document.querySelector<HTMLButtonElement>("#cancel-capture")!;
const exportRecording = document.querySelector<HTMLButtonElement>("#export-recording")!;
const openCapture = document.querySelector<HTMLButtonElement>("#open-capture")!;
const captureLabel = document.querySelector<HTMLElement>("#capture-status")!;
const status = document.querySelector<HTMLElement>("#status")!;
const results = document.querySelector<HTMLElement>("#results")!;
const detection = document.querySelector<HTMLElement>("#detection")!;
const mapDetection = document.createElement("span");
const workspaceTabs = document.querySelector<HTMLElement>(".main-tabs")!;
const mapTab = document.querySelector<HTMLButtonElement>("#map-tab")!;
const replayTab = document.querySelector<HTMLButtonElement>("#replay-tab")!;
const mapView = document.querySelector<HTMLElement>("#map-view")!;
const replayPane = document.querySelector<HTMLElement>("#replay-view")!;
const runContext = document.querySelector<HTMLElement>("#run-context")!;
const runContextLabel = document.querySelector<HTMLElement>("#run-context-label")!;
const runHistory = document.querySelector<HTMLElement>("#run-history")!;
const runList = document.querySelector<HTMLElement>("#run-list")!;
const historyNotice = document.querySelector<HTMLElement>("#history-notice")!;
const openSource = document.querySelector<HTMLButtonElement>("#open")!;
const workerStatus = document.querySelector<HTMLElement>("#worker-status")!;
const settingsMenu = new SettingsMenu(document.querySelector<HTMLDetailsElement>(".more-actions")!, [openSource, exportRecording, workerStatus]);
const captureForm = new CaptureForm(captureLabel, () => settingsMenu.open(), () => renderControls());
const compactReplay = matchMedia("(max-width: 640px)");
const historyButtons = new Map<string, HTMLButtonElement>();
for (const [selector, name] of [
  ["#open", "folder"], ["#capture", "record"], ["#open-recording", "import"], ["#export-recording", "export"],
  [".more-actions > summary", "settings"], ["#map-tab", "code"], ["#replay-tab", "replay"],
  ["#inspect", "reset"],
] as const) document.querySelector(selector)!.prepend(icon(name));

const offline = window.location.protocol === "file:";
const embedded = offline ? document.querySelector<HTMLElement>("#embedded-recording") : null;
let state = createWorkspaceState();
let inspectionSerial = 0;

function layoutWorkspaceActions(): void {
  settingsMenu.setCompact(compactReplay.matches && !replayPane.hidden && selectedRun(state) !== null);
}
compactReplay.addEventListener("change", layoutWorkspaceActions);

function decodeRecording(bytes: ArrayBuffer): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("Recording is not valid UTF-8."); }
}

function recordedSource(recording: Recording): { id: string; text: string } | undefined {
  const bundle = recordingEvidence(recording).bundle;
  const site = bundle.siteMap.find((item) => item.original !== null) ?? bundle.siteMap[0];
  const sourceId = site?.original?.sourceId ?? site?.sourceId;
  return bundle.sources.find((entry) => entry.id === sourceId) ?? bundle.sources[0];
}

function makeReplay(key: string | null): ReplayView {
  return new ReplayView(replayPane, () => recordingFile.click(), (phase) => {
    if (key !== null) dispatch({ type: "playback/changed", key, phase });
  });
}
let replayView: ReplayView | null = null;
function ensureReplayView(key: string | null): ReplayView {
  replayView ??= makeReplay(key);
  return replayView;
}

function dispatch(action: WorkspaceAction): void {
  const previous = state;
  state = workspaceReducer(state, action);
  if (state !== previous) renderWorkspace(previous);
}

const workerEffects = new WorkerEffects({ getState: () => state, dispatch });
const workerView = new WorkerStatusView(workerStatus, {
  onCheck: () => { void workerEffects.check().catch(() => {}); },
  onRepair: () => { void workerEffects.repair().catch(() => {}); },
  onPrepareTsan: () => { void workerEffects.repair("observe-tsan").catch(() => {}); },
  onCancel: () => { workerEffects.cancel(); },
});

function renderHistory(): void {
  // A single offline run is already identified in the replay header
  runHistory.hidden = !state.runs.length || (offline && state.runs.length === 1);
  historyNotice.textContent = state.historyNotice ?? "";
  // Reuse each button so selecting a run does not drop keyboard focus
  const keys = new Set(state.runs.map((run) => run.key));
  for (const [key, item] of historyButtons) {
    if (!keys.has(key)) { item.remove(); historyButtons.delete(key); }
  }
  const labels = state.runs.map((run) => {
    const kind = run.provenance === "supervised" ? "Captured" : "Imported";
    const name = boundedText(run.name, 255);
    return { kind, name, base: `${kind} · ${name}` };
  });
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label.base, (counts.get(label.base) ?? 0) + 1);
  const seen = new Map<string, number>();
  state.runs.forEach((run, index) => {
    let item = historyButtons.get(run.key);
    if (!item) {
      item = document.createElement("button");
      item.type = "button";
      item.addEventListener("click", () => { replayView?.pause(); dispatch({ type: "run/selected", key: run.key }); });
      historyButtons.set(run.key, item);
      runList.append(item);
    }
    const label = labels[index]!;
    const occurrence = (seen.get(label.base) ?? 0) + 1;
    seen.set(label.base, occurrence);
    // Put duplicate numbers first so narrow buttons still show them
    item.textContent = counts.get(label.base)! > 1 ? `${label.kind} ${occurrence} · ${label.name}` : label.base;
    item.title = item.textContent;
    item.setAttribute("aria-pressed", String(run.key === state.selectedKey));
  });
}

function renderSelection(previous: WorkspaceState): void {
  if (selectedRun(previous) === selectedRun(state)) return;
  // Retire the old timer and graph before presenting another run
  replayView?.dispose();
  const run = selectedRun(state);
  if (run) {
    replayView = makeReplay(state.selectedKey);
    replayView.open(run.recording.timeline, run.name, run.provenance === "supervised" ? "captured" : "imported",
      run.recording.companion ? { companion: run.recording.companion } : undefined);
  } else {
    replayView = state.presentation.view === "replay" ? makeReplay(null) : null;
  }
}

function renderInspectionChanges(previous: WorkspaceState): void {
  // A new source revision immediately retires the old map and selected recording
  if (previous.document.revision !== state.document.revision) {
    clearInspection(results, mapDetection);
    source.textContent = state.document.text;
    captureForm.resetForSource();
  }
  if (previous.document.inspection !== state.document.inspection && state.document.inspection) {
    renderInspection(results, mapDetection, state.document.inspection, state.document.identity);
  }
}

function recordedOutcome(recording: Recording): string {
  const { termination, code } = recording.timeline.bundle.supervisor;
  if (termination === "timeout") return "timed out";
  return `${termination}${code === null ? "" : ` ${code}`}`;
}

function renderActiveView(): void {
  const run = selectedRun(state);
  const map = state.presentation.view === "map";
  setTab(mapTab, map); setTab(replayTab, !map);
  drawer.hidden = !map || offline || !state.document.text;
  sourceName.textContent = boundedText(state.document.name ?? "Source", 120);
  // A pending or failed inspection can still have an open source document
  welcome.hidden = !map || !!embedded || !!run || !!state.importing || state.document.phase !== "empty";
  results.hidden = !state.document.inspection;
  caption.textContent = "";
  if (!map && run) {
    const trace = run.recording.timeline;
    const threads = trace.bundle.threads.length;
    caption.textContent = `${threads} ${threads === 1 ? "thread" : "threads"} · ${trace.orderedEvents.length} events`;
  }
  mapView.hidden = !map; replayPane.hidden = map;
  if (!map && !replayView) ensureReplayView(state.selectedKey);
  layoutWorkspaceActions();
  runContext.hidden = map || !run;
  if (run) {
    const origin = run.provenance === "supervised" ? "Captured here" : "Imported";
    const historical = run.revision === state.document.revision ? null : "Historical run";
    runContextLabel.textContent = [boundedText(run.name, 255), origin, `Recorded outcome: ${recordedOutcome(run.recording)}`,
      historical].filter(Boolean).join(" · ");
  }
  detection.hidden = !map;
  detection.classList.toggle("visually-hidden", !state.document.text);
  detection.textContent = mapDetection.textContent;
  exportRecording.disabled = !run;
}

function canRecord(): boolean {
  return hasSession && state.capture.kind === "idle" && state.worker.phase === "ready" && !!state.worker.generation &&
    !!state.document.inspection && !state.document.read && !state.importing;
}

function statusMessage(): string {
  // Keep errors and active file operations visible in replay
  return !hasSession && !offline ? "Session unavailable. Open the startup URL again."
    : state.importing ? "Opening recording…"
      : state.importError ? `Recording could not be opened: ${state.importError}`
        : state.document.readError ?? (state.presentation.view === "replay" && !state.document.read &&
            state.document.phase !== "error" && state.document.phase !== "partial" ? ""
          : offline ? "" : state.document.message);
}

function renderControls(): void {
  status.textContent = statusMessage();
  status.classList.toggle("visually-hidden", hasSession && state.document.phase === "empty" && !state.document.readError && !state.importing && !state.importError);
  status.classList.toggle("failure", !!state.importError || !!state.document.readError || state.document.phase === "error");
  results.setAttribute("aria-busy", String(state.document.phase === "queued" || state.document.phase === "inspecting"));
  inspect.disabled = !hasSession || !state.document.text || state.document.read !== null;
  const active = state.capture.kind !== "idle";
  const missingTsan = state.worker.phase === "ready" && state.worker.profiles?.includes("observe-tsan") === false;
  captureForm.renderTsan(active, missingTsan);
  capture.disabled = !canRecord() || (missingTsan && captureForm.tsanEnabled);
  cancel.hidden = !active;
  cancel.disabled = state.capture.kind === "active" && state.capture.canceling;
  captureLabel.textContent = state.capture.message;
  openCapture.hidden = state.capture.kind !== "idle" || state.capture.retry === null;
  openCapture.textContent = "Retry loading capture";
}

function renderWorkspace(previous: WorkspaceState): void {
  renderInspectionChanges(previous);
  renderSelection(previous);
  if (previous.runs !== state.runs || previous.selectedKey !== state.selectedKey || previous.historyNotice !== state.historyNotice) renderHistory();
  if (previous.worker !== state.worker) workerView.render(state.worker);
  renderActiveView();
  renderControls();
}

interface InspectionRequest { text: string; revision: number; requestId: number }
const scheduler = new AutoInspect<InspectionRequest, Inspection>({
  inspect: ({ text }, signal) => inspectSource(text, signal),
  onStart: ({ revision, requestId }) => dispatch({ type: "inspection/started", revision, requestId }),
  onResult: (request, result) => {
    // The reducer accepts only the latest request for the current revision
    dispatch({ type: "inspection/ready", revision: request.revision, requestId: request.requestId, result });
    if (state.document.inspection === result && state.capture.kind === "refreshing") captureWorkflow.resume(state.capture.snapshot, result);
  },
  onError: (request, error) => {
    dispatch({ type: "inspection/failed", revision: request.revision, requestId: request.requestId, message: errorMessage(error) });
    if (state.capture.kind === "refreshing" && state.document.revision === request.revision && state.document.phase === "error") {
      dispatch({ type: "capture/refresh-failed", message: `Source refresh failed: ${errorMessage(error)}` });
    }
  },
});

function scheduleInspection(): void {
  if (!hasSession || !state.document.text || state.document.read) return;
  const request = { text: state.document.text, revision: state.document.revision, requestId: ++inspectionSerial };
  dispatch({ type: "inspection/queued", revision: request.revision, requestId: request.requestId });
  scheduler.schedule(request);
}

function resumeInterruptedInspection(read: WorkspaceState["document"]["read"]): void {
  // A file read can hide a completed inspection before the original source returns
  if (read?.previousPhase === "queued" || read?.previousPhase === "inspecting") scheduleInspection();
}

const captureWorkflow = createCaptureWorkflow({
  getState: () => state, dispatch, scheduleInspection, checkWorker: () => { void workerEffects.check(); },
  capture, cancel, openCapture, form: captureForm,
});

exportRecording.addEventListener("click", () => {
  const run = selectedRun(state);
  if (!run) return;
  const id = run.runId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "recording";
  const url = URL.createObjectURL(new Blob([run.text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url; link.download = `witnesslane-${id}.json`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
});

mapTab.addEventListener("click", () => { replayView?.pause(); dispatch({ type: "view/selected", view: "map" }); });
replayTab.addEventListener("click", () => dispatch({ type: "view/selected", view: "replay" }));
workspaceTabs.addEventListener("keydown", (event) => {
  if (event.target !== mapTab && event.target !== replayTab) return;
  const target = event.key === "Home" ? mapTab : event.key === "End" ? replayTab
    : event.key === "ArrowLeft" || event.key === "ArrowRight" ? event.target === mapTab ? replayTab : mapTab : null;
  if (!target || target.hidden) return;
  event.preventDefault(); target.click(); target.focus();
});

openSource.addEventListener("click", () => file.click());
document.querySelector<HTMLButtonElement>("#open-recording")!.addEventListener("click", () => recordingFile.click());

function failSourceRead(id: string, message: string): void {
  const read = state.document.read;
  if (read?.id !== id) return;
  dispatch({ type: "document/read-failed", id, message });
  resumeInterruptedInspection(read);
}

file.addEventListener("change", () => {
  const selected = file.files?.[0]; file.value = "";
  if (selected) void openSourceFile(selected);
});

async function openSourceFile(selected: File): Promise<void> {
  const id = crypto.randomUUID();
  replayView?.pause();
  dispatch({ type: "document/read-started", id });
  if (selected.size > 64 * 1024) {
    failSourceRead(id, "File exceeds the 64 KiB limit.");
    return;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await selected.arrayBuffer());
  } catch {
    failSourceRead(id, "Unable to open file. Use a valid UTF-8 text file.");
    return;
  }
  if (state.document.read?.id !== id) return;
  scheduler.cancelPending();
  dispatch({ type: "document/read-completed", id, text, name: selected.name });
  scheduleInspection();
}

async function importRecording(name: string, read: () => Promise<string> | string,
  provenance: "imported" | "supervised" = "imported"): Promise<void> {
  const id = crypto.randomUUID();
  replayView?.pause();
  const interrupted = state.document.read;
  dispatch({ type: "import/started", id });
  resumeInterruptedInspection(interrupted);
  try {
    const recordingText = await read();
    const recording = await readRecording(recordingText, provenance);
    const sources = recordingEvidence(recording).bundle.sources;
    const original = recordedSource(recording);
    if (!original) throw new Error("Recording does not include source text.");
    const submitted = sources.find((entry) => entry.id === "submitted");
    let originalText = original.text;
    // Only use submitted bytes when they describe the recorded source
    if (submitted) {
      try { if (canonicalize(submitted.text) === original.text) originalText = submitted.text; }
      catch (error) { if (!(error instanceof SourceError)) throw error; }
    }
    if (state.importing?.id !== id || state.importing.revision !== state.document.revision) return;
    // Source and recording become visible together after validation
    const run: WorkspaceRun = { key: crypto.randomUUID(), runId: recordingEvidence(recording).bundle.runId, revision: null,
      source: originalText, recording, text: recordingText, name, provenance, workerGeneration: null, capturePlanId: null };
    scheduler.cancelPending();
    dispatch({ type: "import/committed", id, run });
    scheduleInspection();
  } catch (error) {
    dispatch({ type: "import/failed", id, message: errorMessage(error) });
  }
}

recordingFile.addEventListener("change", () => {
  const selected = recordingFile.files?.[0]; recordingFile.value = "";
  if (selected) openRecordingFile(selected);
});

function openRecordingFile(selected: File): void {
  void importRecording(selected.name, async () => {
    if (selected.size > MAX_RECORDING_DOCUMENT_BYTES) throw new Error("Recording exceeds the storage limit.");
    return decodeRecording(await selected.arrayBuffer());
  });
}

if (!embedded) bindFileEntry(welcome, offline ? null : openSourceFile, openRecordingFile);

function embeddedBytes(node: HTMLElement): Uint8Array {
  const encoded = node.textContent ?? "";
  if (encoded.length > Math.ceil(MAX_RECORDING_DOCUMENT_BYTES / 3) * 4) throw new Error("Recording exceeds the storage limit.");
  const binary = atob(encoded);
  if (binary.length > MAX_RECORDING_DOCUMENT_BYTES) throw new Error("Recording exceeds the storage limit.");
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

inspect.addEventListener("click", () => scheduleInspection());
window.addEventListener("pagehide", () => {
  scheduler.cancelPending(); workerView.dispose(); workerEffects.dispose(); captureWorkflow.dispose(); replayView?.dispose(); disposeInspection(results);
});
clearInspection(results, mapDetection);
renderHistory();
renderWorkspace({ ...state, worker: { ...state.worker } });
if (hasSession) void workerEffects.check(true).catch(() => {});
else document.getElementById("target-config")!.remove();
if (offline) {
  for (const id of ["open", "capture", "worker-status"]) {
    const control = document.getElementById(id);
    if (control) control.hidden = true;
  }
  // A file opens a single workspace with no source tab to switch back to
  workspaceTabs.hidden = inspect.hidden = true;
  mapView.setAttribute("role", "region");
  replayPane.setAttribute("role", "region");
}
if (embedded) {
  dispatch({ type: "view/selected", view: "replay" });
  const expectedHash = embedded.dataset["provenanceSha256"];
  const wantsSupervised = embedded.dataset["provenance"] === "supervised";
  void (async () => {
    let provenance: "imported" | "supervised" = "imported";
    let text = "";
    try {
      const bytes = embeddedBytes(embedded);
      text = decodeRecording(bytes.buffer as ArrayBuffer);
      if (wantsSupervised && expectedHash && (await sha256Hex(bytes)) === expectedHash) {
        provenance = "supervised";
      }
    } catch (error) {
      void importRecording("Local recording", () => { throw error; }, "imported");
      return;
    }
    void importRecording("Local recording", () => text, provenance);
  })();
}
