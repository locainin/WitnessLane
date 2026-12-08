// Defines isolated worker health and repair responses
// Validates worker generation and lifecycle states
// Shared by the local service and browser controls

import { z } from "zod";

export const WorkerGenerationSchema = z.string().regex(/^[a-f0-9]{64}$/);
const WorkerIssueSchema = z.strictObject({
  code: z.enum(["WORKER_MISSING", "KVM_UNAVAILABLE", "TOOL_MISSING", "PROTOCOL_INCOMPATIBLE", "SOURCE_CHANGED",
    "IMAGE_MISMATCH", "KERNEL_MISMATCH", "CAPACITY_BUSY", "CAPACITY_UNAVAILABLE", "STORAGE_LIMIT", "SELF_TEST_FAILED", "REPAIR_FAILED"]),
  message: z.string().min(1).max(512),
});
export const WorkerRepairSchema = z.strictObject({
  id: z.string().uuid(),
  phase: z.enum(["queued", "building", "verifying", "testing", "stopping", "activating", "ready", "failed", "canceled"]),
  generation: WorkerGenerationSchema.nullable(),
  error: WorkerIssueSchema.nullable(),
});
export const WorkerHealthSchema = z.strictObject({
  state: z.enum(["unknown", "checking", "ready", "missing", "incompatible", "changed", "busy", "repairing", "unavailable"]),
  generation: WorkerGenerationSchema.nullable(),
  issues: z.array(WorkerIssueSchema).max(16),
  canRepair: z.boolean(),
  activeRepair: WorkerRepairSchema.nullable().optional(),
  profiles: z.array(z.enum(["observe", "observe-tsan"])).max(2).optional(),
  languages: z.array(z.enum(["c", "rust"])).max(2).optional(),
});

export type WorkerIssue = z.infer<typeof WorkerIssueSchema>;
export type WorkerHealth = z.infer<typeof WorkerHealthSchema>;
export type WorkerRepair = z.infer<typeof WorkerRepairSchema>;
