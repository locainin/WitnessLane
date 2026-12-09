// What: Tests HTTP server endpoints and graceful shutdown (HTTP server routes, Server shutdown).
// Why: Verifies cross-module behavior for HTTP server endpoints and graceful shutdown across real boundaries.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { access, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { InspectionSchema } from "../../../src/core/source/protocol";
import { startServer } from "../../../src/server/main";
import { stageIsolatedServerProject } from "../../fixtures/server/capture";

describe("HTTP server routes", () => {
  const parserChildUrl = new URL("../../fixtures/server/children/parser-child.ts", import.meta.url);
  let app: ReturnType<typeof startServer>;
  let base: string;
  let auth: HeadersInit;

  beforeAll(() => {
    app = startServer({ port: 0, parserChildUrl, parseTimeoutMs: 1000, captureWorker: {
      available: false, reason: "The isolated capture worker is not configured. Set up the KVM capture worker and restart the application.",
      capture: async () => { throw new Error("Unavailable"); },
    } });
    base = `http://127.0.0.1:${app.server.port}`;
    auth = { Authorization: `Bearer ${app.token}` };
  });
  afterAll(() => app.server.stop(true));

  const get = (path: string, headers: HeadersInit = auth) => fetch(`${base}${path}`, { headers });
  const post = (path: string, body: unknown, headers: HeadersInit = {}) => fetch(`${base}${path}`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });

  function rawExchange(request: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: app.server.port! });
      let response = "";
      const timer = setTimeout(() => { socket.destroy(); reject(new Error("HTTP response timed out")); }, 5000);
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(request));
      socket.on("data", (chunk) => { response += chunk; });
      socket.on("end", () => { clearTimeout(timer); resolve(response); });
      socket.on("error", (error) => { clearTimeout(timer); reject(error); });
    });
  }

  test("Validates ports, auth, Origin/Host/Sec-Fetch policy, and security headers", async () => {
    for (const port of [-1, 65536, 1.5, Number.NaN]) expect(() => startServer({ port })).toThrow("PORT must be an integer");
    expect((await get("/api/health", {})).status).toBe(200);
    expect((await get("/api/samples", {})).status).toBe(401);
    expect((await get("/package.json", {})).status).toBe(404);
    expect((await post("/api/inspect", { text: "int x;" }, { Origin: "http://evil.example" })).status).toBe(403);
    expect((await post("/api/inspect", { text: "int x;" }, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post("/api/inspect", { text: "int x;" }, { Origin: base })).status).toBe(200);
    expect(await rawExchange("GET /api/health HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n")).toMatch(/^HTTP\/1\.1 403/);
    const health = await get("/api/health", {});
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(health.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("Enforces strict request boundaries, CRLF canonical hashing, and chunked/stalled budgets", async () => {
    expect((await fetch(`${base}/api/inspect`, { method: "POST", headers: auth, body: "{}" })).status).toBe(415);
    expect((await post("/api/inspect", { text: "x", trusted: true })).status).toBe(400);
    expect((await post("/api/inspect", { text: "a\u0000b" })).status).toBe(422);
    expect((await post("/api/inspect", { text: "x".repeat(65537) })).status).toBe(413);

    const orig = InspectionSchema.parse(await (await post("/api/inspect", { text: "int unusual;\n" })).json());
    const crlf = InspectionSchema.parse(await (await post("/api/inspect", { text: "int unusual;\r\n" })).json());
    expect(crlf.sourceHash).toBe(orig.sourceHash);
    expect((await post("/api/runs", { inspectionId: orig.id, expectedSourceHash: orig.sourceHash, clientRequestId: crypto.randomUUID() })).status).toBe(503);

    const tooLarge = "x".repeat(400000);
    const chunked = `POST /api/inspect HTTP/1.1\r\nHost: 127.0.0.1:${app.server.port}\r\nAuthorization: Bearer ${app.token}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${tooLarge.length.toString(16)}\r\n${tooLarge}\r\n0\r\n\r\n`;
    expect(await rawExchange(chunked)).toMatch(/^HTTP\/1\.1 413/);

    const stalled = rawExchange(`POST /api/inspect HTTP/1.1\r\nHost: 127.0.0.1:${app.server.port}\r\nAuthorization: Bearer ${app.token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{`);
    await Bun.sleep(50);
    expect((await get("/api/health", {})).status).toBe(200);
    expect(await stalled).toMatch(/^HTTP\/1\.1 408/);
  }, 6000);

  test("Enforces snapshot eviction, TTL expiry, and isolated inspection without preload/env leaks", async () => {
    const shortLived = startServer({ port: 0, parserChildUrl, parseTimeoutMs: 250, snapshotTtlMs: 30 });
    try {
      const url = `http://127.0.0.1:${shortLived.server.port}`;
      const headers = { Authorization: `Bearer ${shortLived.token}`, "Content-Type": "application/json" };
      const insp = InspectionSchema.parse(await (await fetch(`${url}/api/inspect`, { method: "POST", headers, body: JSON.stringify({ text: "int x;" }) })).json());
      await Bun.sleep(40);
      expect((await fetch(`${url}/api/runs`, { method: "POST", headers, body: JSON.stringify({ inspectionId: insp.id, expectedSourceHash: insp.sourceHash, clientRequestId: crypto.randomUUID() }) })).status).toBe(410);
    } finally { shortLived.server.stop(true); }

    const dir = await mkdtemp(join(tmpdir(), "boundary-isolated-"));
    let isolated: ReturnType<typeof startServer> | undefined;
    try {
      await stageIsolatedServerProject(fileURLToPath(new URL("../../..", import.meta.url)), dir);
      await writeFile(join(dir, ".env"), "TEST_PRIVATE_TOKEN=should-not-load\n");
      await writeFile(join(dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
      await writeFile(join(dir, "preload.ts"), 'import { writeFileSync } from "node:fs"; writeFileSync("preload-ran", "yes");\n');
      const mod = await import(pathToFileURL(join(dir, "src/server/main.ts")).href) as typeof import("../../../src/server/main");
      isolated = mod.startServer({ port: 0 });
      const marker = join(dir, "source-ran");
      const res = await fetch(`http://127.0.0.1:${isolated.server.port}/api/inspect`, {
        method: "POST", headers: { Authorization: `Bearer ${isolated.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: `int nebula(void) { return 17; }\n/* $(touch ${marker}) */\n` }),
      });
      expect(res.status).toBe(200);
      expect(InspectionSchema.parse(await res.json()).functions.some((i) => i.name === "nebula")).toBe(true);
      await expect(access(marker)).rejects.toThrow();
      await expect(access(join(dir, "preload-ran"))).rejects.toThrow();
    } finally {
      if (isolated) await isolated.server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Server shutdown", () => {
  function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; }
    catch (err) { if ((err as NodeJS.ErrnoException).code === "ESRCH") return false; throw err; }
  }

  async function parserPid(parent: number): Promise<number> {
    for (let i = 0; i < 100; i++) {
      const children = await readFile(`/proc/${parent}/task/${parent}/children`, "utf8");
      for (const child of children.trim().split(/\s+/).filter(Boolean)) {
        try { if ((await readFile(`/proc/${child}/cmdline`, "utf8")).includes("src/server/parser-child.ts")) return Number(child); } catch {}
      }
      await Bun.sleep(10);
    }
    throw new Error("Parser child did not start");
  }

  test("SIGTERM waits for and reaps active parser child", async () => {
    const dir = await mkdtemp(join(tmpdir(), "boundary-shutdown-"));
    const project = fileURLToPath(new URL("../../..", import.meta.url));
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    let server: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined;
    let pid: number | undefined;
    let pending: Promise<Response | null> | undefined;
    try {
      await stageIsolatedServerProject(project, dir);
      await cp(join(project, "tests/fixtures/server/children/parser-child.ts"), join(dir, "src/server/parser-child.ts"));
      server = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "src/server/main.ts"], {
        cwd: dir, env: { PORT: String(port) }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10000, killSignal: "SIGKILL",
      });
      const reader = server.stdout.getReader();
      let line = "";
      while (!line.includes("\n")) {
        const part = await reader.read();
        if (part.done) throw new Error("Server exited early");
        line += new TextDecoder().decode(part.value, { stream: true });
      }
      const address = new URL(line.slice(0, line.indexOf("\n")));
      const token = address.hash.slice("#token=".length);
      address.hash = "";
      pending = fetch(new URL("/api/inspect", address), {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "HANG_PARSER" }),
      }).catch(() => null);
      pid = await parserPid(server.pid);
      server.kill("SIGTERM");
      expect(await server.exited).toBe(143);
      await pending;
      expect(alive(pid)).toBe(false);
    } finally {
      if (server && server.exitCode === null && server.signalCode === null) { server.kill("SIGKILL"); await server.exited; }
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
      await pending;
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);
});
