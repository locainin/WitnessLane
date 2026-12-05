// Builds validated trace bundles, command audits, failed-check streams, and race-ordering snapshots

import { constants as osConstants } from "node:os";
import type { TraceBundle } from "../../src/core/trace";
import { collectRecords } from "./records";
import type { RunResult } from "./supervisor";
import { CommandAuditSchema, type CommandAudit } from "../../src/core/capture/command-audit";
import { FAILED_CHECK_LINE_BYTES, MAX_FAILED_CHECKS, parseRawCheck } from "../../src/core/evidence/failed-checks";
import { buildRaceOrdering } from "../../src/core/race/recorded/ordering";
import { readRecording, type Recording } from "../../src/core/recording";
import type { NativeRecordingBundle } from "../../src/core/recording/native";
import { MAX_RECORDING_BYTES } from "../../src/core/recording/input";

type SourceTables = Pick<TraceBundle, "sources" | "siteMap" | "callables" | "resources" | "resourceInstances"> & {
  siteById: Parameters<typeof collectRecords>[1];
  siteMapHash: string;
};

export function bundleFromTables(tables: SourceTables, runId: string, toolchain: string,
  result: RunResult, policy?: Parameters<typeof collectRecords>[3]): TraceBundle {
  const collected = collectRecords(runId, tables.siteById, result, policy);
  const outcome = result.execution;
  if (!outcome.pid) throw new Error("Native process ID was not observed");
  const signal = outcome.signal ? (osConstants.signals as Record<string, number>)[outcome.signal] : undefined;
  const recorderStopped = collected.recorderFailure;
  return {
    schemaVersion: 1,
    origin: "native-recording",
    runId,
    process: { id: `process-${outcome.pid}`, nativeId: outcome.pid },
    recorder: { name: "witness-c-abi", version: "1" },
    toolchain,
    instrumentation: { name: "reviewed-native-probes", version: "1", siteMapHash: tables.siteMapHash },
    coverage: { ...collected.coverage, sequenceOrigin: 1 },
    sources: tables.sources,
    siteMap: tables.siteMap,
    callables: tables.callables,
    resources: tables.resources,
    threads: collected.threads,
    resourceInstances: tables.resourceInstances,
    calls: collected.calls,
    events: collected.events,
    relations: collected.relations,
    supervisor: {
      termination: recorderStopped ? "unknown" : outcome.termination,
      code: recorderStopped ? null : outcome.termination === "signaled" ? (signal === undefined ? null : String(signal)) : outcome.code,
      completeness: collected.reason ? "incomplete" : "complete",
      reason: collected.reason,
    },
  };
}

// Only commands actually launched by the supervisor are included
export function commandAudit(runId: string, builds: readonly { command: string[] }[], target: { command: string[] }): CommandAudit {
  return CommandAuditSchema.parse({
    scope: "directly-supervised", runId,
    commands: [...builds.map((build) => ({ phase: "build", argv: build.command })), { phase: "record", argv: target.command }],
  });
}

const prefix = '{"kind":"check",';
const newline = 10;

export class FailedCheckStream {
  private readonly line = Buffer.allocUnsafe(FAILED_CHECK_LINE_BYTES);
  private used = 0;
  private skipped = false;
  private truncated = false;
  private readonly preview: string[] = [];
  private readonly later: string[] = [];
  private bytesRead = 0;

  constructor(private readonly previewLimit = 0) {}

  push(bytes: Buffer): void {
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(newline, start);
      const part = bytes.subarray(start, end < 0 ? bytes.length : end);
      this.bytesRead += part.length + (end < 0 ? 0 : 1);
      if (!this.skipped && (this.used || part[0] === 123)) this.keep(part);
      else if (part.length) this.skipped = true;
      if (end < 0) break;
      if (!this.skipped && this.used >= prefix.length) this.finishLine();
      this.used = 0;
      this.skipped = false;
      start = end + 1;
    }
  }

  salvage(record: Buffer): void {
    // A missing slot cannot join fragments from separate records
    this.used = 0;
    this.skipped = false;
    this.bytesRead = Math.max(this.bytesRead, this.previewLimit + 1);
    this.truncated = true;
    if (record.at(-1) === newline) this.push(record);
    this.used = 0;
    this.skipped = false;
  }

  private keep(part: Buffer): void {
    const count = Math.min(part.length, FAILED_CHECK_LINE_BYTES - this.used);
    part.copy(this.line, this.used, 0, count);
    this.used += count;
    if (this.used >= prefix.length && this.line.toString("ascii", 0, prefix.length) !== prefix) {
      this.skipped = true;
    } else if (this.used >= FAILED_CHECK_LINE_BYTES) {
      this.skipped = true;
      this.truncated = true;
    }
  }

  private finishLine(): void {
    const text = this.line.toString("utf8", 0, this.used);
    const check = parseRawCheck(text);
    if (!this.line.subarray(0, this.used).equals(Buffer.from(text, "utf8")) || !check) {
      this.truncated = true;
      return;
    }
    if (check.value === check.extra) return;
    const records = this.bytesRead <= this.previewLimit ? this.preview : this.later;
    if (records.length === MAX_FAILED_CHECKS) this.truncated = true;
    else records.push(text + "\n");
  }

  snapshot(incomplete: boolean) {
    const start = this.line.toString("ascii", 0, Math.min(this.used, prefix.length));
    const partial = !this.skipped && this.used > 0 && prefix.startsWith(start);
    const previewCount = MAX_FAILED_CHECKS - this.later.length;
    const text = [...this.preview.slice(0, previewCount), ...this.later].join("");
    return { text, truncated: this.truncated || incomplete || partial || this.preview.length > previewCount };
  }
}

export async function prepareCapturedRecording(envelope: NativeRecordingBundle): Promise<{ serialized: string; validated: Recording }> {
  const original = JSON.stringify(envelope);
  const validated = await readRecording(original, "supervised");
  if (!validated.timeline || !validated.native) return { serialized: original, validated };
  // Save the same contained view that import and analysis use
  if (validated.native.envelope.processBoundaryMarker?.observed) {
    return { serialized: JSON.stringify(validated.native.envelope), validated };
  }
  const raceOrdering = buildRaceOrdering(validated.timeline, validated.native.envelope);
  if (!raceOrdering) return { serialized: original, validated };
  const serialized = JSON.stringify({ ...envelope, raceOrdering });
  // Preserve the original recording when the optional picture exceeds the import limit
  if (new TextEncoder().encode(serialized).length > MAX_RECORDING_BYTES) return { serialized: original, validated };
  return { serialized, validated: await readRecording(serialized, "supervised") };
}
