// Keeps the exact run ID available without repeating it across the workspace

import { element } from "../display";
import { action } from "../event-display";

export class RecordingIdentity {
  readonly host = element("div");
  private readonly value = element("code");
  private readonly status = element("p");

  constructor() {
    this.host.className = "recording-identity";
    this.value.className = "recording-run-id";
    this.value.tabIndex = 0;
    this.value.setAttribute("aria-label", "Recording run ID");
    this.status.setAttribute("role", "status");
    this.host.append(this.value, action("Copy run ID", () => { void this.copy(); }), this.status);
  }

  set(id: string): void {
    this.value.textContent = id;
    this.status.textContent = "";
  }

  private async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.value.textContent ?? "");
      this.status.textContent = "Run ID copied";
    } catch {
      // Offline viewers can still select the exact ID for manual copying
      this.value.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(this.value);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      this.status.textContent = "Run ID selected. Use the copy shortcut.";
    }
  }
}
