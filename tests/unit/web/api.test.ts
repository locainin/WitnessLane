// Tests browser requests to the local service
// Covers cancellation, validation and bounded archive transfers
// Uses controlled fetch responses for failure cases

import { expect, spyOn, test } from "bun:test";
import { sha256 } from "../../../src/core/trace";

type Api = typeof import("../../../src/web/api");
type Fetcher = (...args: Parameters<typeof fetch>) => Promise<Response>;

async function withApi(fetcher: Fetcher, check: (api: Api) => Promise<void>): Promise<void> {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { hash: "" } } });
  globalThis.fetch = Object.assign(fetcher, { preconnect: originalFetch.preconnect });
  try { await check(await import("../../../src/web/api")); }
  finally {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("inspection source identity and API errors", async () => {
  const text = "\uFEFF// café\r\nint main(void) {}\r\n";
  const canonicalText = text.replaceAll("\r\n", "\n");
  const response = {
    id: "inspection", provenance: "source", submittedText: text, canonicalText, sourceHash: await sha256(canonicalText),
    regions: [], functions: [], relationships: [], resources: [], accesses: [], bindings: [], diagnostics: [], limitations: [],
    detection: { status: "unresolved", languages: [], entryPoint: { kind: "unresolved", functionIds: [], reason: "" }, metrics: { attempts: 0, parsedBytes: 0 } },
  };
  let payload: unknown = response;
  let status = 200;
  await withApi(async () => Response.json(payload, { status }), async ({ ApiResponseError, inspectSource, startCapture }) => {
    expect((await inspectSource(text)).canonicalText).toBe(canonicalText);
    const other = "int other(void) {}";
    for (const bad of [
      { ...response, submittedText: other, canonicalText: other, sourceHash: await sha256(other) },
      { ...response, sourceHash: "0".repeat(64) },
    ]) {
      payload = bad;
      await expect(inspectSource(text)).rejects.toThrow("does not match");
    }
    status = 503;
    payload = { error: { code: "UNAVAILABLE", message: "Worker is unavailable" } };
    await expect(inspectSource(text)).rejects.toMatchObject({ status: 503, code: "UNAVAILABLE" });

    status = 410;
    payload = { error: { code: "INSPECTION_EXPIRED", message: "Expired" } };
    const err = await startCapture({ inspectionId: "i", expectedSourceHash: "a".repeat(64), clientRequestId: "r" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiResponseError);
    expect(err).toMatchObject({ status: 410, code: "INSPECTION_EXPIRED" });
  });
});

test("recording stream decoding, UTF-8 errors, and cancellation", async () => {
  const bytes = new TextEncoder().encode("café");
  const split = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(bytes.slice(0, 4)); c.enqueue(bytes.slice(4)); c.close(); },
  });
  await withApi(async () => new Response(split), async ({ captureRecording }) => {
    expect(await captureRecording("job", new AbortController().signal)).toBe("café");
  });

  await withApi(async () => new Response(new Uint8Array([0xff])), async ({ captureRecording }) => {
    const err = await captureRecording("job", new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toBe("Recording is not valid UTF-8.");
  });

  const failure = new TypeError("connection lost");
  await withApi(async () => new Response(new ReadableStream({ start(c) { c.error(failure); } })), async ({ captureRecording }) => {
    await expect(captureRecording("job", new AbortController().signal)).rejects.toBe(failure);
  });

  let canceled = false;
  const stalled = new ReadableStream<Uint8Array>({ cancel: () => { canceled = true; } });
  await withApi(async () => new Response(stalled), async ({ captureRecording }) => {
    const abort = new AbortController();
    const download = captureRecording("job", abort.signal).then(() => "resolved", (e: Error) => e.name);
    await Bun.sleep(1);
    abort.abort();
    expect(await Promise.race([download, Bun.sleep(100).then(() => "timeout")])).toBe("AbortError");
    expect(canceled).toBe(true);
  });
});

test("bounded worker endpoints and health deadline", async () => {
  const health = { state: "ready" as const, generation: "a".repeat(64), issues: [], canRepair: false };
  const repair = { id: "f19153fd-7575-4387-9dbc-bf1999994413", phase: "building" as const, generation: null, error: null };
  const calls: { path: string; method: string; body: BodyInit | null | undefined }[] = [];
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => originalTimeout(ms / 1000));
  try {
    await withApi(async (input, init) => {
      const path = String(input);
      calls.push({ path, method: init?.method ?? "GET", body: init?.body });
      return Response.json(path.includes("/repairs") ? repair : health);
    }, async ({ workerHealth, checkWorker, startWorkerRepair, workerRepairStatus, cancelWorkerRepair }) => {
      expect(await workerHealth()).toEqual(health);
      expect(await checkWorker()).toEqual(health);
      expect(await startWorkerRepair()).toEqual(repair);
      expect(await workerRepairStatus(repair.id, new AbortController().signal)).toEqual(repair);
      expect(await cancelWorkerRepair(repair.id)).toEqual(repair);
    });
  } finally { timeout.mockRestore(); }
  expect(calls.map(({ path, method }) => [path, method])).toEqual([
    ["/api/worker/health", "GET"], ["/api/worker/check", "POST"], ["/api/worker/repairs", "POST"],
    [`/api/worker/repairs/${repair.id}`, "GET"], [`/api/worker/repairs/${repair.id}/cancel`, "POST"],
  ]);
  for (const call of calls.filter((item) => item.method === "POST")) expect(call.body).toBe("{}");
});

test("archive page identity, limits, and bounded export with cancellation", async () => {
  const archive = { bytes: 5, truncated: false, sha256: "a".repeat(64) };
  const valid = { offset: 0, nextOffset: 5, size: 5, truncated: false, sha256: archive.sha256, data: btoa("hello") };
  let payload: unknown = valid;
  let requested = "";
  await withApi(async (input) => { requested = String(input); return Response.json(payload); }, async ({ readRawArchivePage }) => {
    const result = await readRawArchivePage("job", 0, archive, new AbortController().signal);
    expect(requested).toBe("/api/runs/job/raw?offset=0&limit=65536");
    expect(new TextDecoder().decode(result.bytes)).toBe("hello");
    for (const bad of [{ ...valid, offset: 1 }, { ...valid, sha256: "b".repeat(64) }, { ...valid, data: "%%%!" }]) {
      payload = bad;
      await expect(readRawArchivePage("job", 0, archive, new AbortController().signal)).rejects.toThrow();
    }
  });

  await withApi(async () => new Response(new Uint8Array(96 * 1024 + 1)), async ({ readRawArchivePage }) => {
    await expect(readRawArchivePage("job", 0, archive, new AbortController().signal)).rejects.toThrow("size limit");
  });

  let received = ""; let closed = false; let aborted = false;
  const dest = () => new WritableStream<Uint8Array>({
    write(chunk) { received += new TextDecoder().decode(chunk); },
    close() { closed = true; },
    abort() { aborted = true; },
  });
  await withApi(async () => new Response("abcde"), async ({ exportRawArchive }) => {
    await exportRawArchive("job", 5, dest(), new AbortController().signal);
  });
  expect({ received, closed }).toEqual({ received: "abcde", closed: true });

  received = ""; closed = false;
  await withApi(async () => new Response("abcdef"), async ({ exportRawArchive }) => {
    await expect(exportRawArchive("job", 5, dest(), new AbortController().signal)).rejects.toThrow();
  });
  expect({ received, closed, aborted }).toEqual({ received: "", closed: false, aborted: true });

  let releaseWrite!: () => void;
  let enteredWrite!: () => void;
  const entered = new Promise<void>((r) => { enteredWrite = r; });
  const slowDest = new WritableStream<Uint8Array>({ write() { enteredWrite(); return new Promise<void>((r) => { releaseWrite = r; }); } });
  await withApi(async () => new Response("abc"), async ({ exportRawArchive }) => {
    const abort = new AbortController();
    const exporting = exportRawArchive("job", 3, slowDest, abort.signal).then(() => "ok", (e: Error) => e.name);
    await entered;
    abort.abort();
    expect(await Promise.race([exporting, Bun.sleep(100).then(() => "timeout")])).toBe("AbortError");
    releaseWrite();
    await Bun.sleep(0);
    expect(slowDest.locked).toBe(false);
  });
});
