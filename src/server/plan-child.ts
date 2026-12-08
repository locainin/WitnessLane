// Runs capture planning in a separate child process
// Validates and bounds the request received on standard input
// Returns the selected source plan or a structured error

import { z } from "zod";
import { planSource } from "../../tools/standalone/plan";

const requestSchema = z.strictObject({ source: z.string().max(65536), runId: z.string().uuid(),
  inspectionId: z.string().uuid(), selection: z.string().min(1).max(128).optional(), targetEnv: z.unknown().optional(),
  captureOptions: z.unknown().optional() });
const chunks: Uint8Array[] = [];
let size = 0;
for await (const chunk of Bun.stdin.stream()) {
  size += chunk.byteLength;
  if (size > 6 * 65536 + 24 * 1024) throw new Error("Input limit exceeded");
  chunks.push(chunk);
}
const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
const request = requestSchema.parse(input);
await Bun.write(Bun.stdout, JSON.stringify(await planSource({ source: request.source, runId: request.runId,
  inspectionId: request.inspectionId, targetEnv: request.targetEnv, captureOptions: request.captureOptions,
  ...(request.selection ? { selection: request.selection } : {}) })));
