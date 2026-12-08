// Exercises a candidate worker before activation
// Captures a fixed C and Rust control in the isolated guest
// Checks the recording identity and expected observations

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCapturePlan, type SourceCapturePlan } from "../../../core/capture";
import type { ObservationProfile } from "../../../core/capture/options";
import { compilerSiteId } from "../../../core/capture/compiler-inventory";
import { readRecording, type Recording } from "../../../core/recording";
import { sha256, type TraceBundle, type TraceEvent } from "../../../core/trace";
import { requestArchive } from "../capture/archive";
import { prepareWorkerImage, workerImageLimits } from "../capture/image";
import { runKvm } from "../capture/process";
import { parseSource } from "../../parsers";
import { createWorkerGenerationStore } from "../generation/store";
import { generationIssues } from "../check-health";
import { WorkerRepairFault } from "./service";
import { guestResourceState } from "../../resources/guest";
import { inspectResources, type ResourceSnapshot } from "../../resources/host";

const source = `#include <stdio.h>
#include <stdlib.h>
extern unsigned int wl_smoke_value(void);
int main(void) {
    unsigned int value = wl_smoke_value();
    puts("WITNESSLANE_WORKER_SELF_TEST_OK");
    return value == 42 ? EXIT_SUCCESS : EXIT_FAILURE;
}

/* RUST
#[unsafe(no_mangle)]
pub extern "C" fn wl_smoke_value() -> u32 { 42 }
END RUST */
`;
const cSource = `#include <stdio.h>
#include <stdlib.h>
int wl_smoke_value(void) { return 42; }
int main(void) {
    unsigned int value = wl_smoke_value();
    puts("WITNESSLANE_WORKER_SELF_TEST_OK");
    return value == 42 ? EXIT_SUCCESS : EXIT_FAILURE;
}
`;
const marker = "WITNESSLANE_WORKER_SELF_TEST_OK\n";
const failed = () => new WorkerRepairFault("SELF_TEST_FAILED", "The candidate worker did not pass its isolated self-test.");

async function fixedPlan(profile?: "observe" | "observe-tsan", mixed = true): Promise<SourceCapturePlan> {
  const authored = mixed ? source : cSource;
  const inspection = {
    ...await parseSource(authored), id: randomUUID(), provenance: "source" as const,
    submittedText: authored, canonicalText: authored, sourceHash: await sha256(authored),
  };
  return createCapturePlan(inspection, randomUUID(), undefined, [], [], profile ? { profile } : undefined);
}

function observed(bundle: TraceBundle, label: string, language: "c" | "rust", fragment: string,
  kind: TraceEvent["kind"]): boolean {
  const original = bundle.sources.find((item) => item.id === "original");
  const matching = bundle.siteMap.filter((site) => site.language === language && site.label === label
    && site.original?.sourceId === "original" && original?.text.slice(site.original.range.start, site.original.range.end).includes(fragment));
  return bundle.events.some((event) => event.kind === kind && (kind !== "check" || event.passed === true)
    && matching.some((site) => site.id === event.siteId));
}

function matchesSource(bundle: TraceBundle, plan: SourceCapturePlan): boolean {
  const original = bundle.sources.find((item) => item.id === "original");
  return bundle.origin === "native-recording" && bundle.runId === plan.runId
    && original?.text === plan.canonicalText && original.sha256 === plan.sourceHash;
}

function completed(recording: Recording): boolean {
  if (!recording.native) return false;
  const { bundle, envelope, output, reports } = recording.native;
  const channels = envelope.rawChannels;
  return output.stdout === marker && !output.truncated.stdout && !output.truncated.stderr
    && reports.length === 0
    && bundle.supervisor.termination === "exited" && bundle.supervisor.code === "0"
    && bundle.supervisor.completeness === "complete" && !recording.timeline.hasRepresentedEvidenceLoss
    && channels !== undefined && !channels.events.truncated && !channels.native.truncated;
}

function matchesPlan(recording: Recording, plan: SourceCapturePlan): boolean {
  if (!recording.native) return false;
  const { bundle } = recording.native;
  const inventory = recording.native.envelope.compilerInventory;
  const sites = new Set(inventory?.sites.map(compilerSiteId));
  return matchesSource(bundle, plan) && completed(recording)
    && (plan.captureOptions?.profile === undefined || recording.native.envelope.observationProfile === plan.captureOptions.profile)
    && bundle.instrumentation.name === "compiler-native-probes"
    && recording.native.envelope.compilerObserver !== undefined
    && bundle.events.some((event) => event.siteId !== null && sites.has(event.siteId) && event.memory !== undefined)
    && observed(bundle, "success check", "c", "value == 42", "check")
    && observed(bundle, "wl_smoke_value", plan.units.rust ? "rust" : "c", "wl_smoke_value", "scopeenter");
}

async function requireValidResult(outcome: Awaited<ReturnType<typeof runKvm>>, plan: SourceCapturePlan): Promise<void> {
  if (outcome.kind === "busy") throw new WorkerRepairFault("CAPACITY_BUSY", "Another capture or setup is using the worker.");
  if (outcome.kind !== "finished" || outcome.result.error !== null ||
      !["passed", "incomplete"].includes(outcome.result.outcome.kind) || outcome.result.recording === null) throw failed();
  const recording = await readRecording(outcome.result.recording, "supervised");
  if (!matchesPlan(recording, plan)) throw failed();
}

// Only this runner seam varies in tests; production always uses the KVM supervisor
function checkResources(snapshot: ResourceSnapshot, copyBytes: bigint): void {
  const state = guestResourceState(snapshot, copyBytes);
  if (state === "storage-low") throw new WorkerRepairFault("STORAGE_LIMIT", "Worker setup needs more free temporary storage for its private image.");
  if (state === "memory-unknown") throw new WorkerRepairFault("REPAIR_FAILED", "Worker setup could not determine available memory for its isolated guest.");
  if (state === "memory-low") throw new WorkerRepairFault("REPAIR_FAILED", "Worker setup needs more available memory for its isolated guest.");
}

export function createWorkerSmoke(runGuest: typeof runKvm, inspect: typeof inspectResources = inspectResources) {
  return async (root: string, cache: string, jobId: string, generationId: string, signal: AbortSignal,
    requestedProfile?: ObservationProfile): Promise<void> => {
    let scratch: string | undefined;
    try {
      signal.throwIfAborted();
      const generation = createWorkerGenerationStore(cache).candidateGeneration(jobId, generationId);
      if ((await generationIssues(root, generation, signal)).length) throw failed();
      const profiles = generation.manifest.profiles;
      // Never run a profile that the repair did not request
      if (requestedProfile && (!profiles?.includes("observe") ||
          profiles.includes("observe-tsan") !== (requestedProfile === "observe-tsan"))) throw failed();
      signal.throwIfAborted();
      for (const profile of generation.manifest.profiles ?? [undefined]) {
        const plan = await fixedPlan(profile, (generation.manifest.languages ?? ["c", "rust"]).includes("rust"));
        signal.throwIfAborted();
        const request = requestArchive(JSON.stringify({ runId: plan.runId, plan }));
        scratch = await mkdtemp(join(tmpdir(), "witness-worker-smoke-"));
        const limits = await workerImageLimits(generation);
        const copyBytes = BigInt(limits.kernel + limits.image + request.length + 3);
        checkResources(await inspect(scratch), copyBytes);
        signal.throwIfAborted();
        const prepared = await prepareWorkerImage(scratch, request, generation, signal, limits);
        if (prepared === null) throw failed();
        signal.throwIfAborted();
        checkResources(await inspect(scratch), 0n);
        signal.throwIfAborted();
        const outcome = await runGuest({ kernel: prepared.jobKernel, initrd: prepared.initrd,
          lock: join(cache, "capacity.lock"), runId: plan.runId, signal, onPhase: () => {} });
        signal.throwIfAborted();
        await requireValidResult(outcome, plan);
        signal.throwIfAborted();
        await rm(scratch, { recursive: true, force: true });
        scratch = undefined;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof WorkerRepairFault) throw error;
      throw failed();
    } finally {
      // The runner only returns after the guest and its process group have exited
      if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
    }
  };
}

export const smokeWorker = createWorkerSmoke(runKvm);
