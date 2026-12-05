// Runs the embedded standalone planning and normalization helper
// Installs grammar assets and bounds requests on standard input
// Writes one structured reply for the local CLI

import { configureLanguageAssets } from "../../src/server/parsers/loader";
import { handleRequest } from "./protocol";
import { duplicateObjectKeys } from "../../src/core/recording/input";

const maxInputBytes = 17 * 1024 * 1024;
const maxOutputBytes = 9 * 1024 * 1024;

async function installEmbeddedGrammars(): Promise<void> {
  const files = Bun.embeddedFiles as ReadonlyArray<Blob & { name?: string }>;
  const find = (name: string) => files.find((file) => file.name?.endsWith(name));
  const c = find("tree-sitter-c.wasm");
  const rust = find("tree-sitter-rust.wasm");
  if (c && rust) {
    configureLanguageAssets({ c: new Uint8Array(await c.arrayBuffer()), rust: new Uint8Array(await rust.arrayBuffer()) });
  } else if (Bun.isStandaloneExecutable) {
    throw new Error("Embedded parser grammars are missing");
  }
}

async function readRequest(): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of Bun.stdin.stream()) {
    size += chunk.byteLength;
    if (size > maxInputBytes) throw new Error("Request exceeds the helper input limit");
    chunks.push(chunk);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  const input: unknown = JSON.parse(text);
  if (duplicateObjectKeys(text)) throw new Error("Request has duplicate JSON keys");
  return input;
}

try {
  await installEmbeddedGrammars();
  const input = await readRequest();
  const output = JSON.stringify(await handleRequest(input));
  if (new TextEncoder().encode(output).length > maxOutputBytes) throw new Error("Result exceeds the helper output limit");
  await Bun.write(Bun.stdout, output);
} catch (error) {
  const message = error instanceof Error ? error.message : "Helper could not read the request";
  await Bun.write(Bun.stdout, JSON.stringify({ ok: false, code: "HELPER_IO", message: message.slice(0, 512) }));
}
