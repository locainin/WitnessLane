// What: Tests libc provider matrix, mutex matrix, and heap-backed mutex lifetime qualification.
// Why: Exercises real compiled C/Rust binaries and runtime hooks for mutex qualification to catch ABI, compiler, or kernel regressions.
// Expected: Valid inputs produce exact expected outputs/states; malformed, incomplete, or unauthorized cases fail closed.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeObservationSchema } from "../../../src/core/journal/records";
import { providerReceipt } from "../../../src/core/mutex/recorded/qualification/evidence";
import { recordedMutexOperationCandidates, recordedMutexQualification } from "../../../src/core/mutex/recorded/qualification/operations";
import { captureQualification } from "../../fixtures/tools/qualification/capture";

describe("Libc provider matrix", () => {
  test("Matches a real error-check mutex operation", async () => {
    const source = "tests/fixtures/native/mutex/direct-provider.c";
    const positive = await captureQualification(source);
    const control = await captureQualification(source, { env: { WL_MUTEX_CONTROL: "1" } });
    const positiveCheck = positive.review.checks.find(({ id }) => id === "invalid-mutex-operation");
    const controlCheck = control.review.checks.find(({ id }) => id === "invalid-mutex-operation");
    expect(positiveCheck?.findings).toHaveLength(1);
    expect(controlCheck?.findings).toHaveLength(0);
    expect(controlCheck?.evaluatedOccurrences).toBe(0);
    if (!positive.recording.timeline || !positive.recording.native || !control.recording.timeline || !control.recording.native) {
      throw new Error("Expected both native recordings");
    }
    const left = positive.recording.native.envelope;
    const right = control.recording.native.envelope;
    const provider = providerReceipt(positive.recording.timeline, left.rawChannels!.events.text);
    expect(provider, left.rawChannels!.events.text.split("\n")[0]).toMatchObject({
      buildId: expect.stringMatching(/^(?:[0-9a-f]{2}){16,64}$/), cThreadCustody: true,
    });
    expect(providerReceipt(control.recording.timeline, right.rawChannels!.events.text)).toEqual(provider);
    expect(recordedMutexQualification(positive.recording.timeline, left)).toBeNull();
    const failed = recordedMutexOperationCandidates(positive.recording.timeline, left);
    const valid = recordedMutexOperationCandidates(control.recording.timeline, right);
    const operation = failed?.operations.find(({ finding, kind }) => finding && kind === "pthread_mutex_unlock");
    expect(operation).toBeDefined();
    expect(valid?.operations.some((item) => !item.finding && item.kind === operation?.kind && item.key === operation.key)).toBe(true);
  }, 150_000);

  test("Qualifies a real static mutex control", async () => {
    const work = await mkdtemp(join(tmpdir(), "wl-direct-default-control-"));
    let captured;
    try {
      const path = join(work, "direct-default-control.c");
      await writeFile(path, `#include <pthread.h>
static pthread_mutex_t guard = PTHREAD_MUTEX_INITIALIZER;
static void *worker(void *argument) { return argument; }
int main(void) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, worker, NULL)) return 3;
    if (pthread_join(thread, NULL)) return 4;
    if (pthread_mutex_lock(&guard)) return 1;
    if (pthread_mutex_unlock(&guard)) return 2;
    return 0;
}
`);
      captured = await captureQualification(path);
    } finally { await rm(work, { recursive: true, force: true }); }
    const { recording, review } = captured;
    if (!recording.timeline || !recording.native) throw new Error("Expected a native recording");
    const check = review.checks.find(({ id }) => id === "invalid-mutex-operation");
    expect(check?.findings).toHaveLength(0);
    expect(check?.evaluatedOccurrences).toBe(0);
    const evidence = recording.native.envelope;
    const provider = providerReceipt(recording.timeline, evidence.rawChannels!.events.text);
    expect(provider, evidence.rawChannels!.events.text.split("\n")[0]).toMatchObject({
      buildId: expect.stringMatching(/^(?:[0-9a-f]{2}){16,64}$/), cThreadCustody: true,
    });
    expect(recordedMutexOperationCandidates(recording.timeline, evidence)?.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "pthread_mutex_unlock", finding: false }),
    ]));
  }, 150_000);
});

describe("Mutex matrix", () => {
  const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
  const scenarios = [
    { name: "relock", mode: "pthread-errorcheck", result: 35, kind: "lock-failed", subtype: "rejected-relock", operation: "pthread_mutex_lock" },
    { name: "foreign", mode: "pthread-errorcheck", result: 1, kind: "lock-release-failed", subtype: "rejected-unlock", operation: "pthread_mutex_unlock" },
    { name: "released", mode: "pthread-errorcheck", result: 1, kind: "lock-release-failed", subtype: "rejected-unlock", operation: "pthread_mutex_unlock" },
    { name: "recursive", mode: "pthread-recursive", result: 1, kind: "lock-release-failed", subtype: "rejected-unlock", operation: "pthread_mutex_unlock" },
  ] as const;
  const entries = [["c", "c", "rust"], ["rust", "rs", "c"]] as const;

  async function assess(entry: "c" | "rust", extension: "c" | "rs", name: string, control: boolean) {
    const sourcePath = `tests/fixtures/native/mutex/entry-${entry}.${extension}`;
    const source = await readFile(sourcePath, "utf8");
    const { recording, review, directory } = await captureQualification(sourcePath, {
      env: { WL_SCENARIO: name, WL_CONTROL: control ? "1" : "0" },
    });
    const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as {
      sourceHash: string; binarySha256: string; buildCommands: string[][];
    };
    const channels = recording.native?.envelope.rawChannels;
    if (!recording.timeline || !recording.native || !channels) throw new Error("Missing native recording");
    const { timeline } = recording;
    const nativeRecording = recording.native;
    const { envelope } = nativeRecording;
    const { native, events, tsan } = channels;
    expect(envelope.observationProfile).toBe("observe");
    expect(tsan).toBeUndefined();
    expect(native.truncated).toBe(false);
    expect(events.truncated).toBe(false);
    expect(manifest.sourceHash).toBe(digest(source));
    expect(envelope.binarySha256).toBe(manifest.binarySha256);
    expect(JSON.stringify(manifest.buildCommands)).not.toContain("sanitize=thread");
    for (const object of ["c.o", "rust.o"]) {
      expect(manifest.buildCommands.flat().some((argument) => argument.endsWith(`/${object}`))).toBe(true);
    }
    for (const [language, suffix] of [["c", "c"], ["rust", "rs"]] as const) {
      const compiled = await readFile(join(directory, `compiled.${suffix}`), "utf8");
      const recorded = timeline.bundle.sources.find(({ id }) => id === language);
      expect(recorded?.text).toBe(compiled);
      expect(recorded?.sha256).toBe(digest(compiled));
    }
    expect(timeline.bundle.supervisor).toMatchObject({ termination: "exited", code: "0", completeness: "complete" });
    const rows = native.text.trimEnd().split("\n").map((line) => nativeObservationSchema.parse(JSON.parse(line) as unknown));
    return { nativeRecording, timeline, rows, review, sourceLines: source.split("\n") };
  }

  for (const [entry, extension, operationLanguage] of entries) {
    for (const scenario of scenarios) for (const control of [false, true]) test(`${entry} ${scenario.name} ${control ? "control" : "rejected"}`, async () => {
      const { nativeRecording, timeline, rows, review, sourceLines } = await assess(entry, extension, scenario.name, control);
      expect(nativeRecording.output.stdout).toBe(`scenario=${scenario.name} control=${control ? 1 : 0} result=${control ? 0 : scenario.result}\n`);
      const created = rows.find((row) => row.kind === "lock-created" && row.mode === scenario.mode);
      if (!created || !("lockId" in created)) throw new Error("Expected the initialized mutex");
      const same = rows.filter((row) => "lockId" in row && row.lockId === created.lockId);
      const acquired = same.filter((row) => row.kind === "lock-acquired" && row.status === "0");
      const released = same.filter((row) => row.kind === "lock-released" && row.status === "0");
      const owner = acquired[0];
      if (!owner) throw new Error("Expected the original owner");
      const sameThreadControl = control && (scenario.name === "relock" || scenario.name === "released");
      expect(acquired.filter((row) => row.tid === owner.tid)).toHaveLength(scenario.name === "recursive" || sameThreadControl ? 2 : 1);
      expect(released.filter((row) => row.tid === owner.tid).length).toBeGreaterThanOrEqual(scenario.name === "recursive" ? 2 : 1);
      expect(same.some((row) => row.kind === "lock-destroyed" && row.status === "0")).toBe(true);
      const site = (id: string) => timeline.bundle.siteMap.find((item) => item.id === id);
      const decisive = same.filter((row) => row.kind === scenario.kind && row.status === String(scenario.result));
      expect(decisive).toHaveLength(control ? 0 : 1);
      expect(same.filter((row) => row.kind === "lock-failed" || row.kind === "lock-release-failed")).toHaveLength(control ? 0 : 1);
      const check = review.checks.find(({ id }) => id === "invalid-mutex-operation");
      expect(check?.status).toBe(control ? "incomplete" : "finding");
      expect(check?.evaluatedOccurrences).toBe(control ? 0 : (scenario.name === "recursive" ? 6 : 4));
      expect(check?.findings).toHaveLength(control ? 0 : 1);
      if (!control) {
        const failure = decisive[0];
        const detail = check?.findings[0]?.detail;
        if (!failure || !detail || detail.kind !== "mutex") throw new Error("Expected mutex finding details");
        if (scenario.name === "foreign" || scenario.name === "recursive") expect(failure.tid).not.toBe(owner.tid);
        else expect(failure.tid).toBe(owner.tid);
        if (scenario.name === "released") {
          expect(released.some((row) => row.tid === failure.tid && BigInt(row.seq) < BigInt(failure.seq))).toBe(true);
        } else {
          const ownerRelease = released.find((row) => row.tid === owner.tid);
          if (!ownerRelease) throw new Error("Expected the owner to release the mutex");
          expect(same.indexOf(ownerRelease)).toBeGreaterThan(same.indexOf(failure));
        }
        const startKind = scenario.name === "relock" ? "lock-request" : "lock-release-start";
        expect(same.some((row) => row.kind === startKind && row.tid === failure.tid && row.site === failure.site &&
          BigInt(row.seq) + 1n === BigInt(failure.seq))).toBe(true);
        expect(detail).toMatchObject({ subtype: scenario.subtype, mode: scenario.mode, statusCode: String(scenario.result),
          operationSite: failure.site });
        const operation = site(detail.operationSite);
        expect(operation?.language).toBe(operationLanguage);
        expect(operation?.original?.sourceId).toBe("original");
        expect(sourceLines[(operation?.original?.range.startLine ?? 0) - 1]).toContain(scenario.operation);
      } else {
        const targetRelease = released.find((row) => site(row.site)?.language === operationLanguage);
        const targetAcquire = acquired.find((row) => site(row.site)?.language === operationLanguage);
        if (!targetRelease || !targetAcquire) throw new Error("Expected successful cross-language lock and release");
        expect(targetRelease.tid).toBe(targetAcquire.tid);
        if (scenario.name === "foreign" || scenario.name === "recursive") expect(targetRelease.tid).not.toBe(owner.tid);
        else expect(targetRelease.tid).toBe(owner.tid);
      }
    }, 150_000);
  }

  for (const [entry, extension, operationLanguage] of entries) {
    for (const name of ["generations", "noise"] as const) {
      for (const control of [false, true]) test(`${entry} ${name} ${control ? "control" : "rejected"}`, async () => {
        const { nativeRecording, timeline, rows, review, sourceLines } = await assess(entry, extension, name, control);
        expect(nativeRecording.output.stdout).toBe(name === "generations"
          ? `scenario=generations control=${control ? 1 : 0} result=${control ? "0,0" : "1,1"}\n`
          : `scenario=noise control=${control ? 1 : 0} result=${control ? 0 : 1} busy=16\n`);
        const created = rows.filter((row) => row.kind === "lock-created" && "mode" in row && row.mode === "pthread-errorcheck");
        expect(created).toHaveLength(2);
        const [first, second] = created;
        if (!first || !second || !("lockId" in first) || !("lockId" in second)) throw new Error("Expected two mutex lifetimes");
        expect(first.lockId).not.toBe(second.lockId);
        if (name === "generations") expect(first.address).toBe(second.address);
        else expect(first.address).not.toBe(second.address);
        const site = (id: string) => timeline.bundle.siteMap.find((item) => item.id === id);
        const check = review.checks.find(({ id }) => id === "invalid-mutex-operation");
        expect(check?.status).toBe(control ? "incomplete" : "finding");
        expect(check?.evaluatedOccurrences).toBe(control ? 0 : (name === "generations" ? 8 : 7));
        expect(check?.findings).toHaveLength(control ? 0 : (name === "generations" ? 2 : 1));
        expect(rows.filter((row) => row.kind === "lock-release-failed")).toHaveLength(control ? 0 : (name === "generations" ? 2 : 1));
        expect(rows.filter((row) => row.kind === "lock-failed")).toHaveLength(name === "noise" ? 1 : 0);
        const expectedLocks = name === "generations" ? [first, second] : [first];
        const operations: typeof rows = [];
        for (const [index, lock] of expectedLocks.entries()) {
          const same = rows.filter((row) => "lockId" in row && row.lockId === lock.lockId);
          const owner = same.find((row) => row.kind === "lock-acquired" && row.status === "0");
          const ownerRelease = same.find((row) => row.kind === "lock-released" && row.tid === owner?.tid);
          if (!owner || !ownerRelease) throw new Error("Expected owner acquisition and cleanup");
          expect(same.filter((row) => row.kind === "lock-destroyed" && row.status === "0")).toHaveLength(1);
          const target = same.find((row) => row.kind === (control ? "lock-released" : "lock-release-failed") &&
            row.tid !== owner.tid && row.status === (control ? "0" : "1"));
          if (!target) throw new Error("Expected the worker operation");
          operations.push(target);
          expect(site(target.site)?.language).toBe(operationLanguage);
          const original = site(target.site)?.original;
          expect(original?.sourceId).toBe("original");
          expect(sourceLines[(original?.range.startLine ?? 0) - 1]).toContain("pthread_mutex_unlock");
          if (control || (name === "generations" && index === 1)) {
            expect(rows.indexOf(ownerRelease)).toBeLessThan(rows.indexOf(target));
          } else {
            expect(rows.indexOf(ownerRelease)).toBeGreaterThan(rows.indexOf(target));
          }
          if (control) expect(same.some((row) => row.kind === "lock-acquired" && row.tid === target.tid && row.status === "0")).toBe(true);
          if (!control) {
            const details = check?.findings.map((finding) => finding.detail).filter((detail) => detail?.kind === "mutex") ?? [];
            expect(details.filter((detail) => detail?.instance === lock.lockId)).toEqual([
              expect.objectContaining({ subtype: "rejected-unlock", statusCode: "1", operationSite: target.site }),
            ]);
          }
        }
        if (name === "generations") {
          expect(operations[0]?.site).toBe(operations[1]?.site);
          const firstDestroyed = rows.find((row) => "lockId" in row && row.lockId === first.lockId && row.kind === "lock-destroyed");
          if (!firstDestroyed) throw new Error("Expected the first lifetime to end");
          expect(rows.indexOf(firstDestroyed)).toBeLessThan(rows.indexOf(second));
        } else {
          const busy = rows.filter((row) => "lockId" in row && row.lockId === second.lockId);
          const busyRequest = busy.find((row) => row.kind === "lock-try-request");
          const busyFailure = busy.find((row) => row.kind === "lock-failed" && row.status === "16");
          if (!busyRequest || !busyFailure) throw new Error("Expected a busy trylock");
          expect(busyRequest.site).toBe(busyFailure.site);
          expect(busyRequest.tid).toBe(busyFailure.tid);
          expect(BigInt(busyRequest.seq) + 1n).toBe(BigInt(busyFailure.seq));
          expect(site(busyFailure.site)?.language).toBe(operationLanguage);
          const primaryOperation = operations[0];
          if (!primaryOperation) throw new Error("Expected the primary operation");
          expect(primaryOperation.tid).toBe(busyFailure.tid);
          expect(rows.indexOf(busyFailure)).toBeLessThan(rows.indexOf(primaryOperation));
          const tryLocation = site(busyFailure.site)?.original;
          expect(sourceLines[(tryLocation?.range.startLine ?? 0) - 1]).toContain("pthread_mutex_trylock");
          expect(check?.findings.every((finding) => finding.detail?.kind === "mutex" && finding.detail.instance !== second.lockId)).toBe(true);
          const busyOwner = busy.find((row) => row.kind === "lock-acquired" && row.status === "0");
          const busyRelease = busy.find((row) => row.kind === "lock-released" && row.tid === busyOwner?.tid);
          if (!busyOwner || !busyRelease) throw new Error("Expected the busy owner to clean up");
          expect(busyFailure.tid).not.toBe(busyOwner.tid);
          expect(rows.indexOf(busyRelease)).toBeGreaterThan(rows.indexOf(busyFailure));
          expect(busy.some((row) => row.kind === "lock-destroyed" && row.status === "0")).toBe(true);
          const worker = timeline.bundle.threads.find((thread) => thread.nativeId === busyFailure.tid);
          if (!worker) throw new Error("Expected the callback worker");
          const scopes = timeline.orderedEvents.filter((event) => event.threadId === worker.id &&
            (event.kind === "scopeenter" || event.kind === "scopeexit"))
            .map((event) => [event.kind, event.siteId ? site(event.siteId)?.language : undefined]);
          expect(scopes).toEqual([
            ["scopeenter", entry], ["scopeenter", operationLanguage], ["scopeenter", entry], ["scopeenter", operationLanguage],
            ["scopeexit", operationLanguage], ["scopeexit", entry], ["scopeexit", operationLanguage], ["scopeexit", entry],
          ]);
        }
      }, 150_000);
    }
  }
});

describe("Mutex provenance", () => {
  test("Matches heap-backed foreign mutex lifetime", async () => {
    const source = "tests/fixtures/native/mutex/heap-provenance.c";
    const positive = await captureQualification(source, { env: { WL_MUTEX_CONTROL: "0" } });
    const control = await captureQualification(source, { env: { WL_MUTEX_CONTROL: "1" } });
    const finding = positive.review.checks.find(({ id }) => id === "invalid-mutex-operation");
    const clean = control.review.checks.find(({ id }) => id === "invalid-mutex-operation");
    expect(finding?.findings).toHaveLength(1);
    expect(clean?.findings).toHaveLength(0);
    expect(clean?.evaluatedOccurrences).toBe(0);
    if (!positive.recording.timeline || !positive.recording.native || !control.recording.timeline || !control.recording.native) {
      throw new Error("Expected both native recordings");
    }
    const detail = finding?.findings[0]?.detail;
    if (!detail || detail.kind !== "mutex") throw new Error("Expected mutex finding detail");
    expect(detail).toMatchObject({ subtype: "rejected-unlock", mode: "pthread-errorcheck", statusCode: "1" });
    const site = positive.recording.timeline.bundle.siteMap.find(({ id }) => id === detail.operationSite);
    expect(site?.language).toBe("rust");
  }, 150_000);
});
