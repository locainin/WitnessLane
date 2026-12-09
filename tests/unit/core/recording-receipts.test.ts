// What: Tests build proof v2, build receipts, peer link proofs, prelaunch identities, and launch receipts v2.
// Why: Protects src/core/recording/{build-proof-v2,build-receipt,expected-launch,launch-receipt-v2,peer-link-proof,prelaunch-identity}.
// Expected: Consistent private receipts and proofs verify cleanly; tampered, path-leaking, or incomplete claims fail closed.

import { describe, expect, test } from "bun:test";
import type { CommandAudit } from "../../../src/core/capture/command-audit";
import { guestPrefix } from "../../../src/core/capture/guest-policy";
import { PROCESS_PROVIDER_PROFILE_SHA256 } from "../../../src/core/capture/process-provider-obligation";
import { assessProcessBoundaryCoverage } from "../../../src/core/coverage/process-boundary";
import { readRecording, readRecordingValue } from "../../../src/core/recording/index";
import { RecordedBuildReceiptSchema, recordedBuildCoversUnits, recordedBuildReceipt } from "../../../src/core/recording/build-receipt";
import { ExpectedLaunchSchema } from "../../../src/core/recording/expected-launch";
import { LaunchReceiptV2Schema } from "../../../src/core/recording/launch-receipt-v2";
import { PeerLinkProofSchema, peerLinkProofMatchesClaims } from "../../../src/core/recording/peer-link-proof";
import { PrelaunchIdentitySchema } from "../../../src/core/recording/prelaunch-identity";
import { canonicalJson, sha256 } from "../../../src/core/trace";
import profile from "../../../tools/capture/llvm-observer/process-provider-effects.json" with { type: "json" };
import { heapRecording } from "../../fixtures/core/heap";
import { setFixtureProcessV2 } from "../../fixtures/core/native";

describe("Build proof v2", () => {
  test("Verifies canonical consistency, rejects serialized verdicts, and detects incomplete/tampered build proofs", async () => {
    expect(canonicalJson({ z: undefined, b: 1, a: [undefined, null] })).toBe('{"a":[null,null],"b":1}');

    const fix = await heapRecording("safe");
    expect((await readRecordingValue(fix)).native?.semanticConsistency).toBe("consistent");
    await expect(readRecordingValue({ ...fix, buildProofV2: undefined, semanticConsistency: "consistent" })).rejects.toThrow(/native schema version/i);

    // Compact manifest change requires matching buildEvidence manifest hash
    fix.buildProofV2!.manifest.evidenceKind = "compact";
    expect((await readRecordingValue(fix)).native?.semanticConsistency).toBe("inconsistent");
    fix.captureResources!.buildEvidence!.manifest = await sha256(canonicalJson(fix.buildProofV2!.manifest));
    expect((await readRecordingValue(fix)).native?.semanticConsistency).toBe("consistent");

    // Incomplete environment or mismatched observer tool invalidates proof
    const badTool = await heapRecording("safe");
    badTool.buildReceipt!.tools.observerPlugin = "0".repeat(64);
    const { sha256: _old, ...body } = badTool.buildReceipt!;
    badTool.buildReceipt!.sha256 = await sha256(canonicalJson(body));
    badTool.buildProofV2!.manifest.buildReceipt = badTool.buildReceipt!.sha256;
    badTool.captureResources!.buildEvidence!.manifest = await sha256(canonicalJson(badTool.buildProofV2!.manifest));
    expect((await readRecordingValue(badTool)).native?.semanticConsistency).toBe("inconsistent");

    // Duplicate receipt JSON keys fail closed
    const dup = JSON.stringify(await heapRecording("safe")).replace('"buildReceipt":{"version":2', '"buildReceipt":{"version":2,"version":2');
    await expect(readRecording(dup)).rejects.toThrow(/json|duplicate/i);
  });

  test("Checks filename comparison, runtime effects, auxiliary invocation, and compiled source units", async () => {
    const fix = await heapRecording("safe");
    const preflight = fix.cPreflight!;
    const refresh = async () => {
      fix.buildProofV2!.manifest.cPreflight = await sha256(canonicalJson(preflight));
      fix.captureResources!.buildEvidence!.manifest = await sha256(canonicalJson(fix.buildProofV2!.manifest));
      return (await readRecordingValue(fix)).native?.semanticConsistency;
    };
    preflight.filenameComparison = { version: 1, originalSha256: preflight.baselineSha256, logicalSha256: preflight.baselineSha256 };
    expect(await refresh()).toBe("inconsistent");
    preflight.filenameComparison.adapted = { originalSha256: "1".repeat(64), logicalSha256: "1".repeat(64) };
    expect(await refresh()).toBe("consistent");

    // Runtime effects must match auxiliary unit IR digest
    const eff = await heapRecording("safe");
    const aux = eff.buildReceipt!.auxiliaryUnits.find(({ role }) => role === "thread-probes")!;
    eff.compilerInventory!.runtimeEffects = { version: 1, complete: false, units: [{ role: aux.role,
      sourceSha256: aux.sourceSha256, irSha256: aux.irSha256!, objectSha256: aux.objectSha256, archiveSha256: aux.archiveSha256, functions: [], calls: [] }] };
    expect((await readRecordingValue(eff)).native).toBeDefined();
    eff.compilerInventory!.runtimeEffects.units[0]!.irSha256 = "0".repeat(64);
    await expect(readRecordingValue(eff)).rejects.toThrow(/runtime/i);

    // Removing source.c build command makes proof inconsistent
    const missingUnit = await heapRecording("safe");
    missingUnit.timeline.commandAudit!.commands = missingUnit.timeline.commandAudit!.commands
      .filter(({ phase, argv }) => phase !== "build" || !argv.includes("/fixture/build/source.c"));
    const receipt = (await recordedBuildReceipt(missingUnit.timeline.commandAudit!, "/fixture/build",
      missingUnit.buildReceipt!.dependencies, missingUnit.buildReceipt!.tools))!;
    missingUnit.buildReceipt = receipt;
    missingUnit.buildProofV2!.manifest.buildReceipt = receipt.sha256;
    missingUnit.captureResources!.buildEvidence!.manifest = await sha256(canonicalJson(missingUnit.buildProofV2!.manifest));
    expect((await readRecording(JSON.stringify(missingUnit))).native?.semanticConsistency).toBe("inconsistent");
  });
});

describe("Build receipt v2 and peer link proofs", () => {
  const hash = (ch: string) => ch.repeat(64);
  const tools = { clang: hash("1"), rustc: hash("2"), rustDriver: hash("3") };
  const deps = { "witness.c": hash("4") };
  const units = [
    { language: "c" as const, sourceSha256: hash("5"), irSha256: hash("6"), compilerSha256: tools.clang },
    { language: "rust" as const, sourceSha256: hash("7"), irSha256: hash("8"), compilerSha256: tools.rustc, driverSha256: tools.rustDriver },
  ];
  const audit = (root: string): CommandAudit => ({
    scope: "directly-supervised", runId: "run",
    commands: [
      { phase: "build", argv: ["/private/toolchain/clang", "-S", "-emit-llvm", `${root}/source.c`, "-o", `${root}/c.ll`] },
      { phase: "build", argv: ["/private/toolchain/rust-mutex-sites", "--emit", "llvm-ir", `${root}/source.rs`, "-o", `${root}/rust.ll`] },
      { phase: "record", argv: [`${root}/compiler-target`] },
    ],
  });

  test("Normalizes build roots, guest wrappers, and path options while rejecting path leaks or tampered flags", async () => {
    const first = await recordedBuildReceipt(audit("/private/one"), "/private/one", deps, tools, { units });
    const second = await recordedBuildReceipt(audit("/private/two"), "/private/two", deps, tools, { units });
    expect(first).toEqual(second);
    expect(first?.version).toBe(2);
    expect(JSON.stringify(first)).not.toContain("/private/");
    expect(recordedBuildCoversUnits(first!, ["c", "rust"])).toBe(true);

    // Guest wrapper normalizes cleanly; tampered guest flag is rejected
    const wrapped = audit("/private/one");
    for (const c of wrapped.commands) c.argv = [...guestPrefix, ...c.argv];
    expect(await recordedBuildReceipt(wrapped, "/private/one", deps, tools, { units })).toEqual(first);
    wrapped.commands[0]!.argv[1] = "--nproc=999:999";
    expect(await recordedBuildReceipt(wrapped, "/private/one", deps, tools, { units })).toBeNull();

    // Path-bearing dependencies, bad build roots, or extra authority fields are rejected
    expect(await recordedBuildReceipt(audit("/private/one"), "/private/two", deps, tools)).toBeNull();
    expect(await recordedBuildReceipt(audit("/private/one"), "/private/one", { "/private/h.h": hash("4") }, tools)).toBeNull();
    expect(RecordedBuildReceiptSchema.safeParse({ ...first, supervised: true }).success).toBe(false);
  });

  test("Binds auxiliary units and group-level peer link proofs without claiming launch", async () => {
    const root = "/private/one";
    const input = audit(root);
    input.commands.splice(2, 0,
      { phase: "build", argv: ["clang", "-S", "-emit-llvm", `${root}/observer-bridge.c`, "-o", `${root}/observer-bridge.ll`] },
      { phase: "build", argv: ["clang", "-c", "-x", "ir", `${root}/observer-bridge.ll`, "-o", `${root}/observer-bridge.o`] });
    const auxiliaryUnits = [{ role: "observer-bridge" as const, sourceSha256: hash("a"), irSha256: hash("b"),
      objectSha256: hash("c"), archiveSha256: null, compilerSha256: tools.clang, commandIndexes: [2, 3] }];
    expect(await recordedBuildReceipt(input, root, deps, { ...tools, bridgeObject: hash("c") }, { units, auxiliaryUnits })).not.toBeNull();
    expect(await recordedBuildReceipt(input, root, deps, { ...tools, bridgeObject: hash("d") }, { units, auxiliaryUnits })).toBeNull();

    const moreTools = { ...tools, linker: hash("9"), linkerWrapper: hash("a") };
    const linkProof = { version: 1 as const, linkerSha256: moreTools.linker, wrapperSha256: moreTools.linkerWrapper,
      linkerVersionSha256: hash("b"), archiveSha256: hash("c"), mapSha256: hash("d"), outputSha256: hash("e"),
      inputs: [{ role: "c-object" as const, sha256: hash("f") }, { role: "rust-object" as const, sha256: hash("0") }],
      groups: [{ fromLanguage: "c" as const, toLanguage: "rust" as const, fromFunction: "main", symbol: "foreign",
        abi: "sysv-amd64" as const, arguments: ["i32" as const], returns: "i32" as const, siteIds: ["peer-c-1", "peer-c-2"],
        callerObjectSha256: hash("f"), definitionObjectSha256: hash("0"), definitionSection: 1,
        relocations: [{ offset: "1", kind: "pc32" as const }, { offset: "a", kind: "plt32" as const }], relocationCount: 2,
        complete: true as const }], completeness: { groupBindings: true as const, siteCorrelation: false as const,
        compilerObjectLineage: false as const, launch: false as const, callbacks: false as const } };
    const receipt = await recordedBuildReceipt(audit(root), root, deps, moreTools,
      { units, toolVersions: { linker: hash("b") }, executableSha256: hash("e"), linkProof });
    expect(receipt?.linkProof?.completeness.launch).toBe(false);

    const claims = [1, 2].map((i) => ({ version: 1 as const, siteId: `peer-c-${i}`, fromLanguage: "c" as const,
      toLanguage: "rust" as const, fromFunction: "main", symbol: "foreign", abi: "sysv-amd64" as const,
      arguments: ["i32" as const], returns: "i32" as const, kind: "direct" as const, instructionIndex: i }));
    expect(peerLinkProofMatchesClaims(linkProof, claims)).toBe(true);
    expect(peerLinkProofMatchesClaims(linkProof, [claims[0]!, { ...claims[1]!, returns: "i64" }])).toBe(false);
    expect(PeerLinkProofSchema.safeParse({ ...linkProof, groups: [{ ...linkProof.groups[0]!, relocations: [{ offset: "bad", kind: "pc32" }] }] }).success).toBe(false);
  });
});

describe("Launch receipt v2 and prelaunch identity", () => {
  test("Matches observed launch objects to expected projection and rejects path/authority claims", async () => {
    const fix = await heapRecording("safe");
    await setFixtureProcessV2(fix);
    const proof = fix.buildProofV2!;
    const executable = { role: "executable" as const, sha256: fix.binarySha256!, required: true };
    const interpreter = { role: "interpreter" as const, sha256: "a".repeat(64), required: true };
    proof.expectedLaunch = { version: 2, runId: fix.timeline.runId, planSha256: proof.manifest.launch,
      objects: [executable, interpreter, { role: "shared", sha256: "b".repeat(64), required: false }], complete: false };
    fix.prelaunchIdentity = { version: 1, runId: fix.timeline.runId, executableSha256: fix.binarySha256!,
      interpreter: { kind: "dynamic", sha256: interpreter.sha256, buildId: "a".repeat(40), profileSha256: null }, complete: false };
    proof.manifest.expectedLaunch = await sha256(canonicalJson(proof.expectedLaunch));
    fix.captureResources!.buildEvidence!.manifest = await sha256(canonicalJson(proof.manifest));
    fix.launchReceipt = { version: 2, runId: fix.timeline.runId, pid: fix.timeline.process.nativeId,
      executableSha256: fix.binarySha256!, objects: [executable, interpreter], channelSha256: "f".repeat(64),
      vdso: { sha256: "a".repeat(64), kernel: "6.1.0-test" }, complete: false };

    const rec = await readRecordingValue(fix);
    expect(rec.native?.semanticConsistency).toBe("consistent");
    expect(assessProcessBoundaryCoverage(rec.native!.envelope, rec.timeline!).reasons).toContain("unknown-producer");
    const noPrelaunch = await readRecordingValue({ ...await heapRecording("safe"), launchReceipt: fix.launchReceipt });
    expect(assessProcessBoundaryCoverage(noPrelaunch.native!.envelope, noPrelaunch.timeline!).reasons).toContain("unverified-launch");

    // Missing required object or tampered digest rejects
    const missing = structuredClone(fix); missing.launchReceipt!.objects.pop();
    await expect(readRecordingValue(missing)).rejects.toThrow(/launch/i);
    const wrongDigest = structuredClone(fix); wrongDigest.launchReceipt!.executableSha256 = "0".repeat(64);
    await expect(readRecordingValue(wrongDigest)).rejects.toThrow(/launch/i);

    // Schemas reject path fields, complete: true, and mismatched frozen interpreter profile
    expect(ExpectedLaunchSchema.safeParse({ ...proof.expectedLaunch, complete: true }).success).toBe(false);
    expect(LaunchReceiptV2Schema.safeParse({ ...fix.launchReceipt, runId: "/private/run" }).success).toBe(false);
    const frozen = { version: 1, runId: "run", executableSha256: "a".repeat(64), complete: false,
      interpreter: { kind: "dynamic", sha256: profile.interpreter.objectSha256, buildId: profile.interpreter.buildId,
        profileSha256: PROCESS_PROVIDER_PROFILE_SHA256 } };
    expect(PrelaunchIdentitySchema.safeParse(frozen).success).toBe(true);
    expect(PrelaunchIdentitySchema.safeParse({ ...frozen, interpreter: { ...frozen.interpreter, profileSha256: "0".repeat(64) } }).success).toBe(false);
  });
});
