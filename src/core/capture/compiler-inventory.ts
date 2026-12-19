// Defines emitted and skipped compiler observation sites
// Builds site identities from language, kind and width
// Keeps compiler IDs separate from source and event IDs

import { z } from "zod";
import { ComparisonPredicateSchema } from "../comparison";
import { ProcessProviderEvidenceSchema } from "./process-provider-obligation";
import { RuntimeEffectsSchema } from "./runtime-effects";
import { validateCompilerInventory } from "./compiler-inventory/validation";
import { u64DecimalSchema } from "../trace/primitives";
import { cThreadHandoffSites } from "./compiler-inventory/thread-handoff";

export { qualifiedThreadCallSites } from "./compiler-inventory/thread-handoff";

export const RUST_PTHREAD_CUSTODY_PROFILE = { compiler: "ad3d0bc141a02cf446e384136d250a1f6950fed5",
  proof: "boxed-pthread-v1" } as const;
// The C pass checks the peer before it certifies handle and storage lifetimes
export const CThreadCustodySchema = z.strictObject({
  cSourceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  rustSourceSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export const RustPthreadCustodyProfileSchema = z.strictObject({ compiler: z.literal(RUST_PTHREAD_CUSTODY_PROFILE.compiler),
  proof: z.literal(RUST_PTHREAD_CUSTODY_PROFILE.proof), inertC: z.strictObject({ sourcePath: z.literal("source.c"),
    irPath: z.literal("c.observed.ll"), sourceSha256: z.string().regex(/^[0-9a-f]{64}$/),
    irSha256: z.string().regex(/^[0-9a-f]{64}$/) }).optional() });

const language = z.enum(["c", "rust"]);
const pthreadOperations = ["pthread_mutex_init", "pthread_mutex_lock", "pthread_mutex_trylock", "pthread_mutex_unlock", "pthread_mutex_destroy"] as const;
const pthreadOperation = z.enum(pthreadOperations);
const pthreadBarrierOperations = ["pthread_barrier_init", "pthread_barrier_wait", "pthread_barrier_destroy"] as const;
const pthreadBarrierOperation = z.enum(pthreadBarrierOperations);
const rustMutexOperations = ["rust-mutex-lock", "rust-mutex-try-lock", "rust-condvar-wait", "rust-mutex-guard-escape", "rust-mutex-indirect"] as const;
const baseSite = { id: z.number().int().positive(), language, functionName: z.string().min(1).max(512),
  line: z.number().int().positive(), column: z.number().int().nonnegative(), volatile: z.boolean() };
const commonSite = { ...baseSite, widthBytes: z.literal([1, 2, 4, 8]) };
const decimal = u64DecimalSchema;
const staticStorage = z.strictObject({ kind: z.literal("static-global"), symbol: z.string().min(1).max(512),
  sizeBytes: decimal, offsetBytes: decimal });
const memorySite = { ...commonSite, storage: staticStorage.optional() };
const CompilerSiteSchema = z.union([
  z.strictObject({ ...baseSite, language: z.literal("c"), kind: z.literal("sync"), atomic: z.literal(false),
    volatile: z.literal(false), operation: z.enum(["read", "write", "unlock", "unlock-end", "publish", "once"]),
    widthBytes: z.never().optional() }),
  z.strictObject({ ...baseSite, language: z.literal("rust"), kind: z.literal("sync"), atomic: z.literal(false),
    volatile: z.literal(false), operation: z.enum(["read", "write", "unlock", "borrow-begin", "borrow-end"]),
    widthBytes: z.never().optional() }),
  z.strictObject({ ...baseSite, kind: z.literal("pthread"), atomic: z.literal(false), volatile: z.literal(false),
    operation: pthreadOperation, abi: z.literal("c").optional(), closedUnlockSite: z.string().regex(/^c-lock-release-[0-9]+$/).optional(),
    closedLockSite: z.string().regex(/^c-lock-request-[0-9]+$/).optional(),
    closedInitSite: z.string().regex(/^c-lock-init-[0-9]+$/).optional(),
    closedDestroySite: z.string().regex(/^c-lock-destroy-[0-9]+$/).optional(),
    peerClosedSite: z.literal(true).optional(),
    rustPthreadCustody: z.number().int().min(1).max(4096).optional(),
    widthBytes: z.never().optional() }),
  z.strictObject({ ...baseSite, kind: z.literal("pthread-barrier"), atomic: z.literal(false), volatile: z.literal(false),
    operation: pthreadBarrierOperation, abi: z.literal("c"), widthBytes: z.never().optional() }),
  z.strictObject({ ...baseSite, language: z.literal("rust"), kind: z.literal("rust-barrier"), atomic: z.literal(false),
    volatile: z.literal(false), operation: z.literal("rust-barrier-wait"), widthBytes: z.never().optional() }),
  z.strictObject({ ...baseSite, language: z.literal("rust"), kind: z.literal("mutex-borrow"), atomic: z.literal(false),
    volatile: z.literal(false), operation: z.enum(["begin", "end"]), widthBytes: z.never().optional() }),
  z.strictObject({ ...baseSite, language: z.literal("rust"), kind: z.literal("rust-mutex"), atomic: z.literal(false),
    volatile: z.literal(false), operation: z.enum(["rust-mutex-lock", "rust-mutex-try-lock"]), widthBytes: z.never().optional() }),
  z.strictObject({ ...baseSite, kind: z.literal("heapallocate"), atomic: z.literal(false),
    volatile: z.literal(false), allocator: z.enum(["c-malloc", "rust-global"]),
    operation: z.literal("realloc").optional(), widthBytes: z.literal([1, 2, 4, 8]).optional() }),
  z.strictObject({ ...baseSite, kind: z.literal("heapfree"), atomic: z.literal(false),
    volatile: z.literal(false), allocator: z.enum(["c-malloc", "rust-global"]),
    operation: z.literal("realloc").optional(), provenance: z.enum(["stack", "global"]).optional(),
    widthBytes: z.literal([1, 2, 4, 8]).optional() }),
  z.strictObject({ ...commonSite, kind: z.literal("heapaccess"),
    atomic: z.boolean(), operation: z.enum(["read", "write", "read-write"]) }),
  z.strictObject({ ...baseSite, kind: z.literal("module-load"), atomic: z.literal(false), volatile: z.literal(false),
    operation: z.enum(["dlopen", "dlmopen"]).optional(), widthBytes: z.never().optional() }),
  z.strictObject({ ...baseSite, language: z.literal("rust"), kind: z.literal("indirect-call"),
    atomic: z.literal(false), volatile: z.literal(false), widthBytes: z.never().optional() }),
  z.strictObject({ ...baseSite, kind: z.literal("callsite"), atomic: z.literal(false), volatile: z.literal(false),
    callee: z.string().min(1).max(512), calleeLine: z.number().int().positive(),
    widthBytes: z.literal([1, 2, 4, 8]).optional() }),
  z.strictObject({ ...baseSite, kind: z.literal("atomicfence"), atomic: z.literal(true), volatile: z.literal(false),
    order: z.enum(["acquire", "release", "acq_rel", "seq_cst"]), widthBytes: z.never().optional() }),
  z.strictObject({ ...commonSite, kind: z.literal("comparison"), atomic: z.literal(false),
    volatile: z.literal(false), predicate: ComparisonPredicateSchema }),
  z.strictObject({ ...memorySite, kind: z.enum(["valueread", "valuewrite"]), atomic: z.literal(false) }),
  z.strictObject({ ...memorySite, kind: z.literal("valueread"), atomic: z.literal(true),
    order: z.enum(["monotonic", "acquire", "seq_cst"]) }),
  z.strictObject({ ...memorySite, kind: z.literal("valuewrite"), atomic: z.literal(true),
    order: z.enum(["monotonic", "release", "seq_cst"]) }),
  z.strictObject({ ...memorySite, kind: z.literal("atomiccompareexchange"), atomic: z.literal(true), weak: z.boolean(),
    order: z.enum(["monotonic", "acquire", "release", "acq_rel", "seq_cst"]),
    failureOrder: z.enum(["monotonic", "acquire", "seq_cst"]) }),
  z.strictObject({ ...memorySite, kind: z.literal("atomicrmw"), atomic: z.literal(true),
    operation: z.enum(["exchange", "fetch-add", "fetch-or"]), order: z.enum(["monotonic", "acquire", "release", "acq_rel", "seq_cst"]) }),
]);
const SkippedCompilerSiteSchema = z.strictObject({ language, functionName: z.string().min(1).max(512),
  line: z.number().int().nonnegative(), column: z.number().int().nonnegative(),
  operation: z.enum(["function", "load", "store", "atomic-rmw", "compare-exchange", "atomic-fence", "atomic-pointer-provenance", "memory-intrinsic", "comparison", "heap-access", "rust-global-allocator", "rust-indirect-call", "process-boundary",
    ...pthreadOperations, ...pthreadBarrierOperations, "rust-barrier-wait", ...rustMutexOperations]),
  reason: z.enum(["must-tail", "non-integer", "unsupported-operation", "unsupported-pointer", "unsupported-width", "unsupported-order", "unsupported-control-flow", "not-selected", "analysis-limit", "unsupported-provenance",
    "unresolved-rust-mutex-site", "rust-mutex-resolver-unavailable", "unqualified-rust-mutex-lifecycle", "unsupported-allocator", "unknown-call-target"]) });
const relation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("comparison-guard"), comparisonSite: z.number().int().positive(),
    callSite: z.number().int().positive(), outcome: z.boolean() }),
  z.strictObject({ kind: z.literal("call-return"), callSite: z.number().int().positive(),
    readSite: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("comparison-input"), comparisonSite: z.number().int().positive(),
    inputSite: z.number().int().positive(), operand: z.enum(["left", "right"]) }),
  z.strictObject({ kind: z.literal("load-copy"), readSite: z.number().int().positive(), writeSite: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("guarded-index"), boundSite: z.number().int().positive(),
    accessSite: z.number().int().positive(), predicate: z.enum(["ule", "ult", "uge", "ugt"]),
    strideBytes: z.number().int().min(1).max(4294967295), indexSite: z.number().int().positive().optional() }),
]);
const CompilerInventoryWireSchema = z.strictObject({ sites: z.array(CompilerSiteSchema).max(4096),
  skipped: z.array(SkippedCompilerSiteSchema).max(4096),
  processBoundaryProfiles: z.array(language).min(1).max(2).optional(),
  processBoundaryProfilesV2: z.array(language).min(1).max(2).optional(),
  processProviderEvidence: ProcessProviderEvidenceSchema.optional(),
  runtimeEffects: RuntimeEffectsSchema.optional(),
  closedThreadProfile: z.literal(true).optional(),
  libcThreadProfile: z.literal(true).optional(),
  cThreadCustody: CThreadCustodySchema.optional(),
  cJoinHandleCustody: z.literal(true).optional(),
  cThreadHandoffSites: cThreadHandoffSites.optional(),
  rustPthreadCustodyProfile: RustPthreadCustodyProfileSchema.optional(),
  assertions: z.array(z.strictObject({ line: z.number().int().positive(), column: z.number().int().positive(),
    siteId: z.string().regex(/^g-c-assert-[0-9]+$/), emitted: z.boolean() })).max(128).optional(),
  relations: z.array(relation).max(4096).optional() });
export type CompilerInventory = z.infer<typeof CompilerInventoryWireSchema>;
export const CompilerInventorySchema = CompilerInventoryWireSchema.superRefine(validateCompilerInventory);
export function cThreadSourcesMatch(sources: ReadonlyArray<{ readonly id: string; readonly sha256: string }>,
  custody: CompilerInventory["cThreadCustody"]): boolean {
  return !!custody && sources.find(({ id }) => id === "c")?.sha256 === custody.cSourceSha256 &&
    sources.find(({ id }) => id === "rust")?.sha256 === custody.rustSourceSha256;
}
export type CompilerSite = z.infer<typeof CompilerSiteSchema>;
export type SkippedCompilerSite = z.infer<typeof SkippedCompilerSiteSchema>;

export function isPthreadOperation(operation: string): operation is (typeof pthreadOperations)[number] {
  return pthreadOperations.some((value) => value === operation);
}

export function isPthreadBarrierOperation(operation: string): operation is (typeof pthreadBarrierOperations)[number] {
  return pthreadBarrierOperations.some((value) => value === operation);
}

export function isRustMutexOperation(operation: string): operation is (typeof rustMutexOperations)[number] {
  return rustMutexOperations.some((value) => value === operation);
}

export function isRustIndirectCall(operation: string): operation is "rust-indirect-call" | "rust-mutex-indirect" {
  return operation === "rust-indirect-call" || operation === "rust-mutex-indirect";
}

export function isRustAllocatorOperation(operation: string): operation is "rust-global-allocator" {
  return operation === "rust-global-allocator";
}

export function compilerSkippedSiteId(site: Pick<SkippedCompilerSite, "language" | "operation">, index: number): string {
  const kind = site.operation === "process-boundary" ? "process" : isRustAllocatorOperation(site.operation) ? "heap" : "pthread";
  return `g-${site.language === "c" ? "c" : "r"}-${kind}-skip-${index}`;
}

export function compilerSiteId(site: Pick<CompilerSite, "id" | "kind" | "language" | "widthBytes">): string {
  if (site.kind === "sync") return `g-${site.language === "c" ? "c" : "r"}-sync-${site.id}`;
  if (site.kind === "pthread") return `g-${site.language === "c" ? "c" : "r"}-pthread-${site.id}`;
  if (site.kind === "pthread-barrier") return `g-${site.language === "c" ? "c" : "r"}-pthread-barrier-${site.id}`;
  if (site.kind === "rust-barrier") return `g-r-rust-barrier-${site.id}`;
  if (site.kind === "mutex-borrow") return `g-r-mutex-borrow-${site.id}`;
  if (site.kind === "rust-mutex") return `g-${site.language === "c" ? "c" : "r"}-rust-mutex-${site.id}`;
  if (site.kind === "heapallocate" || site.kind === "heapfree" || site.kind === "heapaccess") {
    const operation = site.kind === "heapallocate" ? "alloc" : site.kind === "heapfree" ? "free" : "access";
    return `g-${site.language === "c" ? "c" : "r"}-heap-${operation}-${site.id}`;
  }
  if (site.kind === "module-load") return `g-${site.language === "c" ? "c" : "r"}-module-load-${site.id}`;
  if (site.kind === "indirect-call") return `g-${site.language === "c" ? "c" : "r"}-indirect-call-${site.id}`;
  if (site.kind === "callsite") return `g-${site.language === "c" ? "c" : "r"}-callsite-${site.id}`;
  if (site.kind === "atomicfence") return `g-${site.language === "c" ? "c" : "r"}-fence-${site.id}`;
  if (site.kind === "comparison") return `g-${site.language === "c" ? "c" : "r"}-comparison-${site.id}`;
  const direction = site.kind === "valueread" ? "read" : site.kind === "valuewrite" ? "write"
    : site.kind === "atomicrmw" ? "rmw" : "cas";
  const suffix = site.widthBytes === 4 ? "" : String(site.widthBytes);
  return `g-${site.language === "c" ? "c" : "r"}-${direction}addr${suffix}-${site.id}`;
}

export function compilerSiteLabel(site: CompilerSite): string {
  if (site.kind === "sync") {
    if (site.operation === "publish") return "Initializer completed";
    if (site.operation === "once") return "pthread_once returned";
    return `Read/write lock · ${site.operation}`;
  }
  if (site.kind === "pthread") return site.operation;
  if (site.kind === "rust-barrier") return "barrier-wait";
  if (site.kind === "mutex-borrow") return site.operation === "begin" ? "Borrow mutex for scoped threads" : "End scoped mutex borrow";
  if (site.kind === "rust-mutex") return site.operation === "rust-mutex-lock" ? "Rust Mutex::lock" : "Rust Mutex::try_lock";
  if (site.kind === "pthread-barrier") return site.operation === "pthread_barrier_init" ? "barrier-init" :
    site.operation === "pthread_barrier_destroy" ? "barrier-destroy" : "barrier-wait";
  if (site.kind === "heapallocate") return site.operation === "realloc" ? "reallocation result" : "heap allocation";
  if (site.kind === "heapfree") return site.operation === "realloc" ? "reallocation attempt" : "heap release";
  if (site.kind === "heapaccess") return `heap ${site.operation} attempt`;
  if (site.kind === "module-load") return "dynamic module load";
  if (site.kind === "indirect-call") return "indirect call attempt";
  if (site.kind === "atomicfence") return `${compilerMemoryOrder(site.order)} fence`;
  return site.kind === "callsite" ? "function call" : site.kind === "comparison" ? "comparison" : site.kind === "valueread" ? `${site.atomic ? "atomic" : "scalar"} read`
    : site.kind === "valuewrite" ? `${site.atomic ? "atomic" : "scalar"} write`
      : site.kind === "atomicrmw" ? `atomic ${site.operation}` : "atomic compare-exchange";
}

export function compilerMemoryOrder(order: "monotonic" | "acquire" | "release" | "seq_cst" | "acq_rel") {
  if (order === "monotonic") return "relaxed";
  if (order === "seq_cst") return "seq-cst";
  if (order === "acq_rel") return "acq-rel";
  return order;
}

export function validCompilerSiteId(site: Pick<CompilerSite, "id" | "language">): boolean {
  return site.language === "c" ? site.id > 1_000_000 && site.id < 2_000_000 : site.id > 2_000_000 && site.id < 3_000_000;
}

export function isCompilerSiteId(value: string): boolean {
  const suffix = value.slice(value.lastIndexOf("-") + 1);
  const id = Number(suffix);
  if (!Number.isInteger(id) || String(id) !== suffix) return false;
  for (const language of ["c", "rust"] as const) {
    if (!validCompilerSiteId({ id, language })) continue;
    for (const kind of ["valueread", "valuewrite", "atomiccompareexchange", "atomicrmw", "atomicfence", "comparison", "callsite", "module-load", "indirect-call", "heapallocate", "heapfree", "heapaccess", "pthread", "pthread-barrier", "rust-barrier", "rust-mutex", "mutex-borrow", "sync"] as const) {
      for (const widthBytes of [1, 2, 4, 8] as const) {
        if (compilerSiteId({ id, language, kind, widthBytes }) === value) return true;
      }
    }
  }
  return false;
}
