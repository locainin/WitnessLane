// Summarizes the evidence retained in a recording
// Shows access counts and compiler observation coverage
// Separates skipped sites and loss from observed events

import { compilerSiteId, type CompilerInventory } from "../../core/capture/compiler-inventory";
import type { ValidatedTrace } from "../../core/trace";
import type { NativeRecordingBundle } from "../../core/recording/native";
import { boundedText, element, language } from "../display";

import type { RetainedFailedCheck } from "../../core/evidence/failed-checks";
import { unsupportedCheckMessage } from "../../core/evidence/check-sites";
import { assessAnalyses, type AnalysisAssessment, type CheckAssessment } from "../../core/review/coverage";
import { detectorOutcomeLabel } from "./detector-outcome";
import { pthreadCoverage } from "../../core/coverage/pthread";
import { decodeNativeChannel } from "../../core/journal/records";
import { processBoundaryCoverageGap } from "../../core/coverage/process-boundary";

function checksLabel(checks: CheckAssessment): string {
  if (checks.observations || checks.retainedFailures) {
    return `${checks.passed} passed · ${checks.failed + checks.retainedFailures} failed · ${checks.unknown} unknown`;
  }
  if (checks.state === "not-assessed") return "Not assessed · no declared check was recorded";
  if (checks.state === "unsupported") return "Not assessed · declared check sites are unsupported";
  if (checks.state === "not-observed") return "Not observed · emitted check sites have no retained result";
  return "No result retained · incomplete evidence";
}

function analysisSummary(assessment: AnalysisAssessment): HTMLDetailsElement {
  const details = element("details");
  details.className = "analysis-summary";
  details.append(element("summary", "Analysis coverage"));
  const races = assessment.dataRaces;
  const qualification = assessment.processBoundary.status === "incomplete" ? " · process-unproved" : "";
  const raceStatus = races.channel === "disabled" ? "disabled" : races.channel === "unavailable" ? "unavailable"
    : races.reported ? `${races.reported} reported`
    : races.channel === "incomplete" ? "incomplete" : "no report captured";
  const raceQualification = races.channel === "disabled" || races.channel === "unavailable" ? "" : qualification;
  details.append(element("p", `ThreadSanitizer in this execution · ${raceStatus}${raceQualification}${detectorOutcomeLabel(races.detector)}`));
  const checks = assessment.applicationChecks;
  details.append(element("p", `Application checks · ${checksLabel(checks)}${checks.observations || checks.retainedFailures ? qualification : ""}`));
  if (checks.unsupportedSites || checks.unobservedSites || checks.coverage === "incomplete") {
    details.append(element("p", [checks.unsupportedSites ? `${checks.unsupportedSites} unsupported check sites` : "",
      checks.unobservedSites ? `${checks.unobservedSites} emitted check sites without an observation` : "",
      checks.coverage === "incomplete" ? "Check evidence incomplete" : ""].filter(Boolean).join(" · ")));
  }
  const skipped = assessment.observations.skippedRmwCasSites;
  if (skipped) details.append(element("p", `Compiler inventory · ${skipped} atomic RMW/CAS sites skipped; see Coverage details.`));
  return details;
}

function addSkippedSites(details: HTMLElement, sites: CompilerInventory["skipped"]): void {
  if (!sites.length) return;
  const groups = new Map<string, number>();
  for (const site of sites) {
    const label = `${language(site.language)} · ${site.operation} · ${site.reason}`;
    groups.set(label, (groups.get(label) ?? 0) + 1);
  }
  const list = element("ul"); list.className = "compiler-skipped-sites";
  list.setAttribute("aria-label", "Skipped compiler site groups");
  for (const [label, count] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    list.append(element("li", `${label} · ${count} ${count === 1 ? "site" : "sites"}`));
  }
  details.append(element("h3", "Skipped compiler sites"),
    element("p", "Compiler inventory only; counts describe compile-time sites. Runtime events and other recording channels are reported separately."), list);
}

type CheckSourceLink = (id: string, label: string, destination: HTMLElement) => HTMLElement | null;

function pthreadSites(coverage: ReturnType<typeof pthreadCoverage>, authoritative: boolean,
  link?: CheckSourceLink): HTMLElement | null {
  if (!coverage.sites.size && !coverage.skipped.length) return null;
  const details = element("details");
  details.append(element("summary", "Pthread API sites"));
  const list = element("ul");
  const rows = [
    ...[...coverage.sites].map(([id, site]) => ({ id, label: site.operation, skipped: false })),
    ...coverage.skipped.map((site) => ({ id: site.siteId, label: `${site.operation} · ${site.reason}`, skipped: true })),
  ];
  for (const item of rows.slice(0, 32)) {
    const row = element("li");
    const count = coverage.counts.get(item.id);
    const status = item.skipped ? "unsupported · execution unknown" : !authoritative ? "runtime observation withheld"
      : coverage.journal === "invalid" || coverage.journal === "unavailable"
      ? "journal unavailable" : count ? `${count.attempts} ${count.attempts === 1 ? "attempt" : "attempts"} · ${count.results} ${count.results === 1 ? "result" : "results"}`
      : "no retained journal record";
    row.append(element("span", `${item.label} · ${status}`));
    const source = link?.(item.id, "Open pthread call", row);
    if (source) row.append(source);
    list.append(row);
  }
  if (rows.length > 32) list.append(element("li", `${rows.length - 32} additional sites hidden`));
  details.append(list);
  return details;
}

function checkSites(trace: ValidatedTrace, retained: readonly RetainedFailedCheck[],
  checkLoss: boolean, authoritative: boolean, link?: CheckSourceLink): HTMLElement | null {
  const sites = trace.bundle.siteMap.filter((site) => site.checkKind || site.checkUnsupported);
  if (!sites.length) return null;
  const replayed = new Map<string, { total: number; failed: number; passed: number; unknown: number }>();
  for (const event of trace.bundle.events) {
    if (event.kind !== "check" || event.siteId === null) continue;
    const counts = replayed.get(event.siteId) ?? { total: 0, failed: 0, passed: 0, unknown: 0 };
    counts.total++;
    if (event.passed === false) counts.failed++;
    if (event.passed === true) counts.passed++;
    if (event.passed === null) counts.unknown++;
    replayed.set(event.siteId, counts);
  }
  const late = new Map<string, number>();
  for (const check of retained) late.set(check.site, (late.get(check.site) ?? 0) + 1);
  const details = element("details");
  const unsupported = sites.filter((site) => site.checkUnsupported).length;
  details.open = unsupported > 0;
  details.append(element("summary", `Application check sites · ${sites.length - unsupported} emitted · ${unsupported} unsupported`));
  const list = element("ul");
  for (const site of sites) {
    const row = element("li");
    const counts = replayed.get(site.id);
    const extra = late.get(site.id) ?? 0;
    let status = authoritative ? checkLoss ? "Observation unknown · incomplete capture" : "Not observed in this run"
      : "No validated check result · process-unproved";
    if (counts) status = `${counts.total} in replay · ${counts.passed} passed · ${counts.failed} failed${counts.unknown ? ` · ${counts.unknown} unknown` : ""}${checkLoss ? " · capture incomplete" : ""}`;
    if (extra) status = counts ? `${status} · ${extra} failed outside preview`
      : `${extra} failed outside preview${checkLoss ? " · capture incomplete" : ""}`;
    if (!authoritative && (counts || extra)) status += " · process-unproved diagnostic";
    if (site.checkUnsupported) status = unsupportedCheckMessage[site.checkUnsupported];
    row.append(element("span", `${site.label} · line ${(site.original ?? site).range.startLine} · ${status}`));
    const source = link?.(site.id, "Open application check source", row);
    if (source) row.append(source);
    list.append(row);
  }
  details.append(list);
  return details;
}

// Counts summarize retained evidence, independent of cursor and display filters
export function recordingCoverage(validated: ValidatedTrace, evidence?: NativeRecordingBundle,
  retained: readonly RetainedFailedCheck[] = [], link?: CheckSourceLink, separateCompanion = false): HTMLElement {
  const trace = validated.bundle;
  const untrusted = processBoundaryCoverageGap(evidence, validated);
  // Retained channels belong only to the snapshot that validated them
  const attached = evidence && "envelope" in validated && validated.envelope === evidence && trace === evidence.timeline ? evidence : undefined;
  const boundChecks = attached ? retained : [];
  const section = element("section");
  section.className = "recording-coverage";
  section.setAttribute("aria-label", "Recording coverage");
  // Keep retained measurements in the same disclosure as their analysis scope
  const assessment = assessAnalyses(validated, evidence, boundChecks);
  const coverage = analysisSummary(assessment);
  section.append(coverage);
  let reads = 0;
  let writes = 0;
  let atomic = 0;
  let synchronization = 0;
  const inventory = attached?.compilerInventory;
  const unobservedSites = new Set(inventory?.sites.map(compilerSiteId));
  const rawNative = attached?.rawChannels?.native;
  const rawDecoded = rawNative && decodeNativeChannel(rawNative, new Set(trace.siteMap.map(({ id }) => id)));
  const native = untrusted ? undefined : rawNative;
  const decoded = untrusted ? undefined : rawDecoded;
  const pthread = pthreadCoverage(validated, attached, decoded);
  if (!untrusted) {
    for (const event of trace.events) {
      if (event.kind === "valueread") reads++;
      if (event.kind === "valuewrite") writes++;
      if (event.memory?.atomicity === "atomic" || event.kind === "atomiccompareexchange") atomic++;
      if (["barrierinit", "barrierarrive", "barrierleave", "barrierdestroy", "joincomplete"].includes(event.kind)) synchronization++;
      if (event.siteId) unobservedSites.delete(event.siteId);
    }
  }
  for (const id of pthread.observed) unobservedSites.delete(id);
  const memory = trace.coverage.memory;
  const eventLoss = validated.hasRepresentedEvidenceLoss;
  const status = untrusted ? "withheld · raw diagnostics only" : memory?.status === "enabled" && eventLoss ? "incomplete" : memory?.status ??
    (trace.instrumentation.name === "sanitizer-only" ? "disabled" : "unknown");
  const sites = !untrusted && memory ? ` · ${memory.instrumentedSites} instrumented sites` : "";
  const dropped = untrusted || memory?.droppedEvents === undefined ? "" : ` · ${memory.droppedEvents} dropped events`;
  const journal = untrusted ? "withheld · raw diagnostics only" : !decoded ? "unknown" : decoded.status === "invalid" || decoded.status === "incomplete"
    ? `${decoded.status}${decoded.reason ? ` · ${decoded.reason}` : ""}`
    : native?.text ? "retained · coverage unknown" : "no records retained · coverage unknown";
  const preview = attached?.rawChannels?.events.truncated ? "replay preview · truncated" : eventLoss ? "retained replay · incomplete" : "retained replay";
  coverage.append(element("p", untrusted ? "Recorded accesses · withheld · raw diagnostics only"
    : `Recorded accesses · ${reads} reads · ${writes} writes · ${preview}`),
    ...(!untrusted && atomic ? [element("p", `Atomic operations · ${atomic}`)] : []),
    element("p", untrusted ? "Timeline synchronization · withheld · raw diagnostics only"
      : `Timeline synchronization · ${synchronization} · barriers and joins`),
    element("p", untrusted ? attached ? `Detector reports · ${attached.reports.length} · process-unproved diagnostics` : "Detector reports · unavailable"
      : `Detector reports · ${attached ? attached.reports.length : "unknown"} · retained for this execution`),
    element("p", `Memory observation · ${status}${sites}${dropped}`),
    element("p", `Native journal · ${journal}`));
  if (untrusted) {
    const rawChecks = trace.events.filter((event) => event.kind === "check").length;
    const rawReports = (attached?.reports.length ?? 0) + (attached?.untrustedReports?.length ?? 0);
    if (attached?.rawChannels?.events.truncated) coverage.append(element("p", "Raw replay preview · truncated"));
    if (rawChecks) coverage.append(element("p", `Raw check entries · ${rawChecks} in replay · unverified`));
    if (rawReports) coverage.append(element("p", `Retained report entries · ${rawReports} · unverified diagnostic`));
    if (attached?.rawChannels?.failedChecks?.text) coverage.append(element("p", "Raw failed-check channel · retained · unverified diagnostic"));
    if (rawDecoded && rawDecoded.status !== "valid") coverage.append(element("p", `Raw native journal · ${rawDecoded.status}${rawDecoded.reason ? ` · ${rawDecoded.reason}` : ""} · unverified diagnostic`));
  }
  if (!separateCompanion) coverage.append(element("p", "Separate ThreadSanitizer run · status unavailable"));
  if (attached && assessment.dataRaces.channel === "incomplete") {
    coverage.append(element("p", "Detector report coverage · incomplete"));
  }
  if (attached?.rawChannels?.failedChecks?.truncated) {
    coverage.append(element("p", "Failed check coverage · incomplete"));
  }
  const checks = checkSites(validated, boundChecks, validated.hasRepresentedEvidenceLoss ||
    trace.supervisor.completeness !== "complete" || attached?.rawChannels?.failedChecks?.truncated === true,
    !untrusted, link);
  if (checks) coverage.append(checks);
  if (inventory) {
    const observed = inventory.sites.length - unobservedSites.size;
    coverage.append(element("p", untrusted
      ? `Compiler sites · ${inventory.sites.length} emitted · observations withheld · ${inventory.skipped.length} skipped`
      : `Compiler sites · ${inventory.sites.length} emitted · ${observed} observed · ${inventory.skipped.length} skipped`),
      element("p", "Compiler values are unsigned decimal bit patterns; source signedness is not recorded."));
    const excluded = inventory.skipped.filter((site) => site.reason === "not-selected").length;
    if (excluded) coverage.append(element("p", `Focused capture excluded ${excluded} compiler ${excluded === 1 ? "site" : "sites"}`));
    if (pthread.sites.size || pthread.skipped.length) {
      const journalStatus = pthread.journal === "valid" ? "" : ` · ${pthread.journal} journal`;
      coverage.append(element("p", untrusted
        ? `Pthread sites · ${pthread.sites.size} instrumented · observations withheld · ${pthread.skipped.length} unsupported`
        : `Pthread sites · ${pthread.sites.size} instrumented · ${pthread.observed.size} with retained records · ${pthread.skipped.length} unsupported${journalStatus}`));
      const details = pthreadSites(pthread, !untrusted, link);
      if (details) coverage.append(details);
    }
  }
  const details = element("details");
  details.append(element("summary", "Coverage details"),
    element("p", boundedText(trace.coverage.notes, 512)),
    element("p", "Access and synchronization counts cover retained replay events. Compiler-site counts can also include retained journal records. A zero count does not establish that an operation never occurred."));
  if (inventory) addSkippedSites(details, inventory.skipped);
  coverage.append(details);
  return section;
}
