// Defines path-free peer link evidence without claiming per-site or launch proof

import { z } from "zod";
import type { ProcessPeerObligationSchema } from "../capture/process-provider-obligation";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const symbol = z.string().min(1).max(512).regex(/^[A-Za-z0-9_.$]+$/);
const language = z.enum(["c", "rust"]);
const relocation = z.strictObject({ offset: z.string().regex(/^(?:0|[1-9a-f][0-9a-f]{0,15})$/),
  kind: z.enum(["pc32", "plt32", "gotpcrel", "gotpcrelx", "rex-gotpcrelx"]) });
const group = z.strictObject({ fromLanguage: language, toLanguage: language, fromFunction: symbol, symbol,
  abi: z.literal("sysv-amd64"), arguments: z.array(z.enum(["i32", "i64", "pointer"])).max(255),
  returns: z.enum(["void", "i32", "i64", "pointer"]), siteIds: z.array(z.string().regex(/^peer-(c|rust)-[1-9][0-9]*$/)).min(1).max(4096),
  callerObjectSha256: digest, definitionObjectSha256: digest, definitionSection: z.number().int().min(1).max(65535),
  relocations: z.array(relocation).min(1).max(4096), relocationCount: z.number().int().min(1).max(4096), complete: z.literal(true) });

export const PeerLinkProofSchema = z.strictObject({ version: z.literal(1), linkerSha256: digest, wrapperSha256: digest,
  linkerVersionSha256: digest.nullable(), archiveSha256: digest, mapSha256: digest, outputSha256: digest,
  inputs: z.array(z.strictObject({ role: z.enum(["c-object", "rust-object", "other"]), sha256: digest })).min(2).max(4096),
  groups: z.array(group).min(1).max(4096), completeness: z.strictObject({ groupBindings: z.literal(true),
    siteCorrelation: z.literal(false), compilerObjectLineage: z.literal(false), launch: z.literal(false), callbacks: z.literal(false) }),
}).superRefine((proof, context) => {
  const c = proof.inputs.filter(({ role }) => role === "c-object");
  const rust = proof.inputs.filter(({ role }) => role === "rust-object");
  const seen = new Set<string>();
  let previous = "";
  const invalid = c.length !== 1 || rust.length !== 1 || proof.groups.some((item) => {
    const key = JSON.stringify([item.fromLanguage, item.fromFunction, item.symbol]);
    const object = item.fromLanguage === "c" ? c[0]?.sha256 : rust[0]?.sha256;
    const peer = item.toLanguage === "c" ? c[0]?.sha256 : rust[0]?.sha256;
    const wrong = key <= previous || item.fromLanguage === item.toLanguage || item.callerObjectSha256 !== object ||
      item.definitionObjectSha256 !== peer || item.relocationCount !== item.siteIds.length || item.relocationCount !== item.relocations.length ||
      item.siteIds.some((site, index) => !site.startsWith(`peer-${item.fromLanguage}-`) || seen.has(site) ||
        (index > 0 && item.siteIds[index - 1]! >= site)) ||
      item.relocations.some((entry, index) => {
        if (index === 0) return false;
        const previousOffset = item.relocations[index - 1]!.offset;
        return previousOffset.length > entry.offset.length || (previousOffset.length === entry.offset.length && previousOffset >= entry.offset);
      });
    previous = key;
    item.siteIds.forEach((site) => seen.add(site));
    return wrong;
  });
  if (invalid) context.addIssue({ code: "custom", message: "Ambiguous peer link proof" });
});
export type PeerLinkProof = z.infer<typeof PeerLinkProofSchema>;

// Match compiler claims to groups without assigning any claim to a machine offset
export function peerLinkProofMatchesClaims(proof: PeerLinkProof, claims: readonly z.infer<typeof ProcessPeerObligationSchema>[]): boolean {
  const direct = claims.filter(({ kind }) => kind === "direct");
  if (direct.length !== proof.groups.reduce((count, item) => count + item.siteIds.length, 0)) return false;
  const bySite = new Map(direct.map((claim) => [claim.siteId, claim]));
  if (bySite.size !== direct.length) return false;
  return proof.groups.every((item) => item.siteIds.every((site) => {
    const claim = bySite.get(site);
    return claim?.fromLanguage === item.fromLanguage && claim.toLanguage === item.toLanguage &&
      claim.fromFunction === item.fromFunction && claim.symbol === item.symbol && claim.abi === item.abi &&
      claim.returns === item.returns && JSON.stringify(claim.arguments) === JSON.stringify(item.arguments);
  }));
}
