// Validates frames received from the isolated capture guest
// Checks run identity, phase order and raw archive offsets
// Bounds decoded chunks before passing evidence to storage

import { z } from "zod";
import { CaptureWorkerResultSchema, type CapturePhase, type CaptureWorkerResult } from "../../../core/capture";
import { rawChunkBytes } from "../../../core/recording/raw-stream";
import { parseUnambiguousJson } from "../../../core/recording/input";
import { isNativeRecordingVersion } from "../../../core/recording/version";
import { buildEvidenceChunkBytes, maxBuildEvidenceBytes, maxBuildEvidenceEntries, maxBuildEvidenceEntryBytes } from "../../../core/capture/build-evidence";
import { gunzipSync } from "node:zlib";

// JSON escaping can make the serialized recording larger than its 8 MiB limit
export const maxGuestOutputBytes = 16 * 1024 * 1024 + 64 * 1024;
const prefix = "WITNESS/1 ";
const guestPhases = ["compiling", "recording", "validating"] as const;

export class GuestReplyError extends Error {
  constructor(readonly reason: "missing-result" | "invalid-final-frame") {
    super(reason === "missing-result" ? "Guest did not return a result" : "Guest final frame was invalid");
  }
}
const frameSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("phase"), runId: z.string().uuid(), phase: z.enum(guestPhases) }),
  z.strictObject({ type: z.literal("result"), runId: z.string().uuid(),
    recordingEncoding: z.literal("gzip").optional(), result: CaptureWorkerResultSchema }),
  z.strictObject({ type: z.literal("raw"), runId: z.string().uuid(), offset: z.number().int().nonnegative(),
    encoding: z.literal("gzip").optional(), data: z.string().min(4).max(4 * Math.ceil(rawChunkBytes / 3)) }),
  z.strictObject({ type: z.literal("raw-end"), runId: z.string().uuid(), bytes: z.number().int().nonnegative(), truncated: z.boolean() }),
  z.strictObject({ type: z.literal("build-input"), runId: z.string().uuid(), name: z.string().regex(/^blobs\/[a-f0-9]{64}$/),
    size: z.number().int().min(0).max(maxBuildEvidenceEntryBytes), offset: z.number().int().nonnegative(),
    data: z.string().max(4 * Math.ceil(buildEvidenceChunkBytes / 3)) }),
  z.strictObject({ type: z.literal("build-end"), runId: z.string().uuid(), entries: z.number().int().min(0).max(maxBuildEvidenceEntries),
    bytes: z.number().int().min(0).max(maxBuildEvidenceBytes), truncated: z.boolean(),
    manifest: z.string().regex(/^[a-f0-9]{64}$/).nullable() }),
]);

interface ArchiveReceiver {
  limit: number;
  append(bytes: Uint8Array): void;
  finish(truncated: boolean): void;
}
interface BuildReceiver {
  limit: number;
  append(name: string, size: number, offset: number, bytes: Uint8Array): void;
  finish(entries: number, bytes: number, truncated: boolean, manifest: string | null): void;
  invalidate(): void;
}

function identityContainer(recording: unknown): unknown {
  if (typeof recording !== "object" || recording === null || !("schemaVersion" in recording) ||
      !isNativeRecordingVersion(recording.schemaVersion)) return null;
  return "timeline" in recording ? recording.timeline : null;
}

function hasRunId(value: unknown, runId: string): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "runId" in value && value.runId === runId;
}

function validateRecordingIdentity(result: CaptureWorkerResult, runId: string): void {
  if (result.recording === null) return;
  if (Buffer.byteLength(result.recording) > 8 * 1024 * 1024) throw new Error("Recording exceeded its byte limit");
  if (!hasRunId(identityContainer(parseUnambiguousJson(result.recording)), runId)) throw new Error("Recording run identity did not match");
}

type FrameState =
  | { kind: "open"; phaseIndex: -1 | 0 | 1 | 2; buildEnded: boolean; rawEnded: boolean }
  | { kind: "complete"; result: CaptureWorkerResult }
  | { kind: "failed" };

export class GuestFrames {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private pending = "";
  private receivedBytes = 0;
  private rawBytes = 0;
  private rawChunks = 0;
  private state: FrameState = { kind: "open", phaseIndex: -1, buildEnded: false, rawEnded: false };

  constructor(private readonly runId: string, private readonly onPhase: (phase: CapturePhase) => void,
    private readonly archive?: ArchiveReceiver, private readonly build?: BuildReceiver) {}

  push(bytes: Uint8Array): void {
    if (this.state.kind === "failed") throw new Error("Guest stream is invalid");
    try { this.acceptBytes(bytes); }
    catch (error) { this.invalidate(); throw error; }
  }

  private acceptBytes(bytes: Uint8Array): void {
    this.receivedBytes += bytes.byteLength;
    const quota = this.archive?.limit ?? 0;
    const buildQuota = this.build?.limit ?? 0;
    const allowance = 4 * Math.ceil(quota / 3) + 512 * (Math.ceil(quota / rawChunkBytes) + 8) +
      (this.build ? 4 * Math.ceil(buildQuota / 3) + 512 * (Math.ceil(buildQuota / buildEvidenceChunkBytes) + maxBuildEvidenceEntries + 1) : 0);
    if (this.receivedBytes > maxGuestOutputBytes + allowance || bytes.byteLength > maxGuestOutputBytes) {
      throw new Error("Guest output exceeded its limit");
    }
    const decoded = this.decoder.decode(bytes, { stream: true });
    const firstNewline = decoded.indexOf("\n");
    const firstLineLength = firstNewline === -1
      ? this.pending.length + decoded.length
      : this.pending.length + (firstNewline > 0 && decoded.charCodeAt(firstNewline - 1) === 13 ? firstNewline - 1
        : firstNewline === 0 && this.pending.endsWith("\r") ? -1 : firstNewline);
    if (firstLineLength > maxGuestOutputBytes) throw new Error("Guest frame exceeded its limit");
    let scanFrom = this.pending.length;
    this.pending += decoded;
    let start = 0;
    let newline: number;
    while ((newline = this.pending.indexOf("\n", scanFrom)) !== -1) {
      const end = newline > start && this.pending.charCodeAt(newline - 1) === 13 ? newline - 1 : newline;
      if (end - start > maxGuestOutputBytes) throw new Error("Guest frame exceeded its limit");
      const line = this.pending.slice(start, end);
      start = newline + 1;
      scanFrom = start;
      if (line.startsWith(prefix)) this.accept(line.slice(prefix.length));
    }
    if (start > 0) this.pending = this.pending.slice(start);
    if (this.pending.length > maxGuestOutputBytes) throw new Error("Guest frame exceeded its limit");
  }

  private accept(line: string): void {
    if (this.state.kind === "complete") throw new Error("Guest sent data after its result");
    if (this.state.kind === "failed") throw new Error("Guest stream is invalid");
    const open = this.state;
    const frame = frameSchema.parse(parseUnambiguousJson(line));
    if (frame.runId !== this.runId) throw new Error("Guest run identity did not match");
    if (frame.type === "result") {
      if (this.archive && frame.result.recording !== null && !open.rawEnded) {
        throw new Error("Guest omitted the archive ending");
      }
      if (this.build && !open.buildEnded) throw new Error("Guest omitted the build evidence ending");
      let result = frame.result;
      if (frame.recordingEncoding === "gzip") {
        if (result.recording === null) throw new Error("Guest compressed an absent recording");
        const wire = Buffer.from(result.recording, "base64");
        if (!wire.length || wire.length > 8 * 1024 * 1024 || wire.toString("base64") !== result.recording) {
          throw new Error("Invalid compressed recording encoding");
        }
        const bytes = gunzipSync(wire, { maxOutputLength: 8 * 1024 * 1024 });
        const recording = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        result = { ...result, recording };
      }
      validateRecordingIdentity(result, this.runId);
      this.state = { kind: "complete", result };
    } else if (frame.type === "phase") {
      this.acceptPhase(open, frame.phase);
    } else if (frame.type === "raw") {
      if (!this.archive || open.phaseIndex !== 1 || open.rawEnded || frame.offset !== this.rawBytes) throw new Error("Invalid raw archive frame");
      const wire = Buffer.from(frame.data, "base64");
      if (!wire.length || wire.length > rawChunkBytes || wire.toString("base64") !== frame.data) throw new Error("Invalid raw archive encoding");
      const bytes = frame.encoding === "gzip" ? gunzipSync(wire, { maxOutputLength: rawChunkBytes }) : wire;
      if (!bytes.length || bytes.length > rawChunkBytes ||
          bytes.length > this.archive.limit - this.rawBytes ||
          ++this.rawChunks > Math.ceil(this.archive.limit / rawChunkBytes) + 8) throw new Error("Invalid raw archive chunk");
      this.archive.append(bytes);
      this.rawBytes += bytes.length;
    } else if (frame.type === "raw-end") {
      if (!this.archive || open.phaseIndex !== 1 || open.rawEnded || frame.bytes !== this.rawBytes) throw new Error("Invalid raw archive ending");
      this.archive.finish(frame.truncated);
      open.rawEnded = true;
    } else if (frame.type === "build-input") {
      if (!this.build || open.phaseIndex !== 0 || open.buildEnded) throw new Error("Invalid build evidence frame");
      const bytes = Buffer.from(frame.data, "base64");
      if (bytes.length > buildEvidenceChunkBytes || bytes.toString("base64") !== frame.data ||
          (!bytes.length && frame.size !== 0)) throw new Error("Invalid build evidence encoding");
      this.build.append(frame.name, frame.size, frame.offset, bytes);
    } else {
      const earlyFailure = open.phaseIndex === -1 && frame.truncated && frame.entries === 0 && frame.bytes === 0 && frame.manifest === null;
      if (!this.build || (open.phaseIndex !== 0 && !earlyFailure) || open.buildEnded) throw new Error("Invalid build evidence ending");
      this.build.finish(frame.entries, frame.bytes, frame.truncated, frame.manifest);
      open.buildEnded = true;
    }
  }

  private acceptPhase(
    open: Extract<FrameState, { kind: "open" }>,
    phase: (typeof guestPhases)[number],
  ): void {
    const index = guestPhases.indexOf(phase) as 0 | 1 | 2;
    if (index >= 1 && this.build && !open.buildEnded) throw new Error("Guest omitted the build evidence ending");
    if (index < open.phaseIndex) throw new Error("Guest phases moved backward");
    if (index > open.phaseIndex) {
      open.phaseIndex = index;
      this.onPhase(phase);
    }
  }

  finish(): CaptureWorkerResult {
    if (this.state.kind === "failed") throw new GuestReplyError("invalid-final-frame");
    try {
      const tail = this.pending + this.decoder.decode();
      this.pending = "";
      if (tail.length > maxGuestOutputBytes) throw new Error("Guest frame exceeded its limit");
      // EOF can end a complete frame when the guest shuts down
      if (tail.startsWith(prefix)) this.accept(tail.slice(prefix.length));
    } catch { this.invalidate(); throw new GuestReplyError("invalid-final-frame"); }
    if (this.state.kind !== "complete") { this.invalidate(); throw new GuestReplyError("missing-result"); }
    return this.state.result;
  }

  private invalidate(): void {
    this.state = { kind: "failed" };
    this.build?.invalidate();
  }
}
