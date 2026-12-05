// Starts a single authorized linker audit in the private build workspace
// Verifies the transient audit output before it can enter a build receipt

import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chown, lstat, mkdtemp, open, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { digestCaptureFile, readCaptureBytes } from "../files";
import { readBoundedFile } from "../files";
import { inspectLinkerArchive } from "./archive";
import { verifyMapArchiveMembers } from "./members";
import { parseUnambiguousJson } from "../../../src/core/recording/input";

const fileLimit = 512 * 1024 * 1024;
const textLimit = 4 * 1024 * 1024;
const mapLimit = 64 * 1024 * 1024;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const manifestSchema = z.strictObject({ version: z.literal(1), linkerSha256: hash, wrapperSha256: hash, archiveSha256: hash,
  mapSha256: hash, outputSha256: hash,
  inputs: z.array(z.strictObject({ path: z.string().min(1).max(4096).refine(isAbsolute), sha256: hash })).min(1).max(4096) });
const argvSchema = z.array(z.string().min(1).max(32768)).min(2).max(4100);

function outputArgument(argv: readonly string[]): string | undefined {
  let result: string | undefined;
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index]!;
    let value: string | undefined;
    if (argument === "-o" || argument === "--output") value = argv[++index];
    else if (argument.startsWith("--output=")) value = argument.slice("--output=".length);
    else continue;
    if (!value || value === "-" || result !== undefined) return undefined;
    result = value;
  }
  return result;
}

export async function createLinkerAudit(work: string, wrapper: string, linker: string, guest: boolean) {
  if (!isAbsolute(work) || !isAbsolute(wrapper) || !isAbsolute(linker) || basename(linker) !== "ld.lld" ||
      await realpath(work) !== resolve(work)) {
    throw new Error("Invalid linker audit path");
  }
  const directory = await mkdtemp(join(work, "link-audit-"));
  if (guest) await chown(directory, 1000, 1000);
  const token = randomBytes(32).toString("hex");
  const authorization = join(directory, "authorization");
  await writeFile(authorization, token, { flag: "wx", mode: 0o600 });
  if (guest) await chown(authorization, 1000, 1000);
  const [linkerIdentity, wrapperIdentity] = await Promise.all([
    digestCaptureFile(linker, fileLimit), digestCaptureFile(wrapper, fileLimit),
  ]);
  const env = { WL_LINKER_AUDIT_LINKER: linker, WL_LINKER_AUDIT_SHA256: linkerIdentity.hash,
    WL_LINKER_AUDIT_DIR: directory, WL_LINKER_AUDIT_TOKEN: token };
  return { directory, env, read: (output: string) => readLinkerAudit({ work, directory, linker, wrapper,
    linkerSha256: linkerIdentity.hash, wrapperSha256: wrapperIdentity.hash, output }) };
}

interface ExistingLinkerAudit {
  readonly work: string;
  readonly directory: string;
  readonly linker: string;
  readonly wrapper: string;
  readonly linkerSha256: string;
  readonly wrapperSha256: string;
  readonly output: string;
}

// The expected identities must come from before the link, not its sidecar
export async function readLinkerAudit({ work, directory, linker, wrapper, linkerSha256, wrapperSha256, output }: ExistingLinkerAudit) {
  if (![work, directory, linker, wrapper, output].every(isAbsolute) || dirname(directory) !== work ||
      basename(linker) !== "ld.lld" || await realpath(work) !== resolve(work) ||
      await realpath(directory) !== resolve(directory) || !hash.safeParse(linkerSha256).success ||
      !hash.safeParse(wrapperSha256).success) throw new Error("Invalid linker audit path or identity");
  const [linkerIdentity, wrapperIdentity] = await Promise.all([
    digestCaptureFile(linker, fileLimit), digestCaptureFile(wrapper, fileLimit),
  ]);
  if (linkerIdentity.hash !== linkerSha256 || wrapperIdentity.hash !== wrapperSha256) {
    throw new Error("Linker audit tool changed");
  }
  if (!isAbsolute(output) || resolve(output) !== output) throw new Error("Invalid linker output path");
  const anchor = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const before = await anchor.stat({ bigint: true });
    const named = await lstat(directory, { bigint: true });
    const uid = process.geteuid?.();
    if (uid === undefined || !before.isDirectory() || (before.mode & 0o077n) !== 0n ||
        (before.uid !== BigInt(uid) && !(uid === 0 && before.uid === 1000n)) ||
        before.dev !== named.dev || before.ino !== named.ino) throw new Error("Invalid linker audit directory");
    // Keep all reads anchored to the directory checked above
    const pinned = `/proc/self/fd/${anchor.fd}`;
    let manifest: z.infer<typeof manifestSchema>;
    let argv: string[];
    try {
      manifest = manifestSchema.parse(parseUnambiguousJson(await readBoundedFile(join(pinned, "manifest.json"), textLimit)));
      argv = argvSchema.parse(parseUnambiguousJson(await readBoundedFile(join(pinned, "argv.json"), textLimit)));
    } catch { throw new Error("Linker audit output is invalid"); }
    // The producer's sidecar cannot supply the input identities by itself
    const archive = inspectLinkerArchive(await readCaptureBytes(join(pinned, "reproduce.tar"), fileLimit));
    const mapBytes = await readCaptureBytes(join(pinned, "link.map"), mapLimit);
    const mapSha256 = createHash("sha256").update(mapBytes).digest("hex");
    const image = await digestCaptureFile(output, fileLimit, true);
    const reproduction = /^--reproduce=\/proc\/self\/fd\/([1-9][0-9]*)\/reproduce\.tar$/.exec(argv.at(-1) ?? "");
    const recordedOutput = outputArgument(argv);
    if (argv[0] !== linker || !reproduction || argv.at(-2) !== "--cref" ||
      argv.at(-3) !== `--Map=/proc/self/fd/${reproduction[1]}/link.map` || !recordedOutput ||
      resolve(work, recordedOutput) !== output || manifest.mapSha256 !== mapSha256 || manifest.outputSha256 !== image.hash ||
      manifest.linkerSha256 !== linkerSha256 || manifest.wrapperSha256 !== wrapperSha256 ||
      manifest.archiveSha256 !== archive.sha256 || manifest.inputs.length !== archive.inputs.length ||
      manifest.inputs.some((input, index) => input.path !== archive.inputs[index]?.path || input.sha256 !== archive.inputs[index]?.sha256)) {
      throw new Error("Linker audit identity changed");
    }
    let map: string;
    try { map = new TextDecoder("utf-8", { fatal: true }).decode(mapBytes); }
    catch { throw new Error("Linker map is invalid"); }
    const crossReference = "\nCross Reference Table\n";
    const crossOffset = map.indexOf(crossReference);
    if (!/^\s*VMA\s+LMA\s+Size\s+Align\s+Out\s+In\s+Symbol\s*\n/.test(map) || crossOffset < 0 ||
        map.indexOf(crossReference, crossOffset + crossReference.length) >= 0) throw new Error("Linker map is invalid");
    if (!verifyMapArchiveMembers(map, work, archive.archives)) throw new Error("Linker archive member is invalid");
    const current = await lstat(directory, { bigint: true });
    const after = await anchor.stat({ bigint: true });
    if (before.dev !== current.dev || before.ino !== current.ino || before.uid !== current.uid ||
        before.mode !== current.mode || before.dev !== after.dev || before.ino !== after.ino ||
        before.uid !== after.uid || before.mode !== after.mode) throw new Error("Linker audit directory changed");
    return Object.freeze({ argv: Object.freeze(argv), inputs: archive.inputs, reproduction: archive, linkerSha256: manifest.linkerSha256,
      wrapperSha256: manifest.wrapperSha256, archiveSha256: manifest.archiveSha256,
      mapSha256, outputSha256: image.hash, map });
  } finally { await anchor.close(); }
}
