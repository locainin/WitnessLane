// Compares two observed reads without assigning a writer or diagnosing a race
// Uses original event identities and the shared replay position
// Keeps object identity and missing observations explicit

import { addressRangeForObservation } from "../../core/replay/evidence-query";
import type { ObservedValueChange } from "../../core/replay/value-changes";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import { traceIndex } from "../../core/trace/indexing";
import { atomicRmwLabel, compareExchangeLabel } from "../atomic-display";
import { formatHexAddress, language } from "../display";
import type { Picture } from "../interaction/picture";
import { threadToken } from "../visual-encoding";

export function changeIdentity(change: ObservedValueChange): string {
  if (change.identity === "same-recorded-instance") return "Same recorded object instance";
  if (change.identity === "different-recorded-instances") return "Different recorded object instances at the same range";
  return "Matched byte range · object lifetime unresolved";
}

export function valueChangePicture(trace: ValidatedTrace, change: ObservedValueChange,
  select: (event: TraceEvent) => void): Picture {
  const index = traceIndex(trace);
  const before = index.eventsById.get(change.beforeEventId)!;
  const after = index.eventsById.get(change.afterEventId)!;
  const token = threadToken(trace, change.threadId);
  const operations = [before, after].map((event, i) => {
    const site = index.sitesById.get(event.siteId ?? "");
    const mapped = site && (site.original ?? site);
    const callable = index.callablesById.get(site?.callableId ?? "");
    const operation = event.atomic ? compareExchangeLabel(event) : event.rmw ? atomicRmwLabel(event) : `READ ${event.value}`;
    return { label: `${i === 0 ? "Before" : "After"} · ${operation}`,
      functionName: site ? `${language(site.language)} · ${callable?.name ?? site.label}` : "Source unavailable",
      location: mapped ? `${site?.original ? "Original" : "Recorded"} line ${mapped.range.startLine}` : "Source unavailable",
      current: i === 1, select: () => select(event) };
  });
  const range = addressRangeForObservation(after);
  return { title: "Observed read changed",
    lanes: [{ thread: token.label, color: token.className,
    source: "Successive recorded read observations on this thread", operations, direction: "read", active: true }],
    object: `${change.widthBytes}-byte range`, address: formatHexAddress(change.address),
    value: `${change.beforeValue} → ${change.afterValue}`,
    note: [changeIdentity(change), change.localSequenceGap ? "Thread sequence gap between observations" : "",
      "Changed read observations are an investigation cue; no writer or race is inferred."].filter(Boolean).join(" · "),
    ...(range ? { followRange: range } : {}), replayPosition: { trace, cursor: change.afterCursor } };
}
