// Presents choices for ambiguous foreign source regions
// Returns the selected region to the capture workflow
// Allows selection to be canceled without starting a run

import type { SourceRegion } from "../../core/source/protocol";

// A region is a build choice for one immutable source snapshot
export class RegionSelection {
  private dismiss: (() => void) | null = null;

  choose(source: string, regions: SourceRegion[], allowNone: boolean): Promise<string | null> {
    this.cancel();
    const dialog = document.createElement("dialog");
    dialog.className = "region-selection";
    dialog.setAttribute("aria-labelledby", "region-selection-title");
    const heading = document.createElement("h2");
    heading.id = "region-selection-title";
    heading.textContent = "Choose source region";
    const description = document.createElement("p");
    description.textContent = "Select the embedded code to include in this capture.";
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.append(heading, description);
    document.body.append(dialog);
    return new Promise((resolve) => {
      let finished = false;
      const dismiss = (): void => finish(null);
      const finish = (selection: string | null): void => {
        if (finished) return;
        finished = true;
        if (this.dismiss === dismiss) this.dismiss = null;
        dialog.close();
        dialog.remove();
        if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
        resolve(selection);
      };
      this.dismiss = dismiss;
      dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(null); });
      for (const region of regions) {
        const option = document.createElement("section");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = `Use ${region.language === "c" ? "C" : "Rust"} · lines ${region.range.startLine}–${region.range.endLine}`;
        button.addEventListener("click", () => finish(region.id));
        const excerpt = document.createElement("pre");
        excerpt.textContent = source.slice(region.range.start, Math.min(region.range.end, region.range.start + 800));
        option.append(button, excerpt);
        dialog.append(option);
      }
      if (allowNone) {
        const hostOnly = document.createElement("button");
        hostOnly.type = "button";
        hostOnly.textContent = "Use entry-point source only";
        hostOnly.addEventListener("click", () => finish("none"));
        dialog.append(hostOnly);
      }
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "Cancel";
      cancel.addEventListener("click", () => finish(null));
      dialog.append(cancel);
      dialog.showModal();
    });
  }

  cancel(): void { this.dismiss?.(); }
}
