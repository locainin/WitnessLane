// Provide controlled parser child responses
// Exercise timeouts, shutdown and invalid output
// Keep parser lifecycle tests independent of source parsing
export {};

const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let input = "";
while (true) {
  const part = await reader.read();
  if (part.done) break;
  input += decoder.decode(part.value, { stream: true });
  // Close the input early while the parent may still be writing
  if (input.includes("EARLY_INPUT_EXIT")) process.exit(11);
}
const { text } = JSON.parse(input) as { text: string };

if (text.includes("HANG_PARSER")) while (true) {}
if (text.includes("CRASH_PARSER")) process.exit(12);
if (text.includes("INVALID_JSON")) {
  process.stdout.write("not JSON");
  process.exit(0);
}
if (text.includes("INVALID_REPLY")) {
  process.stdout.write(JSON.stringify({ ok: true, facts: { unexpected: true } }));
  process.exit(0);
}
if (text.includes("INVALID_ERROR")) {
  process.stdout.write(JSON.stringify({ ok: false, code: "secret/path" }));
  process.exit(0);
}
if (text.includes("OUTPUT_LIMIT")) {
  await Bun.write(Bun.stdout, "x".repeat(2 * 1024 * 1024));
  // Stay alive so the byte limit must stop the process
  while (true) {}
}
if (text.includes("ERROR_LIMIT")) {
  await Bun.write(Bun.stderr, "x".repeat(128 * 1024));
  while (true) {}
}
if (text.includes("COOPERATIVE_TIMEOUT")) {
  process.stdout.write(JSON.stringify({ ok: false, code: "PARSE_TIMEOUT" }));
  process.exit(0);
}
if (text.includes("ENV_CHECK") && (process.env["TEST_PRIVATE_TOKEN"] || process.env["NODE_OPTIONS"] || process.env["BUN_OPTIONS"])) {
  process.exit(13);
}
await Bun.write(Bun.stdout, JSON.stringify({
  ok: true,
  facts: {
    regions: [],
    detection: { status: "unresolved", languages: [], entryPoint: { kind: "none", functionIds: [], reason: "" }, metrics: { attempts: 0, parsedBytes: 0 } },
    functions: [],
    relationships: [],
    resources: [],
    accesses: [],
    bindings: [],
    diagnostics: [],
    limitations: [],
  },
}));
if (text.includes("REPLY_THEN_HANG")) while (true) {}
