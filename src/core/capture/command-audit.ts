// Defines the retained compiler and target command audit
// Bounds command data included with a recording
// Checks that the audit belongs to the recorded run

import { z } from "zod";
import { utf8ByteLength } from "../trace/primitives";

const argument = z.string().min(1).max(2048).refine((value) => utf8ByteLength(value) <= 2048);
export const CommandAuditSchema = z.strictObject({
  scope: z.literal("directly-supervised"),
  runId: z.string().min(1).max(128),
  commands: z.array(z.strictObject({ phase: z.enum(["build", "record"]), argv: z.array(argument).min(1) })).min(1),
}).refine((audit) => utf8ByteLength(JSON.stringify(audit)) <= 65536);
export type CommandAudit = z.infer<typeof CommandAuditSchema>;

export function auditMatchesRun(value: { runId: string; commandAudit?: { runId: string } | undefined }): boolean {
  return value.commandAudit === undefined || value.commandAudit.runId === value.runId;
}
