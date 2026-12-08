// Retains a measured executable and interpreter without assigning platform trust

import { z } from "zod";
import { LaunchRunIdSchema } from "./expected-launch";
import { PROCESS_PROVIDER_PROFILE_SHA256 } from "../capture/process-provider-obligation";
import profile from "../../../tools/capture/llvm-observer/process-provider-effects.json" with { type: "json" };

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const interpreter = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("dynamic"), sha256: digest,
  buildId: z.string().regex(/^(?:[a-f0-9]{2}){4,64}$/), profileSha256: digest.nullable() }),
  z.strictObject({ kind: z.literal("static") })]);
export const PrelaunchIdentitySchema = z.strictObject({ version: z.literal(1), runId: LaunchRunIdSchema,
  executableSha256: digest, interpreter, complete: z.literal(false) }).superRefine((identity, context) => {
  const selected = identity.interpreter;
  if (selected.kind === "dynamic" && selected.profileSha256 !== null &&
      (selected.profileSha256 !== PROCESS_PROVIDER_PROFILE_SHA256 || selected.sha256 !== profile.interpreter.objectSha256 ||
        selected.buildId !== profile.interpreter.buildId)) context.addIssue({ code: "custom", message: "Invalid interpreter profile identity" });
});
export type PrelaunchIdentity = z.infer<typeof PrelaunchIdentitySchema>;

export function interpreterMatchesObjects(identity: PrelaunchIdentity,
  objects: readonly { role: string; sha256: string; required: boolean }[]): boolean {
  const selected = identity.interpreter;
  return selected.kind === "static" ? !objects.some(({ role }) => role === "interpreter") :
    objects.some((item) => item.role === "interpreter" && item.required && item.sha256 === selected.sha256);
}
