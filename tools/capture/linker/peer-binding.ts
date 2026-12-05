// Verifies direct peer calls against an audited LLD map and ELF bytes
// The result still needs compiler-to-object provenance and launch attestation

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { ProcessPeerObligationSchema } from "../../../src/core/capture/process-provider-obligation";
import { PeerElf } from "./peer-elf";

interface LinkAudit {
  readonly map: string;
  readonly mapSha256: string;
  readonly outputSha256: string;
  readonly archiveSha256: string;
  readonly linkerSha256: string;
  readonly wrapperSha256: string;
  readonly linkerVersionSha256?: string | null;
  readonly inputs: readonly { readonly path: string; readonly sha256: string }[];
}
interface ObjectBytes { readonly path: string; readonly bytes: Uint8Array }
type Objects = Readonly<Record<"c" | "rust", ObjectBytes>>;
interface PeerGroup {
  readonly fromLanguage: "c" | "rust";
  readonly toLanguage: "c" | "rust";
  readonly fromFunction: string;
  readonly symbol: string;
  readonly abi: "sysv-amd64";
  readonly arguments: readonly ("i32" | "i64" | "pointer")[];
  readonly returns: "void" | "i32" | "i64" | "pointer";
  readonly siteIds: readonly string[];
  readonly callerObjectSha256: string;
  readonly definitionObjectSha256: string;
  readonly definitionSection: number;
  readonly relocations: readonly { readonly offset: string;
    readonly kind: "pc32" | "plt32" | "gotpcrel" | "gotpcrelx" | "rex-gotpcrelx" }[];
  readonly relocationCount: number;
  readonly complete: true;
}
interface PeerProof {
  readonly version: 1;
  readonly outputSha256: string;
  readonly archiveSha256: string;
  readonly mapSha256: string;
  readonly linkerSha256: string;
  readonly wrapperSha256: string;
  readonly linkerVersionSha256: string | null;
  readonly inputs: readonly { readonly role: "c-object" | "rust-object" | "other"; readonly sha256: string }[];
  readonly groups: readonly PeerGroup[];
  readonly completeness: { readonly groupBindings: true; readonly siteCorrelation: false;
    readonly compilerObjectLineage: false; readonly launch: false; readonly callbacks: false };
}

function invalid(): never { throw new Error("Peer link binding is unresolved"); }
function digest(bytes: Uint8Array | string): string { return createHash("sha256").update(bytes).digest("hex"); }

// The first file in LLD's cross-reference entry is the selected definition
function mapBinding(map: string, name: string, owner: string, address: bigint, references: readonly string[], local: boolean): void {
  const marker = "\nCross Reference Table\n";
  const separator = map.indexOf(marker);
  if (separator < 0 || map.indexOf(marker, separator + marker.length) >= 0) invalid();
  const main = map.slice(0, separator).split("\n");
  let currentOwner = "";
  let selected = 0;
  for (const line of main) {
    const row = /^\s*([0-9a-f]+)\s+[0-9a-f]+\s+[0-9a-f]+\s+[0-9]+\s+(.+?)\s*$/i.exec(line);
    if (!row) continue;
    const item = row[2]!;
    const input = /^(.+):\([^\n]*\)$/.exec(item);
    if (input) currentOwner = input[1]!;
    else if (item.startsWith(".")) currentOwner = "";
    else if (item === name && currentOwner === owner && BigInt(`0x${row[1]}`) === address) selected++;
  }
  if (selected !== 1) invalid();
  const cross = map.slice(separator + marker.length).split("\n");
  let definition: string | undefined;
  const uses: string[] = [];
  let active = false;
  for (const line of cross) {
    const entry = /^(\S+)\s+(.+?)\s*$/.exec(line);
    if (entry) {
      active = entry[1] === name;
      if (active) {
        if (definition !== undefined) invalid();
        definition = entry[2];
      }
    } else if (active) {
      const reference = /^\s+(\S.*?)\s*$/.exec(line);
      if (reference) uses.push(reference[1]!);
    }
  }
  // LLD omits localized definitions from its cross-reference table
  if (definition === undefined) {
    if (!local) invalid();
  } else if (definition !== owner || references.some((reference) => !uses.includes(reference))) invalid();
}

// The objects must be present in the archive and every machine call must land at the selected definition
export function verifyPeerBindings(audit: LinkAudit, objects: Objects, image: Uint8Array,
                                   rawClaims: readonly unknown[]): PeerProof {
  const hash = /^[a-f0-9]{64}$/;
  const mapSize = Buffer.byteLength(audit.map);
  if (!hash.test(audit.archiveSha256) || !hash.test(audit.mapSha256) || !hash.test(audit.outputSha256) ||
      !hash.test(audit.linkerSha256) || !hash.test(audit.wrapperSha256) ||
      (audit.linkerVersionSha256 != null && !hash.test(audit.linkerVersionSha256)) ||
      !audit.inputs.length || audit.inputs.length > 4096 || audit.inputs.some((entry) => !hash.test(entry.sha256)) ||
      mapSize > 64 * 1024 * 1024 || image.buffer instanceof SharedArrayBuffer ||
      !rawClaims.length || rawClaims.length > 4096 || objects.c.path === objects.rust.path ||
      rawClaims.length * (mapSize + image.byteLength + objects.c.bytes.byteLength +
        objects.rust.bytes.byteLength) > 128 * 1024 * 1024 || digest(audit.map) !== audit.mapSha256 ||
      digest(image) !== audit.outputSha256) invalid();
  const parsed = rawClaims.map((claim) => ProcessPeerObligationSchema.parse(claim));
  if (new Set(parsed.map((claim) => claim.siteId)).size !== parsed.length ||
      new Set(parsed.map((claim) => JSON.stringify([claim.fromLanguage, claim.fromFunction, claim.instructionIndex]))).size !== parsed.length ||
      parsed.some((claim) => claim.kind !== "direct")) invalid();
  const elf = { c: new PeerElf(objects.c.bytes, "object"), rust: new PeerElf(objects.rust.bytes, "object") };
  const objectHashes = { c: digest(objects.c.bytes), rust: digest(objects.rust.bytes) };
  for (const language of ["c", "rust"] as const) {
    const object = objects[language];
    if (!isAbsolute(object.path) || object.bytes.buffer instanceof SharedArrayBuffer) invalid();
    const inputs = audit.inputs.filter((input) => input.path === object.path);
    if (inputs.length !== 1 || inputs[0]!.sha256 !== objectHashes[language]) invalid();
  }
  const final = new PeerElf(image, "image");
  const groups = new Map<string, typeof parsed>();
  for (const claim of parsed) {
    const key = JSON.stringify([claim.fromLanguage, claim.fromFunction, claim.symbol]);
    const group = groups.get(key);
    if (group) group.push(claim);
    else groups.set(key, [claim]);
  }
  const verified: PeerGroup[] = [];
  const references = new Map<string, { language: "c" | "rust"; symbol: string; count: number }>();
  for (const group of groups.values()) {
    const claim = group[0]!;
    if (group.some((entry) => entry.toLanguage !== claim.toLanguage || entry.abi !== claim.abi ||
        entry.returns !== claim.returns || JSON.stringify(entry.arguments) !== JSON.stringify(claim.arguments))) invalid();
    const callerObject = elf[claim.fromLanguage];
    const targetObject = elf[claim.toLanguage];
    const caller = callerObject.symbol(claim.fromFunction);
    const target = targetObject.symbol(claim.symbol);
    targetObject.executable(target);
    if (target.binding !== 1 || target.visibility === 1) invalid();
    const finalCaller = final.symbol(claim.fromFunction);
    const finalTarget = final.symbol(claim.symbol);
    final.executable(finalTarget);
    if (finalTarget.visibility === 1 || ![0, 1].includes(finalTarget.binding) || finalCaller.size !== caller.size) invalid();
    final.unversioned(claim.symbol, finalTarget);
    const relocations = callerObject.directRelocations(caller, claim.symbol);
    if (relocations.length !== group.length || relocations.some((offset) => final.directTarget(finalCaller, offset) !== finalTarget.value)) invalid();
    const referenceKey = JSON.stringify([claim.fromLanguage, claim.symbol]);
    const reference = references.get(referenceKey);
    if (reference) reference.count += relocations.length;
    else references.set(referenceKey, { language: claim.fromLanguage, symbol: claim.symbol, count: relocations.length });
    const orderedRelocations = [...relocations].sort((a, b) => a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : 0);
    if (orderedRelocations.some((item, index) => index > 0 && item.offset === orderedRelocations[index - 1]!.offset)) invalid();
    mapBinding(audit.map, claim.symbol, objects[claim.toLanguage].path, finalTarget.value,
      [objects[claim.fromLanguage].path], finalTarget.binding === 0);
    mapBinding(audit.map, claim.fromFunction, objects[claim.fromLanguage].path, finalCaller.value, [], finalCaller.binding === 0);
    verified.push({ fromLanguage: claim.fromLanguage, toLanguage: claim.toLanguage, fromFunction: claim.fromFunction,
      symbol: claim.symbol, abi: claim.abi, arguments: claim.arguments, returns: claim.returns,
      siteIds: group.map((entry) => entry.siteId).sort(), callerObjectSha256: objectHashes[claim.fromLanguage],
      definitionObjectSha256: objectHashes[claim.toLanguage], definitionSection: finalTarget.section,
      relocations: orderedRelocations.map((entry) => ({ offset: entry.offset.toString(16), kind: entry.type })),
      relocationCount: relocations.length, complete: true });
  }
  // Check for references that were not assigned to any claimed caller
  for (const reference of references.values()) {
    if (elf[reference.language].allocatedReferences(reference.symbol) !== reference.count) invalid();
  }
  verified.sort((a, b) => {
    const left = JSON.stringify([a.fromLanguage, a.fromFunction, a.symbol]);
    const right = JSON.stringify([b.fromLanguage, b.fromFunction, b.symbol]);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const inputs = audit.inputs.map(({ path, sha256 }) => ({
    role: path === objects.c.path ? "c-object" as const : path === objects.rust.path ? "rust-object" as const : "other" as const, sha256,
  }));
  return { version: 1, outputSha256: audit.outputSha256, archiveSha256: audit.archiveSha256, mapSha256: audit.mapSha256,
    linkerSha256: audit.linkerSha256, wrapperSha256: audit.wrapperSha256, linkerVersionSha256: audit.linkerVersionSha256 ?? null,
    inputs, groups: verified, completeness: { groupBindings: true, siteCorrelation: false,
      compilerObjectLineage: false, launch: false, callbacks: false } };
}
