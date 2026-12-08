// Coordinates the selected finding and explanation steps
// Connects report details with the central scene
// Keeps explanation selection separate from replay position

import type { ReportStep } from "../../interaction/picture";
import { raceNeighborhood, type AddressSpan } from "../../../core/replay/evidence-query";
import { reviewWaitReportCycles } from "../../../core/mutex/native/custody";
import type { ValidatedTrace } from "../../../core/trace";
import type { DetectorFrame, DetectorReport, NativeRecordingBundle } from "../../../core/recording/native";
import type { NativeWaitCycle } from "../../../core/wait/native/analysis";
import { raceDiagram } from "./race-diagram";
import { waitCycleDiagram } from "./wait-diagram";
import { appendDetectorAccessSource, detectorAccessLabels } from "./format";
import { element } from "../../display";
import { action } from "../../event-display";

// A report describes evidence for a whole run, not a chosen event occurrence
export class FindingScene {
  readonly host = element("section");
  readonly evidencePane = element("div");
  private reports: readonly DetectorReport[] = [];
  private trace: ValidatedTrace | null = null;
  private evidence: NativeRecordingBundle | undefined;
  private fallback: HTMLElement | null = null;
  private selected = -1;
  private selectedCycle = 0;
  private generation = 0;
  private dedicatedTsan = false;
  private processUnproved = false;
  private reactivate: ((restart: boolean) => void) | null = null;
  private chooseWaitEdge: ((reportId: string, cycle: NativeWaitCycle, index: number) => void) | null = null;
  private rafId = 0;
  private readonly steps = new Map<string, number>();

  constructor(private readonly showContext: (index: number, cycleIndex: number) => void,
    private readonly sourceLink: (index: number, frame: DetectorFrame, cycleIndex: number) => HTMLButtonElement,
    private readonly hasObservations: (range: AddressSpan) => boolean,
    private readonly followRange: (range: AddressSpan) => void,
    private readonly present: (step: ReportStep | null) => void,
    private readonly prepareNavigation: () => void) {
    this.host.className = "finding-scene";
    this.host.setAttribute("aria-label", "Finding focus");
    this.host.hidden = true;
    this.evidencePane.className = "finding-evidence";
    this.evidencePane.tabIndex = 0;
    this.evidencePane.setAttribute("role", "region");
    this.evidencePane.setAttribute("aria-label", "Walkthrough evidence");
  }

  set(reports: readonly DetectorReport[], trace: ValidatedTrace, fallback: HTMLElement | null = null,
    dedicatedTsan = false, evidence?: NativeRecordingBundle, processUnproved = false): void {
    this.generation++;
    this.reports = reports;
    this.trace = trace;
    this.evidence = evidence;
    this.fallback = fallback;
    this.dedicatedTsan = dedicatedTsan;
    this.processUnproved = processUnproved;
    this.selected = -1;
    this.selectedCycle = 0;
    this.steps.clear();
    this.present(null);
    this.select(0);
  }

  select(index: number, cycleIndex = 0, restart = false): void {
    const report = this.reports[index];
    // A jump restarts the selected cycle; source and context links keep its step
    if (restart && report) this.steps.delete(JSON.stringify([report.id, cycleIndex]));
    if (this.selected === index && this.selectedCycle === cycleIndex) { this.reactivate?.(restart); return; }
    this.selected = index;
    this.selectedCycle = cycleIndex;
    const generation = ++this.generation;
    const current = (): boolean => this.generation === generation;
    this.reactivate = null;
    this.chooseWaitEdge = null;
    this.host.replaceChildren();
    this.host.scrollTop = 0;
    this.host.hidden = !report && !this.fallback;
    if (!report) {
      if (this.fallback) this.host.append(this.fallback);
      return;
    }
    const cycles = report.kind === "active-wait-cycle" && this.trace && this.evidence
      ? reviewWaitReportCycles(this.trace, this.evidence, report.raw) : [];
    const historical = report.kind === "active-wait-cycle" && !cycles.length;
    const heading = element("h2", report.kind === "data-race" ? "Reported data race" : historical ? "Historical wait report"
      : this.processUnproved ? "Wait cycle diagnostic · process-unproved" : "Observed wait cycle");
    const headingRow = element("div");
    headingRow.className = "finding-scene-heading";
    const context = action("Show context", () => { if (current()) this.showContext(index, cycleIndex); });
    context.className = "finding-context";
    const position = cycles.length > 1 ? `Cycle ${cycleIndex + 1} of ${cycles.length} · Report ${index + 1} of ${this.reports.length}`
      : `${index + 1} / ${this.reports.length}`;
    const title = element("div");
    heading.tabIndex = -1;
    title.append(heading, element("span", position));
    headingRow.append(title, context);
    const provenance = element("p", report.kind === "data-race"
      ? `External TSan-format report${this.processUnproved ? " · process-unproved" : ""} · ${this.dedicatedTsan ? "separate detector channel" : "shared standard error"} · producer not authenticated`
      : `Supervisor snapshot${this.processUnproved ? " · process-unproved" : ""} · observation channels are not authenticated`);
    provenance.className = "finding-provenance";
    this.host.append(headingRow, provenance);
    if (historical) {
      this.present(null);
      this.host.append(element("p", "The retained report lacks qualified mutex ownership. Its raw evidence remains available in the report."));
      return;
    }
    if (report.kind === "data-race") {
      const neighborhood = raceNeighborhood(report);
      const subject = element("section");
      subject.className = "finding-subject";
      subject.append(element("h3", neighborhood.overlap
        ? `Reported overlap ${neighborhood.overlap.start}–${neighborhood.overlap.endExclusive}`
        : "Reported access ranges"));
      subject.append(element("p", "Object identity unresolved · Occurrence unresolved · end exclusive"));
      const overlap = neighborhood.overlap;
      if (!this.processUnproved && overlap && this.hasObservations(overlap)) {
        subject.append(action("Follow reported byte range", () => {
          if (!current()) return;
          this.prepareNavigation(); this.followRange(overlap);
        }));
      }
      const diagram = raceDiagram(neighborhood.accesses, overlap, (frame) => this.sourceLink(index, frame, cycleIndex));
      const details = element("details");
      details.append(element("summary", "Compare byte ranges"), diagram);
      const accessList = element("div"); accessList.className = "finding-accesses";
      const rows = neighborhood.accesses.map((access) => {
        const row = element("section"); row.className = "finding-access";
        const label = detectorAccessLabels(access).summary;
        row.append(element("h3", label), element("code", `${access.address} · ${access.size} bytes`));
        appendDetectorAccessSource(row, access, (frame) => this.sourceLink(index, frame, cycleIndex));
        accessList.append(row);
        return row;
      });
      this.walkthrough(neighborhood.accesses.length + 1, (step) => {
        const access = neighborhood.accesses[step];
        return access ? `Reported access ${step + 1}`
          : overlap ? "Shared reported range" : "No common byte range";
      }, (step) => {
        accessList.dataset["step"] = step < rows.length ? "access" : overlap ? "shared" : "summary";
        diagram.dataset["step"] = accessList.dataset["step"];
        rows.forEach((row, rowIndex) => {
          if (step === rowIndex) row.setAttribute("aria-current", "step");
          else row.removeAttribute("aria-current");
        });
        return rows[step] ?? subject;
      }, { report, openAccess: (i) => {
        if (!current()) return;
        const frame = report.accesses[i]?.frames.find(f => f.sourceId !== null && f.range !== null);
        if (frame) this.sourceLink(index, frame, cycleIndex).click();
      } });
      this.evidencePane.append(accessList, subject, details);
    } else {
      const cycle = cycles[cycleIndex];
      this.host.append(element("p", "A pending request alone does not prove a blocked thread."));
      if (cycle) {
        const diagram = waitCycleDiagram(cycle, (siteId, label) => {
          const site = this.trace?.bundle.siteMap.find((item) => item.id === siteId);
          if (!site) return null;
          const { sourceId, range } = site.original ?? site;
          const link = this.sourceLink(index, { function: null, file: null, line: range.startLine,
            column: null, sourceId, range }, cycleIndex);
          const labelText = ({ request: "Request", acquisition: "Acquisition", join: "Join", "thread entry": "Thread entry" })[label] ?? "Source";
          link.textContent = `${labelText} source · line ${range.startLine}`;
          link.setAttribute("aria-label", `Show ${label} source · line ${range.startLine}`);
          return link;
        });
        this.walkthrough(cycle.edges.length + 1, (step) => {
          const edge = cycle.edges[step];
          return edge
            ? edge.mode === "thread-join"
              ? `Thread ${edge.waiterTid} waits to join thread ${edge.ownerTid}.`
              : `Thread ${edge.waiterTid} requests lock ${edge.lockId}; last recorded owner: thread ${edge.ownerTid}.`
            : cycle.edges.length === 1 ? "The request returns to the same thread."
            : "The last owner leads back to the first thread.";
        }, diagram.select, { report, cycle });
        this.evidencePane.append(diagram.figure);
      }
    }
  }

  selectWaitEdge(reportId: string, cycle: NativeWaitCycle, index: number): void {
    this.chooseWaitEdge?.(reportId, cycle, index);
  }

  revealHeading(): void {
    // Reopen the report at its heading without resetting its selected walkthrough step
    this.host.scrollTop = 0;
    this.host.scrollIntoView({ block: "start" });
    this.host.querySelector<HTMLElement>(".finding-scene-heading h2")?.focus({ preventScroll: true });
  }

  private walkthrough(total: number, describe: (step: number) => string,
    highlight: (step: number) => HTMLElement | null, picture: Pick<ReportStep, "report" | "cycle" | "openAccess">): void {
    const panel = element("section");
    panel.className = "finding-walkthrough";
    const status = element("p");
    status.className = "finding-step-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-label", "Finding walkthrough step");
    status.setAttribute("aria-atomic", "true");
    const progress = element("span");
    progress.className = "finding-step-progress";
    const description = element("span");
    status.append(progress, document.createTextNode(" "), description);
    const controls = element("div");
    controls.className = "finding-step-controls";
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", "Finding walkthrough controls");
    const generation = this.generation;
    const stepKey = JSON.stringify([picture.report.id, this.selectedCycle]);
    let step = this.steps.get(stepKey) ?? 0;
    const previous = action("Previous step", () => move(-1));
    const next = action("Next step", () => move(1));
    next.className = "primary";
    const render = (): HTMLElement | null => {
      previous.disabled = step === 0;
      next.disabled = step === total - 1;
      progress.textContent = `Step ${step + 1} of ${total}`;
      description.textContent = describe(step);
      this.present({ ...picture, step });
      return highlight(step);
    };
    this.reactivate = (restart) => {
      if (restart) { step = 0; render(); this.evidencePane.scrollTop = 0; }
      else this.present({ ...picture, step });
    };
    const reveal = (target: HTMLElement | null): void => {
      const pane = this.evidencePane;
      if (!target?.isConnected || !pane.clientHeight) return;
      const view = pane.getBoundingClientRect();
      const item = target.getBoundingClientRect();
      // Bring the active row into the evidence scrollport without moving the controls
      if (item.top < view.top || item.height > pane.clientHeight) pane.scrollTop += item.top - view.top;
      else if (item.bottom > view.bottom) pane.scrollTop += item.bottom - view.bottom;
    };
    const moveTo = (position: number): void => {
      if (this.generation !== generation) return;
      this.prepareNavigation();
      const focused = document.activeElement;
      step = Math.max(0, Math.min(total - 1, position));
      this.steps.set(stepKey, step);
      const target = render();
      // Keep keyboard focus on an enabled control at either boundary
      if (focused === previous && previous.disabled) next.focus({ preventScroll: true });
      if (focused === next && next.disabled) previous.focus({ preventScroll: true });
      reveal(target);
    };
    const move = (offset: number): void => moveTo(step + offset);
    if (picture.cycle) {
      const cycle = picture.cycle;
      this.chooseWaitEdge = (reportId, selectedCycle, index) => {
        if (reportId !== picture.report.id || selectedCycle !== cycle || !Number.isInteger(index) || index < 0 || index > cycle.edges.length) return;
        moveTo(index);
      };
    }
    controls.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      move(event.key === "ArrowLeft" ? -1 : 1);
    });
    controls.append(previous, next);
    panel.append(controls, status, element("p", "Report order is explanatory. Replay stays at the same event."));
    this.evidencePane.replaceChildren();
    this.evidencePane.scrollTop = 0;
    this.host.append(panel, this.evidencePane);
    // Start at the report heading without borrowing scroll from the workspace
    const initial = render();
    if (picture.cycle) {
      const initialStep = step;
      // The diagram is attached after the walkthrough is built
      if (this.rafId) cancelAnimationFrame(this.rafId);
      this.rafId = requestAnimationFrame(() => {
        this.rafId = 0;
        if (this.generation === generation && step === initialStep) reveal(initial);
      });
    }
  }

  dispose(): void {
    this.generation += 1;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.reports = [];
    this.trace = null;
    this.evidence = undefined;
    this.fallback = null;
    this.reactivate = null;
    this.chooseWaitEdge = null;
    this.steps.clear();
    this.evidencePane.replaceChildren();
    this.host.replaceChildren();
    this.host.hidden = true;
  }
}
