// Displays supported native lock and join context
// Summarizes recorded journal observations and limits
// Connects available evidence to source locations

import type { nativeHistory, PendingLockRequest, PotentialOrder } from "../../../../core/journal/history";
import { element } from "../../../display";
import { joinEvidenceView } from "./join";

type SourceLink = (siteId: string, label: string) => HTMLElement | null;

function pendingLockEvidence(requests: readonly PendingLockRequest[], link: SourceLink): HTMLElement {
  const figure = element("figure");
  figure.className = "pending-lock-evidence";
  figure.setAttribute("aria-label", "Pending mutex requests");
  figure.append(element("figcaption", "Mutex requests at capture cutoff"),
    element("p", "Thread and lock IDs are shown as process:ID. A request without a recorded result does not prove a blocked thread or a deadlock. Unobserved operations may change ownership; journal observations may be incomplete or forged."));
  const list = element("ol");
  for (const request of requests) {
    const row = element("li");
    row.className = "pending-lock-observation";
    const route = element("div");
    route.className = "pending-lock-route";
    const party = (label: string, identity: string) => {
      const node = element("div");
      node.className = "pending-lock-party";
      node.append(element("span", label), element("strong", identity));
      return node;
    };
    const arrow = element("span", "→");
    arrow.className = "pending-lock-arrow";
    arrow.setAttribute("aria-hidden", "true");
    route.append(party("Requester", `Thread ${request.threadId}`), arrow, party("Requested mutex", `Lock ${request.lockId}`));
    row.append(route);
    // A last acquisition does not establish a current wait
    const owner = request.owner ? `Last recorded acquisition: thread ${request.owner.threadId}` : "Current owner unresolved";
    row.append(element("p", `${owner} · ${request.mode}`));
    for (const [label, site] of [["request", request.requestSite], ["acquisition", request.owner?.acquisitionSite]] as const) {
      if (!site) continue;
      const source = link(site, `Show ${label} source`);
      if (source) row.append(source);
    }
    list.append(row);
  }
  figure.append(list);
  return figure;
}

function appendLink(section: HTMLElement, link: SourceLink, site: string, label: string): void {
  const button = link(site, label);
  if (button) section.append(button);
}

function orderContext(order: PotentialOrder, link: SourceLink): HTMLElement {
  const section = element("section");
  section.append(element("h3", "Potential lock-order risk"));
  for (const item of [order.forward, order.reverse]) {
    section.append(element("p", `Thread ${item.threadId} acquired lock ${item.inner} while holding ${item.outer}.`));
    appendLink(section, link, item.outerSite, "Show outer acquisition");
    appendLink(section, link, item.innerSite, "Show nested acquisition");
  }
  return section;
}

export function nativeHistoryView(history: NonNullable<ReturnType<typeof nativeHistory>>, link: SourceLink): HTMLDetailsElement | null {
  if (!(history.orders.length || history.joins.length || history.pendingLocks.length)) return null;
  const details = element("details");
  const total = history.orders.length + history.joins.length + history.pendingLocks.length;
  details.append(element("summary", `Synchronization context · ${total} · native journal`));
  details.addEventListener("toggle", () => {
    if (!details.open || details.childElementCount > 1) return;
    details.append(element("p", "Whole-capture observations from the lock journal. Potential order risks describe historical acquisitions. Pending joins describe requests with no recorded completion."));
    for (const order of history.orders) details.append(orderContext(order, link));
    if (history.pendingLocks.length) details.append(pendingLockEvidence(history.pendingLocks, link));
    if (history.joins.length) details.append(joinEvidenceView(history.joins.slice(-32), link));
    if (history.limited || history.joins.length > 32) details.append(element("p", "Additional history falls outside the display limit."));
  });
  return details;
}
