// Retains a path-free observation without asserting launch authority

import { z } from "zod";
import { LaunchObjectsSchema, LaunchRunIdSchema } from "./expected-launch";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const LaunchReceiptV2Schema = z.strictObject({ version: z.literal(2), runId: LaunchRunIdSchema,
  pid: z.string().regex(/^[1-9][0-9]{0,19}$/), executableSha256: digest, objects: LaunchObjectsSchema,
  channelSha256: digest, vdso: z.strictObject({ sha256: digest, kernel: z.string().regex(/^[A-Za-z0-9._+-]{1,256}$/) }),
  complete: z.literal(false) });
export type LaunchReceiptV2 = z.infer<typeof LaunchReceiptV2Schema>;
