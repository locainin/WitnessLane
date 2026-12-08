// Renders replay loop and range controls
// Connects the selected loop mode to playback
// Keeps loop state independent of capture execution

import { bindDismissibleDetails, element } from "../display";
import type { LoopMode, PlaybackController, PlaybackRange } from "./playback";

// Loop limits are event numbers; replay always reconstructs their earlier prefix
export class LoopControls {
  readonly host = element("details");
  private readonly summary = element("summary", "Loop: Off");
  private readonly mode = element("select");
  private readonly start = element("input");
  private readonly end = element("input");
  private readonly range = element("div");
  private readonly message = element("p");
  private valid = true;
  private waitingForFinding = false;
  private readonly popover: ReturnType<typeof bindDismissibleDetails>;

  constructor(private readonly playback: PlaybackController, private readonly length: () => number,
    private readonly cursor: () => number, private readonly finding: () => PlaybackRange | null,
    private readonly pause: () => void, private readonly onChange: () => void) {
    this.host.className = "playback-loop";
    this.mode.setAttribute("aria-label", "Loop mode");
    for (const [value, label] of [["off", "Off"], ["recording", "Recording"], ["range", "Selected range"], ["finding", "Finding context"]]) {
      const option = element("option", label); option.value = value!; this.mode.append(option);
    }
    this.mode.addEventListener("change", () => this.applyMode());
    this.start.type = "number"; this.start.min = "1"; this.start.step = "1";
    this.end.type = "number"; this.end.min = "1"; this.end.step = "1";
    this.start.setAttribute("aria-label", "First loop event");
    this.end.setAttribute("aria-label", "Last loop event");
    this.start.addEventListener("input", () => this.applyRange());
    this.end.addEventListener("input", () => this.applyRange());
    const first = element("label", "First event "); first.append(this.start);
    const last = element("label", "Last event "); last.append(this.end);
    this.range.append(first, last); this.range.hidden = true;
    this.message.setAttribute("role", "status");
    const panel = element("div"); panel.className = "playback-loop-panel";
    const label = element("label", "Loop "); label.append(this.mode);
    panel.append(label, this.range, this.message);
    this.host.append(this.summary, panel);
    this.popover = bindDismissibleDetails(this.host, this.summary, { panel, align: "right" });
  }

  get ready(): boolean { return this.valid; }

  dispose(): void { this.popover.dispose(); }

  reset(): void {
    this.playback.reset();
    this.host.open = false;
    this.mode.value = "off";
    this.mode.disabled = this.length() === 0;
    this.start.value = "1";
    this.end.value = String(this.length());
    this.start.max = this.end.max = String(this.length());
    this.start.removeAttribute("aria-invalid");
    this.end.removeAttribute("aria-invalid");
    this.range.hidden = true;
    this.waitingForFinding = false;
    this.valid = true;
    this.message.textContent = "";
    this.updateSummary();
  }

  // Bind a finding only when a specific recorded finding is selected
  refresh(): void {
    if (!this.waitingForFinding) return;
    const context = this.finding();
    if (context && this.playback.setLoop("finding", context)) {
      this.waitingForFinding = false;
      this.valid = true;
      this.message.textContent = "";
      this.onChange();
    }
  }

  // A newly selected finding replaces the previous witness range
  selectFinding(): void {
    if (this.mode.value !== "finding") return;
    const context = this.finding();
    this.valid = context !== null && this.playback.setLoop("finding", context);
    this.waitingForFinding = !this.valid;
    if (!this.valid) this.playback.setLoop("off");
    this.message.textContent = this.valid ? "" : "Select a recorded finding to loop its context.";
    this.onChange();
  }

  private updateSummary(): void {
    const label = this.mode.selectedOptions[0]?.textContent ?? "Off";
    this.summary.textContent = `Loop: ${label}`;
  }

  private applyMode(): void {
    this.pause();
    this.waitingForFinding = false;
    const mode = this.mode.value as LoopMode;
    this.range.hidden = mode !== "range";
    if (mode === "range") {
      const first = Math.max(1, Math.min(this.length(), this.cursor() || 1));
      this.start.value = String(first);
      this.end.value = String(this.length());
      this.applyRange();
    } else if (mode === "finding") {
      const context = this.finding();
      this.valid = !!context && this.playback.setLoop(mode, context);
      this.waitingForFinding = !this.valid;
      this.message.textContent = this.valid ? "" : "Select a recorded finding to loop its context.";
    } else {
      this.valid = this.playback.setLoop(mode);
      this.message.textContent = "";
    }
    this.updateSummary();
    this.onChange();
  }

  private applyRange(): void {
    this.pause();
    const first = this.start.valueAsNumber;
    const last = this.end.valueAsNumber;
    this.valid = Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 1 && first <= last && last <= this.length() &&
      this.playback.setLoop("range", { start: first - 1, end: last });
    this.start.setAttribute("aria-invalid", String(!this.valid));
    this.end.setAttribute("aria-invalid", String(!this.valid));
    this.message.textContent = this.valid ? "" : "Choose event numbers within the recording, with first no later than last.";
    this.onChange();
  }
}
