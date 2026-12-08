// Presents engine-owned analysis outcomes separately from navigation counts
// Keeps unavailable rules visible without treating them as passing checks
// Leaves individual scope and evidence qualifications in one compact disclosure

import type { ReviewAnalysis } from "../../core/review/assessments";
import { element } from "../display";

const labels: Readonly<Record<ReviewAnalysis["status"], string>> = {
  findings: "Finding retained", evaluated: "Evaluated", incomplete: "Incomplete",
  "not-assessed": "Not assessed", unavailable: "Unavailable",
};

export function reviewScope(): HTMLDetailsElement {
  const details = element("details");
  details.className = "review-scope";
  details.append(element("summary", "What the checks cover"),
    element("p", "Native checks cover C and Rust source compiled by WitnessLane before the target starts, including qualified calls between the languages. Separately built or runtime-generated application libraries are outside native coverage; supported library calls may still provide observations."),
    element("p", "Results describe the retained evidence from this execution. They do not explore other schedules or establish program correctness. Stack lifetimes, general bounds, starvation, livelock, and unmodeled synchronization are outside these checks."),
    element("p", "Application checks record declared predicates. ABA, lost updates using legal atomics, write skew, quorum violations, stale authorization, and other application protocols are not diagnosed automatically."));
  return details;
}

export function reviewAssessmentView(analyses: readonly ReviewAnalysis[], processUnproved = false): HTMLDetailsElement {
  const details = element("details");
  details.className = "review-assessments";
  details.append(element("summary", "Analyses and evidence scope"));
  for (const engine of ["witnesslane", "external-detector"] as const) {
    const rows = analyses.filter((item) => item.engine === engine);
    if (!rows.length) continue;
    details.append(element("h3", engine === "witnesslane" ? processUnproved ? "Recorded application checks" : "WitnessLane analyses" : "External detector evidence"));
    const list = element("ul");
    for (const item of rows) {
      const row = element("li");
      row.dataset["analysis"] = item.id;
      row.dataset["status"] = item.status;
      const count = processUnproved
        ? `${item.findingCount} process-unproved ${item.findingCount === 1 ? "diagnostic" : "diagnostics"} · ${item.evaluatedOccurrences} recorded ${item.evaluatedOccurrences === 1 ? "occurrence" : "occurrences"}`
        : item.engine === "external-detector"
        ? `${item.findingCount} retained ${item.findingCount === 1 ? "report" : "reports"}`
        : `${item.findingCount} findings · ${item.evaluatedOccurrences} assessed occurrences`;
      row.append(element("strong", `${item.label} · ${item.status === "findings" && processUnproved ? "Diagnostics retained" : item.engine === "external-detector" && item.status === "findings" ? "Report retained" : labels[item.status]}`),
        element("p", count),
        element("p", item.scope));
      if (item.reason) row.append(element("p", item.reason));
      list.append(row);
    }
    details.append(list);
  }
  return details;
}
