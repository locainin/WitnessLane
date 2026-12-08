// Describes expected launch objects without retaining private staging paths

import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const LaunchRunIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const object = z.strictObject({ role: z.enum(["auditor", "executable", "interpreter", "shared"]), sha256: digest, required: z.boolean() });
export const LaunchObjectsSchema = z.array(object).min(1).max(64).superRefine((objects, context) => {
  const executable = objects.filter(({ role }) => role === "executable");
  if (executable.length !== 1 || !executable[0]?.required || objects.filter(({ role }) => role === "interpreter").length > 1 ||
      objects.filter(({ role }) => role === "auditor").length > 1 || objects.some((item, index) => {
        if (index === 0) return false;
        const previous = objects[index - 1]!;
        return previous.role > item.role || (previous.role === item.role && previous.sha256 >= item.sha256);
      })) context.addIssue({ code: "custom", message: "Ambiguous expected launch objects" });
});
export const ExpectedLaunchSchema = z.strictObject({ version: z.literal(2), runId: LaunchRunIdSchema,
  planSha256: digest, objects: LaunchObjectsSchema, complete: z.literal(false) });
