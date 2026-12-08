// Displays recorded thread join observations
// Links supported join evidence back to source sites
// Keeps incomplete thread relationships visible

import type { ObservedJoin } from "../../../../core/journal/history";
import { element } from "../../../display";

function party(label: string, identity: string): HTMLElement {
  const node = element("div");
  node.className = "join-party";
  node.append(element("span", label), element("strong", identity));
  return node;
}

export function joinEvidenceView(joins: readonly ObservedJoin[], link: (site: string, label: string) => HTMLElement | null): HTMLElement {
  const figure = element("figure");
  figure.className = "join-evidence";
  figure.setAttribute("aria-label", "Observed joins");
  figure.append(element("figcaption", "Join requests"), element("p", "Thread IDs are shown as process:thread. A pending request does not prove a deadlock. Journal observations may be incomplete or forged."));
  const list = element("ol");
  for (const join of joins) {
    const row = element("li");
    row.className = `join-observation join-${join.status}`;
    row.append(element("h3", `Join ${join.status}`));

    // Keep the request direction visible without claiming the target is blocked
    const route = element("div");
    route.className = "join-route";
    const arrow = element("span", "→");
    arrow.className = "join-arrow";
    arrow.setAttribute("aria-hidden", "true");
    route.append(party("Requester", `Thread ${join.threadId}`), arrow,
      party("Target", join.targetThreadId === null ? "Unresolved thread" : `Thread ${join.targetThreadId}`));
    row.append(route);

    // A failed result is distinct from both a completion and an open request
    const status = { pending: "No completion recorded at capture cutoff", completed: "Completion recorded", failed: "Error result recorded" }[join.status];
    const note = element("p", status);
    note.className = "join-status";
    row.append(note);
    const source = link(join.siteId, "Show join source");
    if (source) row.append(source);
    list.append(row);
  }
  figure.append(list);
  return figure;
}
