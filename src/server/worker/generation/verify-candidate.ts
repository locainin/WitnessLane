// Verifies a staged worker candidate's required files and source freshness before activation

import { linkerAuditSources, observerHeaders, processOwnerSources, processProviderSource, type WorkerGeneration } from "./store";
import { generationIssues } from "../check-health";
import { WorkerRepairFault } from "../repair/service";

const requiredObserverSources = [
  ...observerHeaders,
  "tools/capture/llvm-observer/threads/rust-mutex.h",
  "tools/capture/llvm-observer/rust/mutex-sites.rs",
  "tools/capture/llvm-observer/rust/mutex-sites/calls.rs",
  "tools/capture/llvm-observer/rust/mutex-sites/operations.rs",
  "tools/capture/llvm-observer/rust/mutex-sites/custody.rs",
  "tools/capture/llvm-observer/rust/mutex-sites/inventory.rs",
  "tools/capture/llvm-observer/rust/pthread-custody.rs",
  "tools/capture/llvm-observer/rust/pthread-qsort.rs",
  "tools/capture/llvm-observer/rust/pthread-uses.rs",
  "tools/capture/llvm-observer/rust/pthread-custody/hir.rs",
  "tools/capture/llvm-observer/rust/pthread-custody/operations.rs",
  "tools/capture/llvm-observer/rust/pthread-custody/storage.rs",
  "tools/capture/llvm-observer/rust/pthread-custody/checks.rs",
  "tools/capture/llvm-observer/rust/pthread-custody/lifecycle.rs",
  "tools/capture/llvm-observer/rust/pthread-uses/type_content.rs",
  "tools/capture/llvm-observer/rust/pthread-uses/calls.rs",
] as const;

export async function verifyWorkerCandidate(root: string, generation: WorkerGeneration, signal: AbortSignal): Promise<void> {
  if (processOwnerSources.some((source) => !Object.hasOwn(generation.manifest.sources, source))) {
    throw new WorkerRepairFault("PROTOCOL_INCOMPATIBLE", "The staged worker is missing process owner identities.");
  }
  if (!generation.manifest.linkerAuditSha256 || !generation.manifest.linkerSha256 ||
      linkerAuditSources.some((source) => !Object.hasOwn(generation.manifest.sources, source))) {
    throw new WorkerRepairFault("PROTOCOL_INCOMPATIBLE", "The staged worker is missing linker audit identities.");
  }
  if (!generation.manifest.platform?.loaderSha256 || !generation.manifest.platform.loaderBuildId ||
      generation.manifest.sources[processProviderSource] !== generation.manifest.platform.processEffectsSha256) {
    throw new WorkerRepairFault("PROTOCOL_INCOMPATIBLE", "The staged worker is missing its guest provider identity.");
  }
  if (requiredObserverSources.some((source) => !Object.hasOwn(generation.manifest.sources, source))) {
    throw new WorkerRepairFault("PROTOCOL_INCOMPATIBLE", "The staged worker is missing compiler source identities.");
  }
  const issues = await generationIssues(root, generation, signal);
  if (issues.length) throw new WorkerRepairFault(issues[0]!.code, issues[0]!.message);
}
