// Reads and validates the capture controls
// Keeps field errors and one-shot observation settings with the form

import type { CaptureOptions } from "../../core/capture/options";
import { targetEnvHelp, TargetEnvSchema, type TargetEnv } from "../../core/capture/target-env";
import { errorMessage } from "../display";
import { CaptureSettingsError, parseCaptureSettings, type CaptureSettingsField } from "./settings";

type Field = CaptureSettingsField | "environment";

export class CaptureForm {
  private readonly settings = document.querySelector<HTMLDetailsElement>("#capture-settings")!;
  private readonly environment = document.querySelector<HTMLTextAreaElement>("#target-env")!;
  private readonly deadline = document.querySelector<HTMLInputElement>("#capture-deadline")!;
  private readonly tsan = document.querySelector<HTMLInputElement>("#capture-tsan")!;
  private readonly tsanStatus = document.querySelector<HTMLElement>("#capture-tsan-status")!;
  private readonly archive = document.querySelector<HTMLInputElement>("#capture-archive")!;
  private readonly focus = document.querySelector<HTMLSelectElement>("#capture-focus")!;
  private readonly lines = document.querySelector<HTMLInputElement>("#capture-lines")!;
  private readonly linesLabel = document.querySelector<HTMLLabelElement>("#capture-lines-label")!;
  private readonly controls: Record<Field, HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement> = {
    environment: this.environment, deadline: this.deadline, archive: this.archive, focus: this.focus, lines: this.lines,
  };
  private readonly errors: Record<Field, HTMLElement> = {
    environment: document.querySelector<HTMLElement>("#target-env-error")!,
    deadline: document.querySelector<HTMLElement>("#capture-deadline-error")!,
    archive: document.querySelector<HTMLElement>("#capture-archive-error")!,
    focus: document.querySelector<HTMLElement>("#capture-focus-error")!,
    lines: document.querySelector<HTMLElement>("#capture-lines-error")!,
  };

  private syncFocus(): void {
    this.lines.hidden = this.linesLabel.hidden = this.focus.value !== "source-lines";
  }

  constructor(private readonly label: HTMLElement, private readonly openMenu: () => void, onTsanChange: () => void) {
    // A restored page must not silently opt in to another detector run
    this.tsan.checked = false;
    this.syncFocus();
    window.addEventListener("pageshow", () => { this.tsan.checked = false; this.syncFocus(); onTsanChange(); });
    this.tsan.addEventListener("change", onTsanChange);
    this.focus.addEventListener("change", () => {
      this.syncFocus();
      this.clearError("focus");
      this.clearError("lines");
    });
    for (const field of ["environment", "deadline", "archive", "lines"] as const) {
      this.controls[field].addEventListener("input", () => this.clearError(field));
    }
  }

  get tsanEnabled(): boolean { return this.tsan.checked; }

  renderTsan(active: boolean, missing: boolean): void {
    this.tsanStatus.hidden = !missing;
    this.tsan.disabled = active || (missing && !this.tsan.checked);
  }

  resetTsan(): void { this.tsan.checked = false; }

  resetForSource(): void {
    this.lines.value = "";
    for (const field of ["environment", "deadline", "archive", "focus", "lines"] as const) this.clearError(field);
  }

  read(): { targetEnv: TargetEnv; captureOptions?: CaptureOptions } | null {
    // Split only at the first equals sign so values can contain the rest
    const entries = this.environment.value.split("\n").filter((line) => line.trim()).map((line) => {
      const split = line.indexOf("=");
      return split === -1 ? [line] : [line.slice(0, split), line.slice(split + 1)];
    });
    const targetEnv = TargetEnvSchema.safeParse(entries);
    if (!targetEnv.success) {
      this.showError("environment", targetEnvHelp);
      return null;
    }
    try {
      if (this.deadline.validity.badInput) throw new CaptureSettingsError("deadline", "Enter a whole number.");
      if (this.archive.validity.badInput) throw new CaptureSettingsError("archive", "Enter a whole number.");
      const captureOptions = parseCaptureSettings({ deadline: this.deadline.value, archive: this.archive.value,
        tsan: this.tsan.checked, focus: this.focus.value, lines: this.lines.value });
      return { targetEnv: targetEnv.data, ...(Object.keys(captureOptions).length ? { captureOptions } : {}) };
    } catch (error) {
      if (error instanceof CaptureSettingsError) this.showError(error.field, error.message);
      else this.label.textContent = errorMessage(error);
      return null;
    }
  }

  private clearError(field: Field): void {
    const message = this.errors[field];
    // Leave unrelated capture status messages in place
    if (this.label.textContent === message.textContent) this.label.textContent = "";
    message.hidden = true;
    message.textContent = "";
    this.controls[field].removeAttribute("aria-invalid");
  }

  private showError(field: Field, message: string): void {
    const control = this.controls[field];
    this.errors[field].textContent = message;
    this.errors[field].hidden = false;
    control.setAttribute("aria-invalid", "true");
    this.label.textContent = message;
    // Open the setting that owns the error before moving focus
    if (field !== "environment") this.settings.open = true;
    this.openMenu();
    control.focus();
  }
}
