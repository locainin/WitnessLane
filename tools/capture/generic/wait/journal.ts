// Maintains a validated append-only journal while a capture is running
// The stopped snapshot is checked separately against a fresh full journal

import { createPthreadMutexCustody, type MutexCustodyEvidence, type MutexCustodyFailure } from "../../../../src/core/mutex/native/custody";
import { createNativeObservations, decodeNativeJournal, NATIVE_JOURNAL_BYTES,
  type NativeObservations } from "../../../../src/core/journal/records";

type WaitJournal = { readonly status: "ready"; readonly observations: NativeObservations;
  readonly failures: ReadonlyMap<string, MutexCustodyFailure> } |
  { readonly status: "invalid" } | { readonly status: "incomplete" } | { readonly status: "no-mutex-records" };

export function createWaitJournal(sites: ReadonlySet<string>, evidence?: MutexCustodyEvidence):
    (raw: string, truncated: boolean) => WaitJournal {
  const observations = createNativeObservations();
  const custody = createPthreadMutexCustody(evidence);
  const encoder = new TextEncoder();
  let previous = "";
  let consumed = 0;
  let bytes = 0;
  let invalid = false;
  let incomplete = false;
  let hasMutex = false;
  return (raw, truncated) => {
    // A changed or shortened prefix cannot be part of the same observed journal
    if (!raw.startsWith(previous)) invalid = true;
    // A lone newline is an empty journal only until another record follows it
    if (consumed === 1 && raw.startsWith("\n") && raw.length > 1) invalid = true;
    if (invalid) return { status: "invalid" };
    bytes += encoder.encode(raw.slice(previous.length)).length;
    previous = raw;
    if (bytes > NATIVE_JOURNAL_BYTES) { invalid = true; return { status: "invalid" }; }
    if (truncated) incomplete = true;
    const lastNewline = raw.lastIndexOf("\n");
    if (lastNewline >= consumed) {
      const text = raw.slice(consumed, lastNewline + 1);
      // A separate newline after a record is an invalid empty row
      if (consumed > 0 && text === "\n") { invalid = true; return { status: "invalid" }; }
      const decoded = decodeNativeJournal(text, sites, false);
      consumed = lastNewline + 1;
      if (decoded.status === "invalid") { invalid = true; return { status: "invalid" }; }
      if (!incomplete) for (const record of decoded.records) {
        if ("lockId" in record) hasMutex = true;
        if (observations.observe(record)) custody.observe(record);
      }
      if (decoded.status === "incomplete") incomplete = true;
    }
    // A trailing partial record cannot establish a live candidate
    if (consumed !== raw.length) return { status: "invalid" };
    if (incomplete) return { status: "incomplete" };
    if (!hasMutex) return { status: "no-mutex-records" };
    const view = observations.view();
    if (!view) return { status: "incomplete" };
    return { status: "ready", observations: view, failures: custody.failures() };
  };
}
