// Joins independently checked provider rows from the two compiled units

import { createHash } from "node:crypto";
import { z } from "zod";
import { PROCESS_PROVIDER_PROFILE_SHA256, ProcessPeerObligationSchema, ProcessProviderEvidenceSchema, ProcessProviderObligationSchema } from "../../../src/core/capture/process-provider-obligation";
import { canonicalJson } from "../../../src/core/trace";
import type { Language } from "../generic/model";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const MixedUnitIdentitySchema = z.strictObject({ sourceSha256: digest, irSha256: digest, compilerSha256: digest,
  driverSha256: digest.optional() });
export const MixedPeerIdentitySchema = MixedUnitIdentitySchema.extend({ peer: MixedUnitIdentitySchema });
export type MixedUnitIdentity = z.infer<typeof MixedUnitIdentitySchema>;
const summarySchema = z.strictObject({ version: z.literal(2), summarySha256: z.literal(PROCESS_PROVIDER_PROFILE_SHA256),
  obligations: z.number().int().min(0).max(4096), cObligations: z.number().int().min(0).max(4096),
  rustObligations: z.number().int().min(0).max(4096), cObligationsSha256: digest, rustObligationsSha256: digest,
  cPeerObligations: z.number().int().min(0).max(4096).optional(), rustPeerObligations: z.number().int().min(0).max(4096).optional(),
  cPeerObligationsSha256: digest.optional(), rustPeerObligationsSha256: digest.optional() }).refine((value) => {
    const fields = [value.cPeerObligations, value.rustPeerObligations, value.cPeerObligationsSha256, value.rustPeerObligationsSha256];
    return fields.every((field) => field === undefined) || fields.every((field) => field !== undefined);
  });
const incompleteSchema = z.strictObject({ version: z.literal(2), summarySha256: z.literal(PROCESS_PROVIDER_PROFILE_SHA256),
  reason: z.string().min(1).max(512) });
const rowPrefix = "WL_PROCESS_PROVIDER_OBLIGATION ";
const peerPrefix = "WL_PROCESS_PEER_OBLIGATION ";
const summaryPrefix = "WL_PROCESS_PROVIDER_SUMMARY ";
const incompletePrefix = "WL_PROCESS_PROVIDER_INCOMPLETE ";

interface UnitOutput {
  language: Language;
  text: string;
  identity: z.infer<typeof MixedPeerIdentitySchema>;
}

function unit(output: UnitOutput) {
  const verifiedIdentity = MixedPeerIdentitySchema.parse(output.identity);
  if (Buffer.byteLength(output.text) > 2_097_152 || !output.text.endsWith("\n")) throw new Error("Incomplete mixed provider inventory");
  const rows: z.infer<typeof ProcessProviderObligationSchema>[] = [];
  const peers: z.infer<typeof ProcessPeerObligationSchema>[] = [];
  let encoded = "";
  let encodedPeers = "";
  let remaining = "";
  let closed = false;
  let peerRowsStarted = false;
  let boundaries = false;
  let summary: z.infer<typeof summarySchema> | undefined;
  let incomplete: z.infer<typeof incompleteSchema> | undefined;
  for (const line of output.text.split("\n").slice(0, -1)) {
    if (summary || incomplete) throw new Error("Mixed provider summary must be last");
    if (line.startsWith(rowPrefix)) {
      if (closed || peerRowsStarted || rows.length >= 4096) throw new Error("Invalid mixed provider rows");
      const value = line.slice(rowPrefix.length);
      const parsed: unknown = JSON.parse(value);
      if (canonicalJson(parsed) !== value) throw new Error("Invalid mixed provider encoding");
      const row = ProcessProviderObligationSchema.parse(parsed);
      if (row.version !== 2 || row.language !== output.language || row.siteId !== `provider-${output.language}-${rows.length + 1}` ||
          row.sourceSha256 !== verifiedIdentity.sourceSha256 || row.summarySha256 !== PROCESS_PROVIDER_PROFILE_SHA256) {
        throw new Error("Invalid mixed provider identity");
      }
      rows.push(row);
      encoded += line + "\n";
      continue;
    }
    if (line.startsWith(peerPrefix)) {
      if (closed || peers.length >= 4096) throw new Error("Invalid mixed peer rows");
      peerRowsStarted = true;
      const value = line.slice(peerPrefix.length);
      const parsed: unknown = JSON.parse(value);
      if (canonicalJson(parsed) !== value) throw new Error("Invalid mixed peer encoding");
      const peer = ProcessPeerObligationSchema.parse(parsed);
      if (peer.fromLanguage !== output.language || peer.siteId !== `peer-${output.language}-${peers.length + 1}`) {
        throw new Error("Invalid mixed peer identity");
      }
      peers.push(peer);
      encodedPeers += line + "\n";
      continue;
    }
    if (line.trim()) closed = true;
    if (line === 'WL_PROCESS_PROVIDER_BOUNDARIES {"version":1}') {
      if (boundaries) throw new Error("Duplicate mixed boundary receipt");
      boundaries = true;
    } else if (line.startsWith(summaryPrefix)) {
      const value = line.slice(summaryPrefix.length);
      const parsed: unknown = JSON.parse(value);
      if (JSON.stringify(parsed) !== value) throw new Error("Invalid mixed provider summary encoding");
      summary = summarySchema.parse(parsed);
      if (summary.obligations !== rows.length) throw new Error("Mixed provider row count differs");
    } else if (line.startsWith(incompletePrefix)) {
      if (boundaries || rows.length > 0 || peers.length > 0) throw new Error("Invalid mixed provider incomplete marker");
      const value = line.slice(incompletePrefix.length);
      const parsed: unknown = JSON.parse(value);
      if (canonicalJson(parsed) !== value) throw new Error("Invalid mixed provider incomplete encoding");
      incomplete = incompleteSchema.parse(parsed);
    } else if (line.startsWith("WL_PROCESS_PROVIDER_") || line.startsWith("WL_PROCESS_PEER_") || line.startsWith("WL_PROCESS_BOUNDARY_PROFILE")) {
      throw new Error("Invalid mixed provider marker");
    } else remaining += line + "\n";
  }
  if (!summary && !incomplete) throw new Error("Mixed provider summary is missing");
  return { language: output.language, identity: verifiedIdentity, rows, peers, summary, incomplete, boundaries, text: remaining,
    rowsSha256: createHash("sha256").update(encoded).digest("hex"),
    peersSha256: createHash("sha256").update(encodedPeers).digest("hex") };
}

// Matching peer claims guard the merge; empty lists are not a process proof
export function mixedProcessProviders(outputs: readonly UnitOutput[], sources: Record<Language, string>) {
  if (outputs.length !== 2 || outputs[0]?.language !== "c" || outputs[1]?.language !== "rust") {
    throw new Error("Mixed provider units are incomplete or out of order");
  }
  const parsed = outputs.map(unit);
  const c = parsed.find(({ language }) => language === "c");
  const rust = parsed.find(({ language }) => language === "rust");
  if (!c || !rust) throw new Error("Mixed provider units are incomplete");
  const same = (left: z.infer<typeof MixedUnitIdentitySchema>, right: z.infer<typeof MixedUnitIdentitySchema>) =>
    left.sourceSha256 === right.sourceSha256 && left.irSha256 === right.irSha256 &&
    left.compilerSha256 === right.compilerSha256 && left.driverSha256 === right.driverSha256;
  if (c.identity.sourceSha256 !== sources.c || rust.identity.sourceSha256 !== sources.rust ||
      !same(c.identity.peer, rust.identity) || !same(rust.identity.peer, c.identity)) {
    throw new Error("Mixed provider source or unit identity differs");
  }
  if (c.incomplete || rust.incomplete) {
    if (!c.incomplete || !rust.incomplete || c.incomplete.reason !== rust.incomplete.reason ||
        c.rows.length || rust.rows.length || c.peers.length || rust.peers.length) {
      throw new Error("Mixed provider peer summaries differ");
    }
    return { outputs: [{ language: c.language, text: c.text }, { language: rust.language, text: rust.text }], evidence: undefined };
  }
  const summaries = [c.summary!, rust.summary!];
  if (summaries.some((summary) => summary.cObligations !== c.rows.length || summary.rustObligations !== rust.rows.length ||
      summary.cObligationsSha256 !== c.rowsSha256 || summary.rustObligationsSha256 !== rust.rowsSha256 ||
      (summary.cPeerObligations !== undefined && (summary.cPeerObligations !== c.peers.length || summary.rustPeerObligations !== rust.peers.length ||
        summary.cPeerObligationsSha256 !== c.peersSha256 || summary.rustPeerObligationsSha256 !== rust.peersSha256))) ||
      (c.summary!.cPeerObligations === undefined) !== (rust.summary!.cPeerObligations === undefined) ||
      (c.summary!.cPeerObligations === undefined && (c.peers.length || rust.peers.length)) ||
      c.rows.length + rust.rows.length > 4096 || c.peers.length + rust.peers.length > 4096) {
    throw new Error("Mixed provider peer summaries differ");
  }
  const count = c.rows.length + rust.rows.length;
  const hasPeers = c.summary!.cPeerObligations !== undefined;
  const evidence = count || c.peers.length || rust.peers.length ? ProcessProviderEvidenceSchema.parse({ version: 2, summarySha256: PROCESS_PROVIDER_PROFILE_SHA256,
    units: [c, rust].map(({ language, identity: id, rows, rowsSha256, peers, peersSha256 }) => ({ language, sourceSha256: id.sourceSha256,
      irSha256: id.irSha256, compilerSha256: id.compilerSha256, ...(id.driverSha256 ? { driverSha256: id.driverSha256 } : {}),
      count: rows.length, obligationsSha256: rowsSha256, ...(hasPeers ? { peerCount: peers.length, peerObligationsSha256: peersSha256 } : {}) })),
    count, obligations: [...c.rows, ...rust.rows], ...(hasPeers ? { peerObligations: [...c.peers, ...rust.peers] } : {}) }) : undefined;
  if ((c.boundaries || rust.boundaries) && (!hasPeers || evidence)) throw new Error("Unresolved mixed boundary receipt");
  // A single marker or a legacy empty summary cannot establish paired coverage
  const profile = c.boundaries && rust.boundaries ? 'WL_PROCESS_BOUNDARY_PROFILE {"version":1}\n' : "";
  return { outputs: [c, rust].map(({ language, text }) => ({ language, text: text + profile })), evidence };
}
