// What: Tests worker host prerequisites and worker HTTP routes.
// Why: Verifies toolchain validation and worker repair/health endpoints without booting a KVM guest.
// Expected: Approved toolchains and authorized requests succeed; mismatched versions, unauthorized calls, and busy states fail closed.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { WorkerHealth, WorkerRepair } from "../../../src/core/worker/protocol";
import { startServer } from "../../../src/server/main";

describe("Host prerequisites", () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url));

  function health(clang: string, fallback: boolean, llvm = "23.1.5", bun = "1.4.5") {
    const program = `
      import { mock } from "bun:test";
      import * as fs from "node:fs";
      import * as children from "node:child_process";
      import { release } from "node:os";
      import { workerFixture } from "./tests/fixtures/server/worker";
      const access = fs.accessSync, stat = fs.statSync;
      const current = "/usr/lib/modules/" + release() + "/vmlinuz", installed = "/boot/vmlinuz-linux";
      mock.module("node:fs", () => ({ ...fs,
        accessSync(p, m) {
          if (p === current || (p === installed && !${fallback})) throw new Error("missing kernel");
          if (p === installed || String(p).startsWith("/usr/") || String(p).startsWith("/fake/")) return;
          return access(p, m);
        },
        statSync(p, o) {
          if (p === current || (p === installed && !${fallback})) throw new Error("missing kernel");
          if (p === installed) return { isFile: () => true };
          return stat(p, o);
        },
      }));
      mock.module("node:child_process", () => ({ ...children,
        execFile(p, _a, _o, done) {
          if (p === "/usr/bin/clang" || p === "/usr/bin/clang++") return done(null, "clang version ${clang}\\n", "");
          if (p === "/usr/bin/llvm-config") return done(null, "${llvm}\\n", "");
          if (p === "/usr/bin/opt") return done(null, "LLVM version ${llvm}\\n", "");
          if (p === "/usr/bin/bun") return done(null, "${bun}\\n", "");
          if (p === "/usr/bin/rustup") return done(null, "/fake/rust\\n", "");
          if (p === "/fake/rust/bin/rustc") return done(null, "commit-hash: ad3d0bc141a02cf446e384136d250a1f6950fed5\\n", "");
          throw new Error("unexpected " + p);
        },
      }));
      const { checkWorkerHealth } = await import("./src/server/worker/check-health");
      const { root, cache } = workerFixture();
      try {
        console.log(JSON.stringify(await checkWorkerHealth({ root, cache, signal: new AbortController().signal,
          probes: { kvm: () => true, missingCaptureTools: () => [], capacity: async () => "free" } })));
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    `;
    const result = spawnSync("/usr/bin/bun", ["-e", program], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as { canRepair: boolean; issues: { message: string }[] };
  }

  test("Accepts approved toolchain and rejects missing kernel, ABI mismatch, or incompatible Bun", () => {
    expect(health("23.1.5", true).canRepair).toBe(true);
    expect(health("23.1.5 (vendor build)", true, "23.1.5", "1.4.4").canRepair).toBe(true);
    expect(health("23.1.4", true).canRepair).toBe(false);
    expect(health("23.1.5", false).issues.some((i) => i.message.includes("kernel image"))).toBe(true);
    expect(health("23.1.5", true, "22.0.0").issues.some((i) => i.message.includes("LLVM 23.1.5"))).toBe(true);
    expect(health("23.1.5", true, "23.1.5", "1.4.3").issues.some((i) => i.message.includes("Bun"))).toBe(true);
  });
});

describe("Worker routes", () => {
  const apps: ReturnType<typeof startServer>[] = [];
  afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.server.stop(true))); });

  test("Requires authorized requests, validates repair payloads, and blocks capture while busy", async () => {
    const health: WorkerHealth = { state: "changed", generation: "a".repeat(64), issues: [{ code: "SOURCE_CHANGED", message: "Sources changed." }], canRepair: true };
    const job: WorkerRepair = { id: crypto.randomUUID(), phase: "building", generation: null, error: null };
    const starts: string[] = [];
    let stopped = false;
    const workerControl = {
      busy: false,
      health: async () => health,
      start: (profile?: string) => { starts.push(profile ?? "missing"); return job; },
      get: () => job,
      cancel: () => ({ ...job, phase: "stopping" as const }),
      stop: async () => { stopped = true; },
    };
    const app = startServer({ port: 0, workerControl, captureWorker: { available: true, reason: null, capture: async () => { throw new Error("Must not run"); } } });
    apps.push(app);
    const base = `http://127.0.0.1:${app.server.port}`;
    const headers = { Authorization: `Bearer ${app.token}`, "Content-Type": "application/json" };
    const req = (path: string, method: string, body?: unknown, extra: Record<string, string> = {}) => fetch(base + path, {
      method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    expect((await fetch(`${base}/api/worker/health`)).status).toBe(401);
    expect((await req("/api/worker/health", "GET", undefined, { Origin: "https://example.com" })).status).toBe(403);
    expect(await (await req("/api/worker/health", "GET")).json()).toEqual(health);
    expect((await req("/api/worker/check", "POST", {})).status).toBe(200);
    expect((await req("/api/worker/repairs", "POST", { profile: "unexpected" })).status).toBe(400);
    expect((await req("/api/worker/repairs", "POST", {})).status).toBe(202);
    expect((await req("/api/worker/repairs", "POST", { profile: "observe-tsan" })).status).toBe(202);
    expect(starts).toEqual(["observe", "observe-tsan"]);
    expect((await req(`/api/worker/repairs/${job.id}/cancel`, "POST", {})).status).toBe(200);

    workerControl.busy = true;
    const insp = await (await req("/api/inspect", "POST", { text: "int main(void) { return 0; }\n" })).json() as { id: string; sourceHash: string };
    const blocked = await req("/api/runs", "POST", { inspectionId: insp.id, expectedSourceHash: insp.sourceHash, clientRequestId: crypto.randomUUID() });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "WORKER_BUSY" } });

    await app.server.stop(true);
    apps.pop();
    expect(stopped).toBe(true);
  });
});
