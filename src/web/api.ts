// Provides authenticated browser requests to the local service
// Validates responses and bounds streamed recording data
// Keeps request cancellation and timeout handling together

import { ApiErrorSchema, InspectionSchema } from "../core/source/protocol";
import type { Inspection, SourceRegion } from "../core/source/protocol";
import { CaptureJobSchema, type CaptureJob, type RunRequest } from "../core/capture";
import { canonicalize } from "../core/source/input";
import { sha256 } from "../core/trace";
import { WorkerHealthSchema, WorkerRepairSchema, type WorkerHealth, type WorkerRepair } from "../core/worker/protocol";
import { z } from "zod";
import { maxCaptureArchiveBytes, type CaptureResources, type ObservationProfile } from "../core/capture/options";

// Keep the launch credential in memory and remove it from browser history
const token = new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "";
if (window.location.hash) {
  history.replaceState(null, "", window.location.pathname + window.location.search);
}

export const hasSession = token.length > 0;

export class ApiResponseError extends Error {
  constructor(readonly status: number, message: string, readonly code: string | null = null,
    readonly regions: SourceRegion[] = [], readonly allowNone = false) { super(message); }
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(path, { ...init, headers });
  if (!response.ok) {
    if (response.status === 413 && path === "/api/inspect") throw new ApiResponseError(response.status, "Source is too large. Reduce it and try again.");
    if (response.status === 401) throw new ApiResponseError(response.status, "Session unavailable. Open the startup URL again.");
    // A server or proxy may return an empty error body
    const data: unknown = await response.json().catch(() => null);
    const parsed = ApiErrorSchema.safeParse(data);
    throw new ApiResponseError(response.status, parsed.success ? parsed.data.error.message : "The request could not be completed.",
      parsed.success ? parsed.data.error.code : null, parsed.success ? parsed.data.error.regions ?? [] : [],
      parsed.success && parsed.data.error.allowNone === true);
  }
  return response;
}

export async function inspectSource(text: string, signal?: AbortSignal): Promise<Inspection> {
  const timeout = AbortSignal.timeout(15_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await request("/api/inspect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    signal: combined,
  });
  // Bind displayed facts and capture readiness to the submitted source
  const inspection = InspectionSchema.parse(await response.json());
  if (inspection.submittedText !== text || inspection.canonicalText !== canonicalize(text) ||
      inspection.sourceHash !== await sha256(inspection.canonicalText)) {
    throw new Error("Inspection does not match the submitted source.");
  }
  return inspection;
}

async function jobResponse(response: Response): Promise<CaptureJob> {
  const parsed = CaptureJobSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error("The capture service returned an invalid job.");
  return parsed.data;
}

function workerRequest(method: "GET" | "POST", signal?: AbortSignal, timeoutMs = 10_000): RequestInit {
  const deadline = AbortSignal.timeout(timeoutMs);
  return {
    method,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}),
  };
}

export async function workerHealth(signal?: AbortSignal): Promise<WorkerHealth> {
  return WorkerHealthSchema.parse(await (await request("/api/worker/health", workerRequest("GET", signal, 35_000))).json());
}

export async function checkWorker(signal?: AbortSignal): Promise<WorkerHealth> {
  return WorkerHealthSchema.parse(await (await request("/api/worker/check", workerRequest("POST", signal, 35_000))).json());
}

export async function startWorkerRepair(signal?: AbortSignal, profile: ObservationProfile = "observe"): Promise<WorkerRepair> {
  const options = workerRequest("POST", signal);
  if (profile === "observe-tsan") options.body = JSON.stringify({ profile });
  return WorkerRepairSchema.parse(await (await request("/api/worker/repairs", options)).json());
}

export async function workerRepairStatus(id: string, signal: AbortSignal): Promise<WorkerRepair> {
  return WorkerRepairSchema.parse(await (await request(`/api/worker/repairs/${encodeURIComponent(id)}`, workerRequest("GET", signal))).json());
}

export async function cancelWorkerRepair(id: string, signal?: AbortSignal): Promise<WorkerRepair> {
  return WorkerRepairSchema.parse(await (await request(`/api/worker/repairs/${encodeURIComponent(id)}/cancel`, workerRequest("POST", signal))).json());
}

export async function startCapture(input: RunRequest): Promise<CaptureJob> {
  return jobResponse(await request("/api/runs", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal: AbortSignal.timeout(10000),
  }));
}

export async function captureStatus(id: string, signal: AbortSignal): Promise<CaptureJob> {
  return jobResponse(await request(`/api/runs/${encodeURIComponent(id)}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) }));
}

export async function cancelCapture(id: string): Promise<CaptureJob> {
  return jobResponse(await request(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: "POST", signal: AbortSignal.timeout(10000) }));
}

function abortPromise(signal: AbortSignal): { canceled: Promise<never>; cleanup: () => void } {
  let cancel = (): void => {};
  const canceled = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
  return { canceled, cleanup: () => signal.removeEventListener("abort", cancel) };
}

async function readBoundedStream(
  response: Response,
  maxBytes: number,
  missingError: string,
  limitError: string,
  deadline: AbortSignal,
): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) throw new Error(limitError);
  if (!response.body) throw new Error(missingError);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cleaningReader = false;
  const { canceled, cleanup } = abortPromise(deadline);
  try {
    // Enforce the byte limit even when the server omits Content-Length
    while (true) {
      const part = await Promise.race([reader.read(), canceled]);
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) throw new Error(limitError);
      chunks.push(part.value);
    }
    const all = new Uint8Array(total);
    let cursor = 0;
    for (const chunk of chunks) { all.set(chunk, cursor); cursor += chunk.byteLength; }
    return all;
  } catch (error) {
    cleaningReader = true;
    void reader.cancel().catch(() => {}).finally(() => { reader.releaseLock(); });
    throw error;
  } finally {
    cleanup();
    if (!cleaningReader) reader.releaseLock();
  }
}

export async function captureRecording(id: string, signal: AbortSignal): Promise<string> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const response = await request(`/api/runs/${encodeURIComponent(id)}/recording`, { signal: deadline });
  const bytes = await readBoundedStream(
    response, 8 * 1024 * 1024, "Recording is unavailable.", "Recording exceeds the 8 MiB limit.", deadline,
  );
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("Recording is not valid UTF-8."); }
}

export const rawArchivePageBytes = 64 * 1024;
const rawResponseLimit = 96 * 1024;
const rawPageSchema = z.strictObject({
  offset: z.number().int().min(0).max(maxCaptureArchiveBytes),
  nextOffset: z.number().int().min(0).max(maxCaptureArchiveBytes),
  size: z.number().int().min(0).max(maxCaptureArchiveBytes),
  truncated: z.boolean(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  data: z.string().max(Math.ceil(rawArchivePageBytes / 3) * 4),
});

export async function readRawArchivePage(id: string, offset: number, archive: NonNullable<CaptureResources["archive"]>,
  signal: AbortSignal): Promise<{ bytes: Uint8Array; nextOffset: number }> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > archive.bytes) throw new Error("Invalid archive offset.");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const response = await request(`/api/runs/${encodeURIComponent(id)}/raw?offset=${offset}&limit=${rawArchivePageBytes}`, { signal: deadline });
  const all = await readBoundedStream(
    response, rawResponseLimit, "Archive page is unavailable.", "Archive page exceeds its size limit.", deadline,
  );
  const parsed = rawPageSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(all)) as unknown);
  const binary = atob(parsed.data);
  const expectedBytes = Math.min(rawArchivePageBytes, archive.bytes - offset);
  if (parsed.offset !== offset || parsed.nextOffset !== offset + expectedBytes || parsed.size !== archive.bytes ||
      parsed.truncated !== archive.truncated || parsed.sha256 !== archive.sha256 || binary.length !== expectedBytes ||
      btoa(binary) !== parsed.data) throw new Error("Archive page does not match the recording.");
  return { bytes: Uint8Array.from(binary, (character) => character.charCodeAt(0)), nextOffset: parsed.nextOffset };
}

export async function exportRawArchive(id: string, expectedBytes: number, destination: WritableStream<Uint8Array>,
  signal: AbortSignal): Promise<void> {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0 || expectedBytes > maxCaptureArchiveBytes) {
    throw new Error("Invalid archive size.");
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const writer = destination.getWriter();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cleaningReader = false;
  let cleaningDestination = false;
  const { canceled, cleanup } = abortPromise(deadline);
  try {
    const response = await Promise.race([
      request(`/api/runs/${encodeURIComponent(id)}/raw-file`, { signal: deadline }), canceled,
    ]);
    if (!response.body) throw new Error("Raw archive is unavailable.");
    const length = response.headers.get("content-length");
    if (length !== null && Number(length) !== expectedBytes) throw new Error("Archive size does not match the recording.");
    reader = response.body.getReader();
    let written = 0;
    while (true) {
      const part = await Promise.race([reader.read(), canceled]);
      if (part.done) break;
      written += part.value.byteLength;
      if (written > expectedBytes) throw new Error("Archive exceeds its recorded size.");
      await Promise.race([writer.write(part.value), canceled]);
    }
    if (written !== expectedBytes) throw new Error("Archive ended before its recorded size.");
    await Promise.race([writer.close(), canceled]);
  } catch (error) {
    if (reader) {
      cleaningReader = true;
      const activeReader = reader;
      void activeReader.cancel().catch(() => {}).finally(() => { activeReader.releaseLock(); });
    }
    // Keep the destination owned until stalled operations settle
    cleaningDestination = true;
    void writer.abort(error).finally(() => writer.releaseLock()).catch(() => {});
    throw error;
  } finally {
    cleanup();
    if (!cleaningReader) reader?.releaseLock();
    if (!cleaningDestination) writer.releaseLock();
  }
}
