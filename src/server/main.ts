// Starts the local WitnessLane HTTP server
// Connects inspection, capture and worker readiness services
// Validates startup settings before accepting requests

import { randomBytes } from "node:crypto";
import type { CaptureWorker } from "../core/capture";
import { createRoutes, maxRequestBytes, securityHeaders } from "./routes";
import { createCaptureWorker } from "./worker/capture/run";
import type { WorkerControl } from "./worker/control";

function configuredPort(option: number | undefined, environment: string | undefined): number {
  const value = option ?? environment ?? "7331";
  const port = Number(value);
  if ((typeof value === "string" && !/^\d+$/.test(value)) || !Number.isInteger(port) || port < (option === undefined ? 1 : 0) || port > 65535) {
    throw new Error("PORT must be an integer from 1 to 65535");
  }
  return port;
}

export function startServer(options: { port?: number; token?: string; parserChildUrl?: URL; parseTimeoutMs?: number; snapshotTtlMs?: number; captureWorker?: CaptureWorker; workerControl?: WorkerControl } = {}) {
  const token = options.token ?? randomBytes(32).toString("base64url");
  const route = createRoutes(token, {
    parserChildUrl: options.parserChildUrl ?? new URL("./parser-child.ts", import.meta.url),
    parseTimeoutMs: options.parseTimeoutMs ?? 2000,
    snapshotTtlMs: options.snapshotTtlMs ?? 10 * 60 * 1000,
    captureWorker: options.captureWorker ?? createCaptureWorker(),
    ...(options.workerControl ? { workerControl: options.workerControl } : {}),
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: configuredPort(options.port, process.env["PORT"]),
    development: false,
    // Let the route report its smaller streaming limit before Bun's outer cap
    maxRequestBodySize: maxRequestBytes + 8192,
    fetch: (request, currentServer) => route.fetch(request, currentServer.port!),
    error: () => new Response("Request failed", { status: 500, headers: securityHeaders }),
  });
  const stop = server.stop.bind(server);
  // Closing the server also terminates and reaps an active parser
  server.stop = async (closeActiveConnections) => {
    const results = await Promise.allSettled([route.stop(), stop(closeActiveConnections)]);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (rejected) throw rejected.reason;
  };
  return { server, token };
}

if (import.meta.main) {
  const { server, token } = startServer();
  let stopping = false;
  const shutdown = (exitCode: number) => {
    if (stopping) return;
    stopping = true;
    // Reap an active parser before the command-line server exits
    void server.stop(true).then(() => process.exit(exitCode), () => process.exit(1));
  };
  process.on("SIGINT", () => shutdown(130));
  process.on("SIGTERM", () => shutdown(143));
  console.log(`http://127.0.0.1:${server.port}/#token=${token}`);
}
