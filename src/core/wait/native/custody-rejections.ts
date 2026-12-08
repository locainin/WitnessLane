// Describes bounded mutex custody failures without changing wait qualification

import { z } from "zod";
import type { MutexCustodyFailure } from "../../mutex/native/custody";
import { decimal } from "../../journal/records";

const maxMutexes = 8;
const positive = decimal.refine((value) => value !== "0");
const site = z.string().regex(/^[a-z0-9-]{1,63}$/);
const mutex = z.strictObject({ pid: z.number().int().positive().safe(), lockId: positive, address: positive,
  site, reason: z.enum(["missing-custody-proof", "operation-mismatch", "destruction-failed"]), reasonSite: site });
export const WaitCustodyRejectionSchema = z.strictObject({ mutexes: z.array(mutex).min(1).max(maxMutexes),
  omitted: z.number().int().nonnegative().max(2_097_152) }).refine(({ mutexes, omitted }) => !omitted || mutexes.length === maxMutexes);
export type WaitCustodyRejection = z.infer<typeof WaitCustodyRejectionSchema>;

export function waitCustodyRejection(cycles: readonly { edges: readonly { pid: number; lockId: string; address: string; modeSite: string; mode?: string }[] }[],
  unqualified: ReadonlyMap<string, MutexCustodyFailure>): WaitCustodyRejection | undefined {
  const locks = new Map<string, WaitCustodyRejection["mutexes"][number]>();
  for (const { edges } of cycles) {
    for (const edge of edges) {
      if (edge.mode === "thread-join" || edge.lockId === "0") continue;
      const key = `${edge.pid}:${edge.lockId}`;
      const failure = unqualified.get(key);
      if (failure) locks.set(key, { pid: edge.pid, lockId: edge.lockId, address: edge.address, site: edge.modeSite,
        reason: failure.reason, reasonSite: failure.site });
    }
  }
  const mutexes = [...locks.values()].sort((a, b) => a.pid !== b.pid ? a.pid - b.pid :
    BigInt(a.lockId) < BigInt(b.lockId) ? -1 : BigInt(a.lockId) > BigInt(b.lockId) ? 1 : 0);
  if (!mutexes.length) return undefined;
  return { mutexes: mutexes.slice(0, maxMutexes), omitted: Math.max(0, mutexes.length - maxMutexes) };
}
