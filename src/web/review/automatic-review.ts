// Presents the six built-in checks for the selected recording
// Keeps analysis outcomes independent of replay position
// Retires stale requests and finding controls when recordings change

import type { CompanionRecording } from "../../core/recording/companion";
import { companionView } from "./companion";
import { findingCounts, type TimelineReview } from "../../core/review/findings";
import { evidenceAuthority } from "../../core/authority";
import { systemChecks } from "../../core/review/check-registry";
import { traceIndex } from "../../core/trace/indexing";
import { action } from "../event-display";
import { element } from "../display";
import type { ReviewWork } from "./protocol";
import { startReview } from "./worker";
import { reviewAssessmentView, reviewScope } from "./assessment-view";
import { renderCheckRows } from "./check-overview";
import { detectorOutcomeLabel } from "./detector-outcome";

interface FindingLink { readonly key: string; readonly title: () => string; readonly companion: boolean; readonly open: () => void }

export class AutomaticReview {
  readonly host = element("section");
  private readonly status = element("div");
  private readonly captureScope = element("p");
  private readonly provenance = element("p");
  private readonly confirmed = element("div");
  private readonly checks = element("div");
  private readonly companion = element("div");
  private readonly reports = element("div");
  private readonly scope = element("div");
  private readonly scopeInfo = reviewScope();
  private work: ReviewWork | null = null;
  private generation = 0;
  private cancel: (() => void) | null = null;

  constructor(private readonly selectSite?: (id: string) => void) {
    this.host.className = "automatic-review";
    this.host.setAttribute("aria-label", "Automatic review");
    this.host.tabIndex = -1;
    this.status.setAttribute("aria-live", "polite");
    this.status.className = "automatic-review-status";
    this.captureScope.className = "review-capture-scope";
    this.provenance.className = "review-provenance";
    this.confirmed.className = this.reports.className = "review-finding-actions";
    this.companion.className = "review-companion";
    this.host.append(element("h2", "Automatic review"), this.captureScope, this.status, this.provenance, this.confirmed, this.checks, this.companion, this.reports, this.scope);
    this.host.hidden = true;
  }

  open(work: ReviewWork, onResult: (result: TimelineReview | null) => void, companion?: CompanionRecording,
    provenance: "imported" | "captured" = "imported"): void {
    this.dispose();
    this.work = work;
    this.host.hidden = false;
    this.status.textContent = "Reviewing recorded evidence…";
    const focus = work.evidence?.captureOptions?.focus;
    this.captureScope.hidden = !focus;
    this.captureScope.textContent = focus ? `Capture focus · ${focus.kind === "atomic" ? "compiler-observed atomic operations" : `compiler sites on source lines ${focus.lines.join(", ")}`} · other compiler sites were not selected` : "";
    this.provenance.hidden = provenance !== "imported";
    this.provenance.textContent = provenance === "imported" ? "Imported recording · producer not authenticated; validation checks consistency." : "";
    this.confirmed.replaceChildren();
    this.checks.replaceChildren();
    this.companion.replaceChildren(...(companion ? [companionView(companion)] : []));
    this.reports.replaceChildren();
    this.scope.replaceChildren(this.scopeInfo);
    const generation = this.generation;
    this.cancel = startReview(work, (reply) => {
      if (this.work !== work || this.generation !== generation) return;
      if (reply.kind === "error") { this.fail(reply.message); onResult(null); return; }
      if (reply.result.runId !== work.trace.bundle.runId ||
          reply.result.timelineId !== work.trace.bundle.instrumentation.siteMapHash) {
        this.fail("Analysis could not be linked to this recording.");
        onResult(null);
        return;
      }
      const { checkFailures } = findingCounts(reply.result);
      const independent = reply.result.findings.filter((finding) => finding.origin !== "recorded-check" && finding.engine === "witnesslane");
      const independentFindings = independent.filter((finding) => !("qualification" in finding) || !finding.qualification).length;
      const nativeDiagnostics = independent.length - independentFindings;
      const diagnosticChecks = reply.result.findings.filter((finding) => finding.origin === "recorded-check" &&
        finding.qualification === "process-unproved").length;
      const limited = reply.result.checks.filter((check) => check.status === "finding" ? check.reason !== null
        : check.status !== "no-counterexample").length;
      const races = reply.result.coverage.dataRaces;
      const { channel } = races;
      const application = reply.result.coverage.applicationChecks;
      const applicationResults = application.observations || application.retainedFailures
        ? diagnosticChecks ? `${diagnosticChecks} recorded failed ${diagnosticChecks === 1 ? "check" : "checks"} · process-unproved`
          : `${checkFailures} failed application ${checkFailures === 1 ? "check" : "checks"}${application.unknown ? ` · ${application.unknown} unknown` : ""}`
        : "Application checks · no recorded result";
      const separateUntrusted = !!companion && "trace" in companion && !evidenceAuthority(companion.trace, companion.trace.envelope).processComplete;
      const separateCount = companion && "trace" in companion
        ? companion.trace.reports.filter(({ kind }) => kind === "data-race").length : 0;
      const primary = channel === "disabled" ? "TSan disabled in this execution"
        : channel === "unavailable" ? "TSan evidence unavailable for this execution"
        : `${races.reported} ${reply.result.coverage.processBoundary.status === "incomplete" ? `process-unproved ${races.reported === 1 ? "diagnostic" : "diagnostics"}` : "retained"} in this execution${channel === "incomplete" ? " (incomplete evidence)" : ""}${detectorOutcomeLabel(races.detector)}`;
      const separate = !companion ? "separate run status unavailable" : separateUntrusted && "trace" in companion ? `${separateCount} process-unproved ${separateCount === 1 ? "diagnostic" : "diagnostics"} in separate run${detectorOutcomeLabel(companion.detector)}` : "trace" in companion
        ? `${separateCount} retained in separate run${detectorOutcomeLabel(companion.detector)}`
        : `separate run ${companion.status}`;
      const rows = [
        { count: independentFindings, text: `${independentFindings} WitnessLane ${independentFindings === 1 ? "finding" : "findings"}${nativeDiagnostics ? ` · ${nativeDiagnostics} process-unproved ${nativeDiagnostics === 1 ? "diagnostic" : "diagnostics"}` : ""}` },
        { count: checkFailures + application.unknown, text: `${applicationResults}${application.coverage === "incomplete" ? " · incomplete evidence" : ""}` },
        { count: races.reported + separateCount, text: `External reports · ${primary} · ${separate}` },
      ].sort((first, second) => Number(second.count > 0) - Number(first.count > 0));
      const summary = element("div");
      summary.className = "review-result-lines";
      for (const row of rows) summary.append(element("p", row.text));
      const coverage = element("p", limited ? `${limited} ${limited === 1 ? "check has" : "checks have"} limited coverage` : "All check outcomes are available");
      this.status.replaceChildren(...(rows.some(({ count }) => count > 0) ? [summary, coverage] : [coverage, summary]));
      renderCheckRows(this.checks, reply.result.checks, (id) => {
        if (this.work === work && this.generation === generation && work.trace.bundle.siteMap.some((site) => site.id === id)) {
          this.selectSite?.(id);
        }
      }, traceIndex(work.trace));
      this.scope.replaceChildren(this.scopeInfo, reviewAssessmentView(companion ? reply.result.analyses.filter(({ engine }) => engine !== "external-detector") : reply.result.analyses,
        reply.result.coverage.processBoundary.status === "incomplete"));
      onResult(reply.result);
    });
  }

  setFindings(links: readonly FindingLink[]): void {
    const generation = this.generation;
    const active = document.activeElement;
    const focusedKey = active instanceof HTMLButtonElement && this.host.contains(active) ? active.dataset["findingKey"] : undefined;
    let confirmedCount = 0, reportCount = 0;
    const shown = links.filter((link) => link.companion ? ++reportCount <= 8 : ++confirmedCount <= 8);
    // Building detailed titles can be costly, so leave hidden findings untouched
    const entries = shown.map((link) => ({ link, title: link.title() }));
    const hasHidden = shown.length < links.length;
    const totals = new Map<string, number>();
    for (const { title } of entries) totals.set(title, (totals.get(title) ?? 0) + 1);
    const occurrences = new Map<string, number>();
    const used = new Set<string>();
    const named = entries.map(({ link, title }, index) => {
      const occurrence = (occurrences.get(title) ?? 0) + 1;
      occurrences.set(title, occurrence);
      const total = totals.get(title)!;
      let label = total > 1 ? `${title} · ${occurrence} of ${total}${hasHidden ? " shown" : ""}` : title;
      // A title may itself resemble an occurrence label
      while (used.has(label)) label = `Finding ${index + 1} · ${label}`;
      used.add(label);
      return { link, label };
    });
    for (const [companion, host, count] of [[false, this.confirmed, confirmedCount], [true, this.reports, reportCount]] as const) {
      const group = named.filter(({ link }) => link.companion === companion);
      const buttons = group.map(({ link, label }) => {
        const button = action(label, () => { if (this.generation === generation) link.open(); });
        button.dataset["findingKey"] = link.key;
        return button;
      });
      host.replaceChildren(...buttons);
      if (count > buttons.length) host.append(element("p", `${count - buttons.length} more via Next finding.`));
    }
    // Analysis can add or reorder findings after the first list appears
    if (focusedKey !== undefined) {
      const target = [...this.host.querySelectorAll<HTMLButtonElement>("button[data-finding-key]")]
        .find((button) => button.dataset["findingKey"] === focusedKey);
      (target ?? this.host).focus({ preventScroll: true });
    }
  }

  private fail(message: string): void {
    this.status.textContent = message;
    // A failed review provides no result for any of the six checks
    renderCheckRows(this.checks, systemChecks({}).map((check) => ({ ...check, status: "not-run" as const,
      findings: [] as const, evaluatedOccurrences: 0, reason: message })));
  }

  revealCompanionReport(reportIndex = 0): boolean {
    const outer = this.companion.querySelector<HTMLDetailsElement>("details");
    if (!outer) return false;
    outer.open = true;
    const reports = outer.querySelectorAll<HTMLDetailsElement>(":scope > details");
    const report = reports[reportIndex] ?? reports[0];
    if (report) report.open = true;
    const target = (report ?? outer).querySelector<HTMLElement>("summary") ?? outer;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
    return true;
  }

  dispose(): void {
    this.cancel?.();
    this.cancel = null;
    this.generation++;
    this.work = null;
  }
}
