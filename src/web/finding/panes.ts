// Presents journal and snapshot evidence beside the replay workspace
// Keeps source actions tied to retained evidence rather than event positions

import type { NativeWaitCycle } from "../../core/wait/native/analysis";
import type { NativeFinding } from "../../core/review/check-registry";
import type { ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import { boundedText, element } from "../display";
import { action } from "../event-display";
import { siteExcerpt } from "../source/excerpt";

function snapshotMatrix(cycle: NativeWaitCycle, select: (index: number) => void): HTMLElement {
  const matrix = element("div");
  matrix.className = "snapshot-matrix";
  matrix.style.setProperty("--lock-count", String(cycle.edges.length));
  const heading = element("div");
  heading.className = "snapshot-axis";
  heading.append(element("strong", "Blocked thread"));
  matrix.append(heading);

  // Each wait resource in a closed cycle has one observed owner or joined thread
  const resourceKey = (edge: NativeWaitCycle["edges"][number]): string =>
    edge.mode === "thread-join" ? `join:${edge.waiterTid}:${edge.ownerTid}` : `lock:${edge.lockId}`;
  const resourceLabel = (edge: NativeWaitCycle["edges"][number]): string =>
    edge.mode === "thread-join" ? `Join T${edge.ownerTid}` : `Lock ${edge.lockId}`;
  const held = new Map(cycle.edges.map((edge) => [edge.ownerTid, edge]));
  const columns = new Map<string, number>();
  for (const edge of cycle.edges) {
    const owned = held.get(edge.waiterTid)!;
    const key = resourceKey(owned);
    columns.set(key, columns.size + 2);
    heading.append(element("span", resourceLabel(owned)));
  }

  for (const [index, edge] of cycle.edges.entries()) {
    const owned = held.get(edge.waiterTid)!;
    const ownedKey = resourceKey(owned);
    const waitedKey = resourceKey(edge);
    const selfWait = ownedKey === waitedKey;
    const ownedJoin = owned.mode === "thread-join";
    const waitedJoin = edge.mode === "thread-join";
    const lane = action("", () => select(index));
    lane.className = "snapshot-lane";
    lane.dataset["waitIndex"] = String(index);
    const holdPhrase = ownedJoin ? `is joined by thread ${owned.waiterTid}` : `holds lock ${owned.lockId}`;
    const waitPhrase = waitedJoin
      ? `waits to join thread ${edge.ownerTid}`
      : `waits for lock ${edge.lockId} owned by thread ${edge.ownerTid}`;
    lane.setAttribute("aria-label", `Thread ${edge.waiterTid} ${holdPhrase}; ${waitPhrase}`);
    lane.append(element("strong", `Thread ${edge.waiterTid}`));

    // Only occupied cells need nodes, even in a large cycle
    const owner = element("span", selfWait ? "Held + waiting" : ownedJoin ? "Joined" : "Held");
    owner.className = selfWait ? "mutex-cell mutex-self" : "mutex-cell mutex-held";
    owner.style.gridColumn = String(columns.get(ownedKey));
    lane.append(owner);
    if (!selfWait) {
      const waiting = element("span", waitedJoin ? "Joining" : "Waiting");
      waiting.className = "mutex-cell mutex-waiting";
      waiting.style.gridColumn = String(columns.get(waitedKey));
      lane.append(waiting);
    }
    matrix.append(lane);
  }
  return matrix;
}

export interface FindingPanes { lanes: HTMLElement; events: HTMLElement }

function panel(label: string, heading: string): HTMLElement {
  const section = element("section");
  section.className = "finding-evidence";
  section.setAttribute("aria-label", label);
  section.append(element("h2", heading));
  return section;
}

function sourceLabel(trace: ValidatedTrace, id: string): string {
  const index = traceIndex(trace);
  const site = index.sitesById.get(id);
  if (!site) return "Source unavailable";
  const range = site.original ?? site;
  const callable = site.callableId ? index.callablesById.get(site.callableId)?.name : undefined;
  const location = `${site.original ? "Original" : "Recorded"} line ${range.range.startLine}`;
  return callable ? `${boundedText(callable, 80)} · ${location}` : location;
}

type JournalEntry = { label: string; thread: string; site: string; sequence?: string; current?: boolean };

export function mutexFindingPanes(trace: ValidatedTrace, finding: NativeFinding,
  selectSite: (site: string) => void, exit: () => void): FindingPanes | null {
  const detail = finding.detail;
  if (detail?.kind !== "mutex") return null;
  const entries: JournalEntry[] = [{ label: "Mutex created", thread: "Mutex lifetime", site: detail.creationSite }];
  if (detail.owner) entries.push({ label: "Mutex acquired", thread: `Thread ${detail.owner.tid}`,
    site: detail.owner.site, sequence: detail.owner.sequence });
  entries.push({ label: detail.subtype === "rejected-unlock" ? "Unlock attempt · rejected (EPERM)" : finding.title,
    thread: `Thread ${detail.tid}`, site: detail.operationSite,
    ...(detail.sequence === undefined ? {} : { sequence: detail.sequence }), current: true });
  if (detail.ownerRelease) entries.push({ label: "Owner release completed", thread: `Thread ${detail.ownerRelease.tid}`,
    site: detail.ownerRelease.site, sequence: detail.ownerRelease.sequence });
  const sites = traceIndex(trace).sitesById;
  const lanes = panel("Native mutex journal lanes", "Native mutex journal");
  lanes.append(element("p", `Mutex ${detail.instance} · ${detail.mode} · journal evidence`),
    element("p", "Separate lanes do not establish order between threads."));
  if (detail.subtype === "rejected-unlock" && !detail.owner) lanes.append(element("p", "Owner unresolved in the retained evidence."));
  const groups = new Map<string, JournalEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.thread) ?? [];
    group.push(entry);
    groups.set(entry.thread, group);
  }
  const board = element("div");
  board.className = "journal-lanes";
  for (const [thread, group] of groups) {
    const lane = element("div");
    lane.className = "journal-lane";
    lane.setAttribute("role", "group");
    lane.setAttribute("aria-label", thread);
    const identity = element("div");
    identity.className = "journal-identity";
    identity.append(element("strong", thread));
    if (detail.owner && thread === `Thread ${detail.owner.tid}`) identity.append(element("small", "Owner at rejection"));
    const operations = element("div");
    operations.className = "journal-operations";
    for (const entry of group) {
      const chip = action("", () => selectSite(entry.site));
      chip.className = "journal-chip";
      if (entry.current) chip.setAttribute("aria-current", "true");
      chip.disabled = !sites.has(entry.site);
      chip.append(element("strong", entry.label), element("small", `${sourceLabel(trace, entry.site)}${entry.sequence ? ` · seq ${entry.sequence}` : ""}`));
      operations.append(chip);
    }
    lane.append(identity, operations);
    board.append(lane);
  }
  lanes.append(board);
  const events = panel("Native mutex journal events", "Events · Native mutex journal");
  events.append(action("Return to replay", exit), element("p", "Journal sequence numbers are per thread; these records are not replay events."));
  for (const entry of entries) {
    const row = action("", () => selectSite(entry.site));
    row.className = "finding-evidence-row";
    if (entry.current) row.setAttribute("aria-current", "true");
    row.disabled = !sites.has(entry.site);
    row.append(element("strong", entry.label), element("span", `${entry.thread}${entry.sequence ? ` · journal sequence ${entry.sequence}` : ""}`),
      element("span", sourceLabel(trace, entry.site)));
    events.append(row);
  }
  return { lanes, events };
}

export function snapshotFindingPanes(trace: ValidatedTrace, cycle: NativeWaitCycle,
  selectSite: (site: string) => void, exit: () => void, selectEdge: (index: number) => void): FindingPanes {
  const lanes = panel("Supervisor snapshot lanes", "Supervisor snapshot");
  lanes.classList.add("snapshot-overview");
  const count = cycle.edges.length;
  const timeline = action("Show replay timeline", exit);
  timeline.className = "snapshot-replay";
  const slider = element("input");
  slider.type = "range";
  slider.min = "1";
  slider.max = String(count + 1);
  slider.value = "1";
  slider.setAttribute("aria-label", "Snapshot evidence step");
  slider.addEventListener("input", () => selectEdge(Number(slider.value) - 1));
  const steps = element("label");
  steps.append(document.createTextNode("Snapshot evidence step "), slider);
  lanes.append(element("small", count === 1 ? "1 blocked thread" : `${count} blocked threads`), timeline, steps,
    snapshotMatrix(cycle, selectEdge));

  const events = panel("Supervisor snapshot events", "Wait evidence");
  events.classList.add("snapshot-evidence");
  const toolbar = element("div");
  toolbar.className = "snapshot-tools";
  const tabs = element("div");
  tabs.className = "snapshot-edge-tabs";
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "Choose a wait by mutex");
  toolbar.append(events.firstElementChild!, tabs, action("Return to replay", exit));
  events.append(toolbar);

  const sites = traceIndex(trace).sitesById;
  for (const [index, edge] of cycle.edges.entries()) {
    const isJoin = edge.mode === "thread-join";
    const tab = action(isJoin ? `Join T${edge.ownerTid}` : `Lock ${edge.lockId}`, () => selectEdge(index));
    tab.className = "snapshot-edge-tab";
    tab.dataset["waitIndex"] = String(index);
    tab.setAttribute("aria-label", isJoin
      ? `Thread join on Thread ${edge.ownerTid}, waited by Thread ${edge.waiterTid}`
      : `Lock ${edge.lockId}, requested by Thread ${edge.waiterTid}`);
    tabs.append(tab);
    const detail = element("div");
    detail.className = "snapshot-edge-detail";
    detail.dataset["edgeDetail"] = String(index);
    detail.hidden = true;
    const pairs = isJoin
      ? ([["Join", edge.waiterTid, edge.requestSite, "Joining"], ["Target", edge.ownerTid, edge.acquisitionSite, "Joined thread"]] as const)
      : ([["Request", edge.waiterTid, edge.requestSite, "Waiting"], ["Acquisition", edge.ownerTid, edge.acquisitionSite, "Owner"]] as const);
    for (const [role, tid, id, actorLabel] of pairs) {
      const site = sites.get(id);
      const link = action("", () => selectSite(id));
      link.className = "snapshot-source";
      link.disabled = !site;
      const location = sourceLabel(trace, id);
      link.setAttribute("aria-label", `${role} source · ${location} · Thread ${tid}`);
      const actor = element("span", `${actorLabel} · Thread ${tid}`);
      const expression = site ? siteExcerpt(trace.bundle, site) : "";
      link.append(actor, element("code", expression || role), element("small", location));
      detail.append(link);
    }
    events.append(detail);
  }
  const closure = element("p", count === 1 ? "The thread is waiting for the mutex it holds."
    : `The last request returns to thread ${cycle.edges[0]!.waiterTid}. All ${count} threads are waiting on another owner in this cycle.`);
  closure.className = "snapshot-edge-detail";
  closure.dataset["edgeDetail"] = String(count);
  closure.hidden = true;
  events.append(closure);
  return { lanes, events };
}
