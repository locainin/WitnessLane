// Renders the fixed check roster with its actual analysis status
// Shows incomplete coverage alongside any retained finding
// Reuses the same presentation for timeline and lock recordings

import type { BuiltinCheckResult } from "../../core/review/check-registry";
import type { TraceIndex } from "../../core/trace/indexing";
import { boundedText, element, language } from "../display";
import { action } from "../event-display";

const labels: Readonly<Record<BuiltinCheckResult["status"], string>> = {
  finding: "Finding", "no-counterexample": "No observed counterexample",
  incomplete: "Incomplete", unsupported: "Unsupported", "not-run": "Not run",
};

const rules: Readonly<Record<BuiltinCheckResult["id"], string>> = {
  "heap-use-after-free": "An access attempt uses the same allocation generation after its release completed.",
  "double-free": "A second release attempt refers to the same allocation generation after its first release completed.",
  "invalid-free": "A release attempt violates the supported allocator contract, such as an interior pointer or an incompatible allocator or layout.",
  "data-race": "Two threads access overlapping bytes in the same lifetime; at least one writes, at least one is non-atomic, and qualified evidence shows neither access is ordered before the other.",
  "invalid-mutex-operation": "An operation violates a supported mutex's ownership or lifecycle rules, such as a qualified non-owner unlock or use after destruction.",
  "mutex-deadlock": "Current blocked mutex or thread-join waits and qualified ownership form a closed wait cycle.",
};

function raceSummary(check: BuiltinCheckResult): string | null {
  if (check.id !== "data-race" || check.evaluatedOccurrences === 0) return null;
  const evaluated = check.evaluatedOccurrences;
  const unit = evaluated === 1 ? "pair" : "pairs";
  if (check.status === "no-counterexample") return `No race found in ${evaluated} evaluated ${unit}`;
  if (check.status !== "finding") return null;
  const count = check.findings.length;
  return `${count} WitnessLane ${count === 1 ? "race" : "races"} · ${evaluated} ${unit} evaluated`;
}

function countSummary(check: BuiltinCheckResult): { text: string; explanation: string } {
  const count = check.evaluatedOccurrences;
  const unit = check.id === "data-race" ? "access pair" : "occurrence";
  const assessed = check.occurrenceKind === "sampled-mutex-wait-edges"
    ? `${count} sampled mutex wait ${count === 1 ? "relationship" : "relationships"} assessed`
    : check.occurrenceKind === "ordered-address-pairs"
    ? `${count} ordered overlapping address ${count === 1 ? "pair" : "pairs"}`
    : `${count} ${unit}${count === 1 ? "" : "s"} assessed`;
  const retained = check.findings.length;
  const prefix = retained ? `${retained} ${retained === 1 ? "finding" : "findings"} · ` : "";
  const compact = check.occurrenceKind === "sampled-mutex-wait-edges" ? `${count} ${count === 1 ? "wait" : "waits"}`
    : check.occurrenceKind === "ordered-address-pairs" ? `${count} ordered` : String(count);
  return { text: prefix + compact, explanation: `${retained ? `${retained} retained ${retained === 1 ? "finding" : "findings"} · ` : ""}${assessed}` };
}

function excludedAccesses(sites: NonNullable<BuiltinCheckResult["excludedAccessSites"]>, index: TraceIndex,
  selectSite: (id: string) => void): HTMLElement {
  const details = element("details");
  const total = sites.reduce((sum, item) => sum + item.count, 0);
  details.append(element("summary", `Excluded accesses · ${total}`));
  // Build the source list only when the disclosure is first opened
  details.addEventListener("toggle", () => {
    if (!details.open || details.childElementCount > 1) return;
    const list = element("ul");
    for (const { siteId, count } of sites) {
      const site = siteId ? index.sitesById.get(siteId) : undefined;
      const owner = site?.callableId ? index.callablesById.get(site.callableId)?.name : undefined;
      const line = site?.original?.range.startLine;
      const label = `${owner ?? site?.label ?? "Unmapped access"}${line ? `:${line}` : ""} · ${count}`;
      const item = element("li");
      item.append(site ? action(label, () => selectSite(site.id)) : element("span", label));
      list.append(item);
    }
    details.append(element("p", "These accesses were outside the qualified static-storage set."), list);
  });
  return details;
}

export function renderCheckRows(host: HTMLElement, checks: readonly BuiltinCheckResult[], selectSite?: (id: string) => void, index?: TraceIndex): void {
  const grid = element("div");
  grid.className = "review-checks";
  grid.setAttribute("role", "group");
  grid.setAttribute("aria-label", "Check results");
  const key = element("p", "Assessed counts (race: pairs)");
  key.className = "review-count-key";
  grid.append(key);
  for (const check of checks) {
    const body = element("div"); body.className = "check-evidence";
    body.append(element("p", rules[check.id]));
    if (check.reason) {
      const reason = element("p", check.reason);
      reason.className = "check-reason";
      body.append(reason);
      const sourceIds = check.sourceSiteIds ?? [];
      if (selectSite && sourceIds.length) {
        const sources = element("div");
        sources.className = "check-source-actions";
        sources.append(element("p", "Coverage evidence sources"));
        for (const [i, id] of sourceIds.entries()) {
          const site = index?.sitesById.get(id);
          const row = element("div");
          if (site) row.append(element("span", `${language(site.language)} · ${boundedText(site.label, 120)} · ${(site.original ?? site).range.startLine}`));
          if (sourceIds.length === 1) {
            row.append(action("Open source", () => selectSite(id)));
            sources.append(row);
            continue;
          }
          // Number the destinations even if multiple sites map to the same line
          const line = (site?.original ?? site)?.range.startLine;
          const link = action(`Source ${i + 1}${line ? ` · L${line}` : ""}`, () => selectSite(id));
          link.setAttribute("aria-label", `Open source ${i + 1}${line ? ` · line ${line}` : ""}`);
          row.append(link);
          sources.append(row);
        }
        body.append(sources);
      }
    }
    if (check.excludedAccessSites?.length && index && selectSite) body.append(excludedAccesses(check.excludedAccessSites, index, selectSite));
    const row = element("details");
    row.className = "automatic-review-check";
    row.dataset["checkId"] = check.id;
    row.dataset["status"] = check.status;
    const summary = element("summary"); summary.className = "check-heading";
    const label = element("span"); label.className = "check-summary-line";
    const status = element("span", labels[check.status]); status.className = "check-status";
    label.append(element("strong", check.label));
    const race = raceSummary(check);
    if (!race) {
      const { text, explanation } = countSummary(check);
      const count = element("small", text);
      count.title = explanation;
      count.setAttribute("aria-label", explanation);
      label.append(count);
    }
    label.append(status);
    if (check.status === "finding" && check.reason) {
      const warning = element("span", " · Partial coverage");
      warning.className = "check-coverage-warning";
      label.append(warning);
    }
    summary.append(label);
    // The race verdict includes the count in its existing summary
    if (race) summary.append(element("small", race));
    row.append(summary, body);
    grid.append(row);
  }
  host.replaceChildren(grid);
}
