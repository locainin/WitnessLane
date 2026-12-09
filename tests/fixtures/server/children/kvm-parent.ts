import { runKvm } from "../../../../src/server/worker/capture/process";

// Launch a guest from a test parent process
// Expose worker lifecycle behavior to the caller
// Use the production guest supervisor

const [kernel, initrd, lock] = process.argv.slice(2);
if (!kernel || !initrd || !lock) throw new Error("Missing test guest paths");
await runKvm({
  kernel, initrd, lock, runId: "68c0746d-4d48-48f5-b495-16658a07ae98", signal: new AbortController().signal,
  onPhase: () => process.stdout.write("started\n"),
});
