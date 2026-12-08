// Describes unresolved provider calls as diagnostic evidence only

import { z } from "zod";
import profile from "../../../tools/capture/llvm-observer/process-provider-effects.json" with { type: "json" };

export const PROCESS_PROVIDER_PROFILE_SHA256 = "91554227a6a9fd58770539585fc738aebba06848036fc82331efdbe65ce330c2";
const previousSha256 = "3844d546c8e03761821fcce9b0d5f4ac9e607a0b7bdc0246d59a273e73ee973f";

// Preserve the exact five contracts accepted by recordings from the previous profile
const legacySha256 = "6ace131ef3e0149b6df39fa7d2857ec7749c1c5aa9a113a972b293e54daf2d8b";
const legacyProvider = { class: "glibc", buildId: "6961407ef2e7877eabf5ed8c5a39aea9de7194c1",
  objectSha256: "5884f2c5fdfcfca450fe536c1fba8c36d89d84fb0f851522078343b402bbccd9" };
const legacySymbols = [
  { name: "free", abi: "sysv-amd64", symbolVersion: "GLIBC_2.2.5", effect: "none", provider: legacyProvider,
    arguments: ["data-pointer"], returns: "void", callbacks: [] },
  { name: "getenv", abi: "sysv-amd64", symbolVersion: "GLIBC_2.2.5", effect: "none", provider: legacyProvider,
    arguments: ["data-pointer"], returns: "data-pointer", callbacks: [] },
  { name: "malloc", abi: "sysv-amd64", symbolVersion: "GLIBC_2.2.5", effect: "none", provider: legacyProvider,
    arguments: ["scalar64"], returns: "data-pointer", callbacks: [] },
  { name: "pthread_create", abi: "sysv-amd64", symbolVersion: "GLIBC_2.34", effect: "none", provider: legacyProvider,
    arguments: ["data-pointer", "data-pointer", "callback-pointer", "data-pointer"], returns: "scalar32",
    callbacks: [{ argument: 2, dispatch: "direct", abi: "sysv-amd64", arguments: ["data-pointer"], returns: "data-pointer" }] },
  { name: "pthread_join", abi: "sysv-amd64", symbolVersion: "GLIBC_2.34", effect: "none", provider: legacyProvider,
    arguments: ["scalar64", "data-pointer"], returns: "scalar32", callbacks: [] },
];

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const summaryDigest = z.enum([PROCESS_PROVIDER_PROFILE_SHA256, previousSha256, legacySha256]);
const symbol = z.string().min(1).max(512).regex(/^[A-Za-z0-9_.$]+$/);
const dataRole = z.enum(["scalar32", "scalar64", "data-pointer", "return-derived-pointer"]);
const argumentRole = z.union([dataRole, z.literal("callback-pointer")]);
const returnRole = z.union([dataRole, z.literal("void"), z.literal("unknown")]);
const callback = z.strictObject({ argument: z.number().int().min(0).max(255), dispatch: z.literal("direct"),
  abi: z.literal("sysv-amd64"), arguments: z.array(dataRole).max(255),
  returns: z.union([dataRole, z.literal("void")]), targets: z.array(z.string().min(1).max(512)).min(1).max(4096) });

export const ProcessProviderObligationSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]), siteId: z.string().regex(/^provider-(c|rust)-[1-9][0-9]*$/), language: z.enum(["c", "rust"]),
  sourceSha256: digest, summarySha256: summaryDigest, inventorySha256: z.null(),
  callKind: z.literal("direct"), symbol, abi: z.literal("sysv-amd64"),
  symbolVersion: z.string().regex(/^GLIBC_[0-9.]+$/).max(64), effect: z.enum(["none", "terminate"]),
  provider: z.strictObject({ class: z.literal("glibc"), buildId: z.string().regex(/^[a-f0-9]{32,128}$/)
    .refine((value) => value.length % 2 === 0), objectSha256: digest }),
  arguments: z.array(argumentRole).max(255), returns: returnRole, callbacks: z.array(callback).max(16),
  functionName: z.string().min(1).max(512), locationSource: z.literal("compiled-unit").nullable(),
  line: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  column: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).superRefine((obligation, context) => {
  if ((obligation.version === 1 && obligation.language !== "c") ||
      !obligation.siteId.startsWith(`provider-${obligation.language}-`)) {
    context.addIssue({ code: "custom", message: "Invalid provider unit identity" });
  }
  // The reviewed profile supplies roles and identity; it does not prove the linked provider
  const entries = obligation.summarySha256 === legacySha256 ? legacySymbols : profile.symbols;
  const expected = entries.find(({ name }) => name === obligation.symbol);
  const callbacksMatch = expected && obligation.callbacks.length === expected.callbacks.length &&
    obligation.callbacks.every((entry, index) => {
      const reference = expected.callbacks[index];
      return reference && entry.argument === reference.argument && entry.dispatch === reference.dispatch &&
        entry.abi === reference.abi && entry.returns === reference.returns &&
        JSON.stringify(entry.arguments) === JSON.stringify(reference.arguments);
    });
  if (!expected || obligation.abi !== expected.abi || obligation.symbolVersion !== expected.symbolVersion ||
      obligation.effect !== expected.effect || obligation.provider.class !== expected.provider.class ||
      obligation.provider.buildId !== expected.provider.buildId || obligation.provider.objectSha256 !== expected.provider.objectSha256 ||
      JSON.stringify(obligation.arguments) !== JSON.stringify(expected.arguments) || obligation.returns !== expected.returns ||
      !callbacksMatch) {
    context.addIssue({ code: "custom", message: "Provider obligation does not match the reviewed profile" });
  }
  for (const entry of obligation.callbacks) {
    if (new Set(entry.targets).size !== entry.targets.length) {
      context.addIssue({ code: "custom", message: "Duplicate callback target" });
    }
  }
});

const legacyEvidence = z.strictObject({ summarySha256: summaryDigest,
  count: z.number().int().min(0).max(4096), obligations: z.array(ProcessProviderObligationSchema).max(4096),
}).superRefine((evidence, context) => {
  const source = evidence.obligations[0]?.sourceSha256;
  if (evidence.count !== evidence.obligations.length || evidence.obligations.some((obligation, index) =>
    obligation.version !== 1 || obligation.siteId !== `provider-c-${index + 1}` || obligation.summarySha256 !== evidence.summarySha256 ||
    obligation.sourceSha256 !== source)) {
    context.addIssue({ code: "custom", message: "Invalid process provider receipt" });
  }
});

export const ProcessPeerObligationSchema = z.strictObject({ version: z.literal(1),
  siteId: z.string().regex(/^peer-(c|rust)-[1-9][0-9]*$/), fromLanguage: z.enum(["c", "rust"]),
  toLanguage: z.enum(["c", "rust"]), symbol, abi: z.literal("sysv-amd64"),
  arguments: z.array(z.enum(["i32", "i64", "pointer"])).max(255),
  returns: z.enum(["void", "i32", "i64", "pointer"]), fromFunction: z.string().min(1).max(512),
  kind: z.enum(["direct", "callback"]), instructionIndex: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  callbackArgument: z.number().int().min(0).max(255).optional(),
}).superRefine((peer, context) => {
  if (peer.fromLanguage === peer.toLanguage || !peer.siteId.startsWith(`peer-${peer.fromLanguage}-`) ||
      (peer.kind === "callback") !== (peer.callbackArgument !== undefined)) {
    context.addIssue({ code: "custom", message: "Invalid peer binding" });
  }
});

const mixedUnit = z.strictObject({ language: z.enum(["c", "rust"]), sourceSha256: digest, irSha256: digest,
  compilerSha256: digest, driverSha256: digest.optional(), count: z.number().int().min(0).max(4096), obligationsSha256: digest,
  peerCount: z.number().int().min(0).max(4096).optional(), peerObligationsSha256: digest.optional() });
const mixedEvidence = z.strictObject({ version: z.literal(2), summarySha256: z.enum([PROCESS_PROVIDER_PROFILE_SHA256, previousSha256]),
  units: z.tuple([mixedUnit, mixedUnit]), count: z.number().int().min(0).max(4096),
  obligations: z.array(ProcessProviderObligationSchema).max(4096),
  peerObligations: z.array(ProcessPeerObligationSchema).max(4096).optional() }).superRefine((evidence, context) => {
  const [c, rust] = evidence.units;
  const units = [c, rust];
  if (c.language !== "c" || c.driverSha256 !== undefined || rust.language !== "rust" || c.count + rust.count !== evidence.count ||
      evidence.count !== evidence.obligations.length || (!evidence.count && !evidence.peerObligations?.length) ||
      (evidence.peerObligations === undefined) !== units.every((unit) => unit.peerCount === undefined && unit.peerObligationsSha256 === undefined) ||
      (evidence.peerObligations !== undefined && units.some((unit) => unit.peerCount === undefined || unit.peerObligationsSha256 === undefined))) {
    context.addIssue({ code: "custom", message: "Invalid mixed provider receipt" });
    return;
  }
  let offset = 0;
  let peerOffset = 0;
  for (const unit of units) {
    const entries = evidence.obligations.slice(offset, offset + unit.count);
    if (entries.some((entry, index) => entry.version !== 2 || entry.language !== unit.language ||
        entry.siteId !== `provider-${unit.language}-${index + 1}` || entry.sourceSha256 !== unit.sourceSha256 ||
        entry.summarySha256 !== evidence.summarySha256)) {
      context.addIssue({ code: "custom", message: "Invalid mixed provider unit" });
    }
    offset += unit.count;
    const peerCount = unit.peerCount ?? 0;
    const peers = evidence.peerObligations?.slice(peerOffset, peerOffset + peerCount) ?? [];
    if (peers.length !== peerCount || peers.some((peer, index) => peer.fromLanguage !== unit.language ||
        peer.siteId !== `peer-${unit.language}-${index + 1}`)) {
      context.addIssue({ code: "custom", message: "Invalid mixed peer unit" });
    }
    peerOffset += peerCount;
  }
  if (peerOffset !== (evidence.peerObligations?.length ?? 0)) context.addIssue({ code: "custom", message: "Invalid peer count" });
});

export const ProcessProviderEvidenceSchema = z.union([legacyEvidence, mixedEvidence]);
