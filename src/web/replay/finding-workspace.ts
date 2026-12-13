// Shows the controls for an investigation without creating a second replay

import { element } from "../display";
import { icon } from "../icons";
import { action } from "../event-display";

export type FindingViewMode = "split" | "finding" | "functions";

export class FindingWorkspace {
  readonly host = element("div");
  private readonly viewSwitch = element("div");
  private readonly split = action("Split view", () => this.setMode("split"));
  private readonly finding = action("Finding evidence", () => this.setMode("finding"));
  private readonly functions = action("Functions", () => this.setMode("functions"));
  private readonly context = action("Wait matrix", () => this.showContext(this.context.getAttribute("aria-expanded") !== "true"));
  private readonly rawReport: HTMLButtonElement;
  private mode: FindingViewMode = "split";

  constructor(private readonly container: HTMLElement, back: () => void,
    private readonly onMode?: (mode: FindingViewMode) => void, private readonly onContext?: (visible: boolean) => void,
    showReport?: () => void) {
    this.host.className = "finding-workspace";
    this.host.setAttribute("role", "group");
    this.host.setAttribute("aria-label", "Finding workspace");
    this.viewSwitch.className = "finding-view-switch";
    this.viewSwitch.setAttribute("role", "group");
    this.viewSwitch.setAttribute("aria-label", "Finding layout");
    this.functions.prepend(icon("map"));
    this.split.prepend(icon("split"));
    this.finding.prepend(icon("finding"));
    this.viewSwitch.append(this.functions, this.split, this.finding);
    this.rawReport = action("Raw report", () => showReport?.());
    this.rawReport.hidden = true;
    const leave = action("Back to replay", back);
    leave.prepend(icon("back"));
    this.host.append(leave, this.viewSwitch, this.context, this.rawReport);
    this.viewSwitch.hidden = !onMode;
    this.host.hidden = true;
  }

  private defaultMode(): FindingViewMode {
    if (typeof window === "undefined") return "split";
    const styled = typeof getComputedStyle !== "function" || getComputedStyle(this.container).display !== "block";
    return styled && window.innerWidth > 900 ? "split" : "finding";
  }

  open(context: "Wait matrix" | "Journal evidence" | null = null): void {
    const alreadyOpen = !this.host.hidden;
    const sameContext = !!context && !this.context.hidden && this.context.textContent === context;
    this.host.hidden = false;
    this.container.dataset["findingWorkspace"] = "open";
    this.context.hidden = !context;
    if (context) this.context.textContent = context;
    if (!alreadyOpen) {
      this.setMode(this.defaultMode());
      this.showContext(false);
    } else if (!sameContext) this.showContext(false);
  }

  close(): void {
    this.host.hidden = true;
    delete this.container.dataset["findingWorkspace"];
    delete this.container.dataset["findingContext"];
    delete this.container.dataset["findingFunctions"];
    delete this.container.dataset["findingLayout"];
    delete this.container.dataset["findingReport"];
  }

  showReportAction(available: boolean): void { this.rawReport.hidden = !available; }

  showFinding(): void {
    this.setMode(this.mode === "split" ? "split" : this.defaultMode());
  }

  private setMode(mode: FindingViewMode): void {
    this.mode = mode;
    this.split.setAttribute("aria-pressed", String(mode === "split"));
    this.finding.setAttribute("aria-pressed", String(mode === "finding"));
    this.functions.setAttribute("aria-pressed", String(mode === "functions"));
    this.container.dataset["findingLayout"] = mode;
    this.container.toggleAttribute("data-finding-functions", mode === "functions");
    this.onMode?.(mode);
  }

  private showContext(visible: boolean): void {
    this.context.setAttribute("aria-expanded", String(visible));
    this.container.dataset["findingContext"] = visible ? "expanded" : this.context.hidden ? "none" : "collapsed";
    this.onContext?.(visible);
  }
}
