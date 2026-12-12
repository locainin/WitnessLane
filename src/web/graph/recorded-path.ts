// Finds the visible part of a selected recorded call path
// Stops where the replay prefix or graph limit hides a link

import type { ObservedCall } from "../../core/graph";

export function recordedPath(calls: readonly ObservedCall[], selectedCallId: string): ObservedCall[] {
  const byCall = new Map(calls.map((call) => [call.callId, call]));
  const path: ObservedCall[] = [];
  let call = byCall.get(selectedCallId);
  while (call) {
    path.push(call);
    // Each parent link was observed when the child scope entered
    call = byCall.get(call.parentCallId);
  }
  return path;
}
