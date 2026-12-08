// Runs source inspection in a separate parser process
// Bounds the request read from standard input
// Returns parsed source facts through a structured reply

import { InspectRequestSchema } from "../core/source/protocol";
import { SourceError } from "../core/source/input";
import { parseSource } from "./parsers";

const maxInputBytes = 6 * 65536 + 4096;

function checkInputSize(size: number): void {
  // Bound JSON bytes before decoding or parsing them
  if (size > maxInputBytes) throw new Error("Input limit exceeded");
}

async function readRequest(): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of Bun.stdin.stream()) {
    size += chunk.byteLength;
    checkInputSize(size);
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  return InspectRequestSchema.parse(input).text;
}

try {
  const text = await readRequest();
  const facts = await parseSource(text);
  await Bun.write(Bun.stdout, JSON.stringify({ ok: true, facts }));
} catch (error) {
  // Parser details and local paths stay inside the child
  const code = error instanceof SourceError && error.code === "PARSE_TIMEOUT" ? error.code : "PARSE_FAILED";
  await Bun.write(Bun.stdout, JSON.stringify({ ok: false, code }));
}
