// Checks producer consistency without treating the producer as an independent verifier

import { z } from "zod";
import { maxBuildEvidenceBytes, maxBuildEvidenceEntries } from "../capture/build-evidence";
import { canonicalJson, sha256, type TraceBundle } from "../trace";
import type { NativeRecordingBundle } from "./native";
import { recordedBuildCoversUnits } from "./build-receipt";
import { peerLinkProofMatchesClaims } from "./peer-link-proof";
import { ExpectedLaunchSchema } from "./expected-launch";
import { interpreterMatchesObjects } from "./prelaunch-identity";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const source = z.strictObject({ id: z.enum(["original", "submitted", "c-original", "c", "rust"]), sha256: digest });
const cInputs = z.strictObject({ source: digest, compiler: digest, invocation: digest, dependencies: digest, baseline: digest });
const observer = z.strictObject({ passSource: digest, bridgeSource: digest, plugin: digest, bridgeObject: digest,
  inventory: digest, receipt: digest });
export const BuildProofV2Schema = z.strictObject({
  manifest: z.strictObject({ version: z.literal(2), runId: z.string().min(1).max(128), sources: z.array(source).min(2).max(5),
    c: cInputs.nullable(), cPreflight: digest.nullable(), observer, launch: digest, expectedLaunch: digest.optional(), buildReceipt: digest,
    evidenceKind: z.enum(["compact", "portable"]).optional() }),
  container: z.strictObject({ sha256: digest, bytes: z.number().int().min(1).max(maxBuildEvidenceBytes),
    entries: z.number().int().min(1).max(maxBuildEvidenceEntries) }),
  expectedLaunch: ExpectedLaunchSchema.optional(),
}).superRefine(({ manifest, expectedLaunch }, context) => {
  const identities = [...(manifest.c ? Object.values(manifest.c) : []), ...(manifest.cPreflight ? [manifest.cPreflight] : []),
    ...Object.values(manifest.observer), manifest.launch, ...(manifest.expectedLaunch ? [manifest.expectedLaunch] : []), manifest.buildReceipt];
  if ((expectedLaunch === undefined) !== (manifest.expectedLaunch === undefined) || new Set(identities).size !== identities.length ||
      manifest.sources.some((item, index) => index > 0 && item.id <= manifest.sources[index - 1]!.id)) {
    context.addIssue({ code: "custom", message: "Ambiguous build proof identities" });
  }
});
export type BuildProofV2 = z.infer<typeof BuildProofV2Schema>;
export type SemanticConsistency = "consistent" | "inconsistent" | "unavailable";

export async function buildProofConsistency(trace: TraceBundle, evidence: NativeRecordingBundle): Promise<SemanticConsistency> {
  const proof = evidence.buildProofV2;
  if (!proof) return "unavailable";
  const { manifest, container } = proof;
  const retained = evidence.captureResources?.buildEvidence;
  const receipt = evidence.buildReceipt;
  const compiler = evidence.compilerObserver;
  const inventory = evidence.compilerInventory;
  if (!retained || retained.truncated || !receipt || receipt.version !== 2 ||
      !receipt.completeness.units || !receipt.completeness.auxiliaryUnits || !receipt.completeness.environment || !receipt.completeness.linkInputs ||
      !receipt.executableSha256 || receipt.executableSha256 !== evidence.binarySha256 ||
      !receipt.tools.opt || !receipt.tools.linker || !receipt.tools.linkerWrapper ||
      !receipt.toolVersions.clang || !receipt.toolVersions.opt || !receipt.toolVersions.linker ||
      receipt.tools.observerPlugin !== manifest.observer.plugin || receipt.tools.bridgeObject !== manifest.observer.bridgeObject ||
      !compiler || !inventory || manifest.runId !== trace.runId ||
      retained.sha256 !== container.sha256 || retained.bytes !== container.bytes || retained.entries !== container.entries ||
      retained.manifest !== await sha256(canonicalJson(manifest)) || receipt.sha256 !== manifest.buildReceipt ||
      await sha256(canonicalJson(compiler)) !== manifest.observer.receipt ||
      compiler.passSha256 !== manifest.observer.passSource || compiler.bridgeSha256 !== manifest.observer.bridgeSource ||
      await sha256(canonicalJson(inventory)) !== manifest.observer.inventory) return "inconsistent";
  if (proof.expectedLaunch && (proof.expectedLaunch.runId !== trace.runId || proof.expectedLaunch.planSha256 !== manifest.launch ||
      await sha256(canonicalJson(proof.expectedLaunch)) !== manifest.expectedLaunch ||
      proof.expectedLaunch.objects.find(({ role }) => role === "executable")?.sha256 !== receipt.executableSha256 ||
      !evidence.prelaunchIdentity || !interpreterMatchesObjects(evidence.prelaunchIdentity, proof.expectedLaunch.objects))) return "inconsistent";
  const sources = trace.sources.filter(({ id }) => ["original", "submitted", "c-original", "c", "rust"].includes(id))
    .map(({ id, sha256: hash }) => ({ id, sha256: hash })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (canonicalJson(sources) !== canonicalJson(manifest.sources) || !sources.some(({ id }) => id === "original")) return "inconsistent";
  const hasC = sources.some(({ id }) => id === "c");
  const hasRust = sources.some(({ id }) => id === "rust");
  if ((!hasC && !hasRust) || (hasRust && (!receipt.tools.rustc || !receipt.toolVersions.rustc ||
      (receipt.tools.rustDriver && !receipt.toolVersions.rustDriver)))) return "inconsistent";
  const languages: ("c" | "rust")[] = [...(hasC ? ["c" as const] : []), ...(hasRust ? ["rust" as const] : [])];
  if (!recordedBuildCoversUnits(receipt, languages)) return "inconsistent";
  const provider = inventory.processProviderEvidence;
  const peerClaims = provider && "version" in provider ? provider.peerObligations ?? [] : [];
  if (peerClaims.some(({ kind }) => kind === "direct") &&
      (!receipt.linkProof || !peerLinkProofMatchesClaims(receipt.linkProof, peerClaims))) return "inconsistent";
  if (hasC) {
    const preflight = evidence.cPreflight;
    const c = manifest.c;
    const comparison = preflight?.filenameComparison;
    if (!preflight || !c || !manifest.cPreflight || c.source !== preflight.sourceSha256 ||
        c.compiler !== preflight.compilerSha256 || c.compiler !== receipt.tools.clang || c.invocation !== preflight.invocationSha256 ||
        c.dependencies !== preflight.dependenciesSha256 || c.baseline !== preflight.baselineSha256 ||
        (comparison !== undefined && (comparison.originalSha256 !== comparison.logicalSha256 || !comparison.adapted ||
          comparison.adapted.originalSha256 !== comparison.adapted.logicalSha256)) ||
        await sha256(canonicalJson(preflight)) !== manifest.cPreflight) return "inconsistent";
  } else if (manifest.c || manifest.cPreflight || evidence.cPreflight) return "inconsistent";
  const profiles = inventory.processBoundaryProfilesV2 ?? [];
  if (profiles.length !== Number(hasC) + Number(hasRust) || (hasC && !profiles.includes("c")) ||
      (hasRust && !profiles.includes("rust"))) return "inconsistent";
  return "consistent";
}
