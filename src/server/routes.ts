// Handles local API requests and fixed application assets
// Validates request bodies and capture archive windows
// Streams authorized recordings and returns bounded errors

import { stat } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { InspectRequestSchema, RunRequestSchema } from "../core/source/protocol";
import { ObservationProfileSchema } from "../core/capture/options";
import { maxRawPageBytes } from "./raw-archive";
import type { CaptureWorker } from "../core/capture";
import { z } from "zod";
import { createCaptureService } from "./capture-service";
import { createInspectionService, InspectionError } from "./inspect";
import { UUID_V4_PATTERN } from "./runtime-utils";
import { allowedHost, allowedRequest, authenticated } from "./session";
import { createWorkerControl, type WorkerControl } from "./worker/control";

export const maxRequestBytes = 6 * 65536 + 4096;
const bodyTimeoutMs = 2000;
// Static assets and API responses share a same-origin content policy
export const securityHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};
const headers = securityHeaders;
const repairPathRe = new RegExp(`^/api/worker/repairs/(${UUID_V4_PATTERN})$`);
const repairCancelPathRe = new RegExp(`^/api/worker/repairs/(${UUID_V4_PATTERN})/cancel$`);
const runPathRe = new RegExp(`^/api/runs/(${UUID_V4_PATTERN})(/recording|/raw|/raw-file)?$`);
const runCancelPathRe = new RegExp(`^/api/runs/(${UUID_V4_PATTERN})/cancel$`);

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers });
}

function failure(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

async function readBody(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RequestError(408, "BODY_TIMEOUT", "Request body timed out. Try again.")), bodyTimeoutMs);
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    // Count streamed bytes even when Content-Length is absent
    while (true) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxRequestBytes) throw new RequestError(413, "BODY_TOO_LARGE", "Request body is too large.");
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    if (timer) clearTimeout(timer);
    // Cancellation does not wait for a client that stopped sending bytes
    void reader.cancel().catch(() => {});
  }
}

async function readJson(request: Request): Promise<unknown> {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(request.headers.get("content-type") ?? "")) {
    throw new RequestError(415, "CONTENT_TYPE", "Send JSON with Content-Type: application/json.");
  }
  const length = request.headers.get("content-length");
  if (length && Number(length) > maxRequestBytes) throw new RequestError(413, "BODY_TOO_LARGE", "Request body is too large.");
  if (!request.body) throw new RequestError(400, "INVALID_JSON", "Provide a JSON request body.");
  const bytes = await readBody(request.body);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new RequestError(400, "INVALID_JSON", "Provide valid UTF-8 JSON.");
  }
}

// The fixed asset list prevents requests from browsing local directories
const assets = new Map([
  ["/", { file: new URL("../../dist/index.html", import.meta.url), type: "text/html; charset=utf-8" }],
  ["/app.js", { file: new URL("../../dist/app.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/analysis-worker.js", { file: new URL("../../dist/analysis-worker.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/theme-init.js", { file: new URL("../../dist/theme-init.js", import.meta.url), type: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: new URL("../../dist/styles.css", import.meta.url), type: "text/css; charset=utf-8" }],
]);

type Service = ReturnType<typeof createInspectionService>;
type Captures = ReturnType<typeof createCaptureService>;

async function rawDownload(captures: Captures, id: string, signal: AbortSignal): Promise<Response> {
  const release = captures.beginRawDownload(id);
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  let stopped = false;
  const done = () => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", abort);
    release();
  };
  const abort = () => {
    if (stopped) return;
    output?.error(new Error("Archive download canceled"));
    done();
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) {
    abort();
    throw new Error("Archive download canceled");
  }
  let first: Awaited<ReturnType<Captures["raw"]>>;
  try { first = await captures.raw(id, 0, maxRawPageBytes); }
  catch (error) { done(); throw error; }
  if (signal.aborted) { done(); throw new Error("Archive download canceled"); }
  let page = first;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { output = controller; },
    async pull(controller) {
      try {
        if (signal.aborted) throw new Error("Archive download canceled");
        if (page.size !== first.size || page.sha256 !== first.sha256 || page.truncated !== first.truncated ||
            page.offset < 0 || page.nextOffset < page.offset || page.nextOffset > page.size) throw new Error("Archive changed");
        const bytes = Buffer.from(page.data, "base64");
        if (bytes.length !== page.nextOffset - page.offset || bytes.toString("base64") !== page.data) throw new Error("Invalid archive page");
        if (bytes.length) controller.enqueue(bytes);
        if (page.nextOffset === page.size) { controller.close(); done(); }
        else {
          if (!bytes.length) throw new Error("Archive download stalled");
          page = await captures.raw(id, page.nextOffset, maxRawPageBytes);
        }
      } catch (error) {
        if (!stopped) controller.error(error);
        done();
      }
    },
    cancel() { done(); },
  });
  return new Response(stream, { headers: { ...headers, "Content-Type": "application/x-ndjson",
    "Content-Length": String(first.size), "Content-Disposition": `attachment; filename="witnesslane-${id}.events.jsonl"` } });
}

async function getApi(request: Request, path: string, captures: Captures, worker: CaptureWorker, control: WorkerControl): Promise<Response> {
  if (path === "/api/worker/health") return json(await control.health(request.signal));
  const repair = repairPathRe.exec(path);
  if (repair) return json(control.get(repair[1]!));
  if (path === "/api/capabilities") return json({
    bunVersion: Bun.version,
    syntaxInspection: { engine: "tree-sitter", languages: ["c", "rust"], status: "configured" },
    nativeRecording: worker.available,
    reason: worker.reason,
  });
  const match = runPathRe.exec(path);
  if (match) {
    if (match[2] === "/raw-file") return rawDownload(captures, match[1]!, request.signal);
    if (match[2] === "/raw") {
      const query = new URL(request.url).searchParams;
      const offset = query.getAll("offset"), limit = query.getAll("limit");
      const offsetValue = Number(offset[0]);
      const limitValue = Number(limit[0]);
      if ([...query.keys()].some((key) => key !== "offset" && key !== "limit") || offset.length !== 1 || limit.length !== 1 ||
          !/^(0|[1-9][0-9]{0,15})$/.test(offset[0]!) || !Number.isSafeInteger(offsetValue) ||
          !/^[1-9][0-9]{0,4}$/.test(limit[0]!) || !Number.isSafeInteger(limitValue) ||
          limitValue > maxRawPageBytes) return failure(400, "INVALID_WINDOW", "Provide a valid byte offset and page limit.");
      return json(await captures.raw(match[1]!, offsetValue, limitValue));
    }
    if (match[2]) return new Response(captures.recording(match[1]!), { headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
    return json(captures.get(match[1]!));
  }
  return failure(404, "NOT_FOUND", "Endpoint not found.");
}

async function postWorkerApi(request: Request, path: string, control: WorkerControl): Promise<Response | null> {
  const repair = repairCancelPathRe.exec(path);
  if (path !== "/api/worker/check" && path !== "/api/worker/repairs" && !repair) return null;
  const body = await readJson(request);
  if (path === "/api/worker/repairs") {
    const parsed = z.strictObject({ profile: ObservationProfileSchema.optional() }).safeParse(body);
    if (!parsed.success) return failure(400, "INVALID_REQUEST", "Provide a supported worker profile.");
    return json(control.start(parsed.data.profile ?? "observe"), 202);
  }
  if (!z.strictObject({}).safeParse(body).success) return failure(400, "INVALID_REQUEST", "Provide an empty JSON object.");
  if (path === "/api/worker/check") return json(await control.health(request.signal));
  return json(control.cancel(repair![1]!));
}

async function postApi(request: Request, path: string, service: Service, captures: Captures, control: WorkerControl): Promise<Response> {
  const workerResponse = await postWorkerApi(request, path, control);
  if (workerResponse) return workerResponse;
  if (path === "/api/inspect") {
    const input = InspectRequestSchema.safeParse(await readJson(request));
    if (!input.success) return failure(400, "INVALID_REQUEST", "Provide only source text.");
    return json(await service.inspect(input.data));
  }
  if (path === "/api/runs") {
    const input = RunRequestSchema.safeParse(await readJson(request));
    if (!input.success) return failure(400, "INVALID_REQUEST", "Provide a valid inspection ID, source hash, request ID, and any target environment inputs.");
    return json(await captures.start(input.data), 202);
  }
  const match = runCancelPathRe.exec(path);
  if (match) return json(captures.cancel(match[1]!));
  return failure(404, "NOT_FOUND", "Endpoint not found.");
}

async function handleApi(request: Request, path: string, token: string, service: Service, captures: Captures, worker: CaptureWorker, control: WorkerControl): Promise<Response> {
  if (request.method === "GET" && path === "/api/health") return json({ ok: true });
  if (!authenticated(request, token)) return failure(401, "UNAUTHORIZED", "Open the startup URL to authenticate.");
  if (request.method === "GET") return getApi(request, path, captures, worker, control);
  if (request.method === "POST") return postApi(request, path, service, captures, control);
  return failure(404, "NOT_FOUND", "Endpoint not found.");
}

interface CachedAsset {
  readonly mtimeMs: number;
  readonly size: number;
  readonly raw: Uint8Array<ArrayBuffer>;
  readonly gzip: Uint8Array<ArrayBuffer> | null;
}
const assetCache = new Map<string, CachedAsset>();

async function loadAsset(path: string, file: URL): Promise<CachedAsset | null> {
  try {
    const info = await stat(file);
    const cached = assetCache.get(path);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached;
    const raw = new Uint8Array(await Bun.file(file).arrayBuffer());
    const gzip = raw.byteLength >= 1024 ? Uint8Array.from(gzipSync(raw, { level: 6 })) : null;
    const entry: CachedAsset = { mtimeMs: info.mtimeMs, size: info.size, raw, gzip };
    assetCache.set(path, entry);
    return entry;
  } catch {
    assetCache.delete(path);
    return null;
  }
}

async function handleAsset(request: Request, path: string): Promise<Response> {
  const asset = request.method === "GET" ? assets.get(path) : undefined;
  if (asset) {
    const entry = await loadAsset(path, asset.file);
    if (entry) {
      const acceptsGzip = entry.gzip !== null && /\bgzip\b/i.test(request.headers.get("accept-encoding") ?? "");
      if (acceptsGzip) {
        return new Response(entry.gzip, { headers: { ...headers, "Content-Type": asset.type, "Content-Encoding": "gzip", "Vary": "Accept-Encoding" } });
      }
      return new Response(entry.raw, { headers: { ...headers, "Content-Type": asset.type, "Vary": "Accept-Encoding" } });
    }
  }
  return failure(404, "NOT_FOUND", "Page not found.");
}

async function handleRequest(request: Request, port: number, token: string, service: Service, captures: Captures, worker: CaptureWorker, control: WorkerControl): Promise<Response> {
  if (!allowedHost(request, port)) return failure(403, "INVALID_HOST", "Use the local server address.");
  if (!allowedRequest(request, port)) return failure(403, "INVALID_ORIGIN", "Requests must come from the local page.");
  const path = new URL(request.url).pathname;
  try {
    if (path.startsWith("/api/")) return await handleApi(request, path, token, service, captures, worker, control);
    return await handleAsset(request, path);
  } catch (error) {
    if (error instanceof InspectionError && error.regions) return json({ error: { code: error.code, message: error.message,
      regions: error.regions, allowNone: error.allowNone } }, error.status);
    if (error instanceof RequestError || error instanceof InspectionError) return failure(error.status, error.code, error.message);
    return failure(500, "INTERNAL_ERROR", "The request could not be completed.");
  }
}

export function createRoutes(token: string, options: { parserChildUrl: URL; parseTimeoutMs: number; snapshotTtlMs: number; captureWorker: CaptureWorker; workerControl?: WorkerControl }) {
  const service = createInspectionService(options);
  const worker = options.captureWorker;
  let control = options.workerControl;
  const captures = createCaptureService(service, worker, () => control?.busy ?? false);
  control ??= createWorkerControl(() => captures.busy);
  const selected = control;
  return {
    fetch: (request: Request, port: number) => handleRequest(request, port, token, service, captures, worker, selected),
    stop: async () => {
      const results = await Promise.allSettled([captures.stop(), selected.stop(), service.stop()]);
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (rejected) throw rejected.reason;
    },
  };
}
