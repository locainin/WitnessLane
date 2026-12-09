// Renders worker readiness and repair controls
// Shows available actions for the current worker state
// Connects user actions to the worker workflow

import type { WorkerPhase, WorkerState } from "../workspace/state";
import type { WorkerRepair } from "../../core/worker/protocol";
import { bindDismissibleDetails, element } from "../display";
import { action } from "../event-display";

interface WorkerStatusActions {
  onCheck(): void;
  onRepair(): void;
  onPrepareTsan(): void;
  onCancel(): void;
}

const phaseLabels: Record<WorkerPhase, string> = {
  unknown: "Unknown", checking: "Checking", ready: "Ready", missing: "Missing", incompatible: "Incompatible",
  changed: "Changed", repairing: "Repairing", busy: "Busy", unavailable: "Unavailable",
};

const repairLabels: Record<WorkerRepair["phase"], string> = {
  queued: "Waiting to start repair.", building: "Building the worker.", verifying: "Verifying worker files.",
  testing: "Testing the worker.", stopping: "Stopping repair and cleaning up.", activating: "Activating the verified worker.", ready: "Repair complete.",
  failed: "Repair failed.", canceled: "Repair canceled.",
};
const terminalRepairPhases = new Set<WorkerRepair["phase"]>(["ready", "failed", "canceled"]);

function canCancel(repair: WorkerState["repair"]): boolean {
  return repair !== null && !repair.canceling && repair.phase !== "stopping" && repair.phase !== "activating";
}

// This view presents the workspace state and dispatches actions without owning worker state
export class WorkerStatusView {
  private readonly details = element("details");
  private readonly label = element("span");
  private readonly message = element("p");
  private readonly generation = element("p");
  private readonly issues = element("ul");
  private readonly progress = element("p");
  private readonly error = element("p");
  private readonly check: HTMLButtonElement;
  private readonly repair: HTMLButtonElement;
  private readonly prepareTsan: HTMLButtonElement;
  private readonly cancel: HTMLButtonElement;
  private readonly dismissible: { dispose(): void };

  constructor(container: HTMLElement, actions: WorkerStatusActions) {
    const region = element("section");
    region.className = "worker-status";
    region.setAttribute("aria-label", "Worker readiness");
    const summary = element("summary");
    // Announce phase changes even when the details card is closed
    this.label.setAttribute("aria-live", "polite");
    const review = element("span", "Review details"); review.className = "worker-review";
    summary.append(this.label, review);
    const card = element("div"); card.className = "worker-status-card";
    this.message.setAttribute("role", "status");
    this.issues.setAttribute("aria-label", "Worker diagnostics");
    this.progress.setAttribute("aria-live", "polite");
    this.error.className = "worker-status-error";
    const heading = element("div"); heading.className = "worker-status-heading";
    const close = action("Close", () => { this.details.open = false; summary.focus(); });
    close.setAttribute("aria-label", "Close worker details");
    heading.append(element("h2", "Isolated capture worker"), close);
    const controls = element("div"); controls.className = "worker-status-actions";
    this.check = action("Check worker", actions.onCheck);
    this.repair = action("Repair worker", actions.onRepair);
    this.prepareTsan = action("Prepare ThreadSanitizer worker", actions.onPrepareTsan);
    this.cancel = action("Cancel repair", actions.onCancel);
    controls.append(this.check, this.repair, this.prepareTsan, this.cancel);
    card.append(heading, this.message, this.generation, this.issues, this.progress, this.error, controls);
    this.details.append(summary, card);
    region.append(this.details);
    container.replaceChildren(region);
    this.dismissible = bindDismissibleDetails(this.details, summary, { panel: card, align: "right" });
  }

  dispose(): void {
    this.dismissible.dispose();
  }

  render(state: WorkerState): void {
    this.label.textContent = `Worker: ${phaseLabels[state.phase]}`;
    this.renderDetails(state);
    this.renderRepair(state.repair, state.message, state.phase === "repairing");
    this.renderActions(state);
  }

  private renderDetails(state: WorkerState): void {
    // A health summary can repeat the first detailed issue
    this.message.textContent = state.issues.some((issue) => issue.message === state.message) ? "" : state.message;
    this.message.hidden = this.message.textContent.length === 0;
    this.generation.textContent = state.generation ? `Worker generation ${state.generation}` : "Worker generation not available.";
    this.issues.replaceChildren(...state.issues.map((issue) => element("li", issue.message)));
    this.issues.hidden = state.issues.length === 0;
  }

  private renderRepair(repair: WorkerState["repair"], message: string, repairing: boolean): void {
    this.progress.hidden = !repairing || !repair || terminalRepairPhases.has(repair.phase);
    // Stopping means cleanup is still running, not that cancellation finished
    this.progress.textContent = !repair ? "" : repair.phase === "stopping" ? repairLabels.stopping
      : repair.canceling ? "Canceling repair…" : repairLabels[repair.phase];
    this.error.hidden = !repair?.error || message.includes(repair.error.message);
    this.error.textContent = repair?.error?.message ?? "";
  }

  private renderActions(state: WorkerState): void {
    const busy = state.phase === "checking" || state.phase === "repairing";
    this.check.disabled = busy;
    this.repair.hidden = !state.canRepair || busy || state.phase === "busy";
    this.prepareTsan.hidden = state.phase !== "ready" || state.profiles?.includes("observe-tsan") !== false;
    this.cancel.hidden = state.phase !== "repairing";
    // Atomic activation cannot be interrupted safely
    this.cancel.disabled = !canCancel(state.repair);
  }
}
