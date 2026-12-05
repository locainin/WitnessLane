#include <algorithm>
#include <cassert>
#include <cerrno>
#include <cstdlib>
#include <fcntl.h>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>
#include <linux/sched.h>
#include <sys/syscall.h>

#include "llvm/ADT/DenseSet.h"
#include "llvm/ADT/PostOrderIterator.h"
#include "llvm/ADT/SmallPtrSet.h"
#include "llvm/ADT/SCCIterator.h"
#include "llvm/ADT/ScopeExit.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/Analysis/ConstantFolding.h"
#include "llvm/Analysis/ValueTracking.h"
#include "llvm/Demangle/Demangle.h"
#include "llvm/IRReader/IRReader.h"
#include "llvm/Support/MD5.h"
#include "llvm/Support/SHA256.h"
#include "llvm/Support/SourceMgr.h"
#include "llvm/Support/Path.h"
#include "llvm/IR/CFG.h"
#include "llvm/IR/DebugInfoMetadata.h"
#include "llvm/IR/Dominators.h"
#include "llvm/IR/GlobalAlias.h"
#include "llvm/IR/IRBuilder.h"
#include "llvm/IR/IntrinsicInst.h"
#include "llvm/IR/Instructions.h"
#include "llvm/IR/Module.h"
#include "llvm/IR/PassManager.h"
#include "llvm/Passes/PassBuilder.h"
#include "llvm/Plugins/PassPlugin.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/raw_ostream.h"
#include "llvm/TargetParser/Triple.h"
#include "llvm/Transforms/Utils/BasicBlockUtils.h"
#include "llvm/Transforms/Utils/Cloning.h"
#include "llvm/Transforms/Utils/PromoteMemToReg.h"

using namespace llvm;

namespace {
constexpr unsigned siteLimit = 4096;

#include "threads/rust-mutex.h"
#include "heap/model.h"
#include "threads/sync.h"
#include "process/provider.h"
#include "process/targets.h"
#include "threads/profile.h"
#include "heap/pointer-proof.h"
#include "threads/handoffs.h"
#include "threads/mixed-custody.h"
#include "process/recorder.h"
#include "heap/transfers.h"
#include "heap/analysis.h"
#include "process/mixed.h"

struct ObserverPass : PassInfoMixin<ObserverPass> {
  PreservedAnalyses run(Module &module, ModuleAnalysisManager &) {
    const char *sourceFile = std::getenv("WL_OBSERVER_SOURCE");
    const char *language = std::getenv("WL_OBSERVER_LANGUAGE");
    const char *observerMode = std::getenv("WL_OBSERVER_MODE");
    if (!sourceFile || !language || (StringRef(language) != "c" && StringRef(language) != "rust"))
      report_fatal_error("observer source and language are required");
    if (!observerMode || StringRef(observerMode) != "memory")
      report_fatal_error("observer requires compiler memory mode");
    if (StringRef(language) == "c") checkNakedPreflight(module);
    const auto processSummaries = processEffectSummary(sourceFile);
    const char *mixedSelection = std::getenv("WL_PROCESS_MIXED");
    const bool mixedProcess = mixedSelection && StringRef(mixedSelection) == "1";
    if (mixedSelection && !mixedProcess) report_fatal_error("mixed process selection is invalid");
    std::optional<MixedProcessAnalysis> mixedAnalysis;
    SingleProcessAnalysis singleAnalysis;
    std::vector<ProcessObligation> processObligations;
    std::string mixedCRows, mixedRustRows, mixedCPeerRows, mixedRustPeerRows;
    if (mixedProcess) {
      mixedAnalysis = mixedProcessAnalyze(module, sourceFile, language, processSummaries);
      if (mixedAnalysis->closed) {
        SmallString<256> cSource(sys::path::parent_path(sourceFile)), rustSource(sys::path::parent_path(sourceFile));
        sys::path::append(cSource, "source.c");
        sys::path::append(rustSource, "source.rs");
        mixedCRows = mixedProcessRows(mixedAnalysis->c, cSource, "c", processSummaries);
        mixedRustRows = mixedProcessRows(mixedAnalysis->rust, rustSource, "rust", processSummaries);
        mixedCPeerRows = mixedProcessPeerRows(mixedAnalysis->cPeers, "c");
        mixedRustPeerRows = mixedProcessPeerRows(mixedAnalysis->rustPeers, "rust");
        processObligations = StringRef(language) == "c" ? mixedAnalysis->c : mixedAnalysis->rust;
      }
    } else {
      singleAnalysis = rejectSharedProcessControl(module, StringRef(language) == "c",
        StringRef(language) == "c" && mixedTrustedHeader(module, sourceFile), processSummaries);
      processObligations = std::move(singleAnalysis.obligations);
    }
    const char *focusEnv = std::getenv("WL_OBSERVER_FOCUS");
    StringRef focus = focusEnv ? StringRef(focusEnv) : StringRef("all");
    const bool atomicOnly = focus == "atomic";
    const bool focusedLines = focus.consume_front("source-lines:");
    std::set<unsigned> lines;
    if (focusedLines && !focus.empty()) {
      SmallVector<StringRef, 64> parts;
      focus.split(parts, ',');
      if (parts.size() > 2000) report_fatal_error("observer focus has too many lines");
      for (StringRef part : parts) {
        unsigned line = 0;
        if (part.empty() || part.getAsInteger(10, line) || !line || line > 2000)
          report_fatal_error("observer focus has an invalid line");
        lines.insert(line);
      }
    }
    if (!focusedLines && !atomicOnly && focus != "all") report_fatal_error("observer focus is invalid");
    struct AssertionSite { unsigned line; unsigned column; unsigned offset; bool emitted; };
    std::vector<AssertionSite> assertions;
    if (const char *selection = std::getenv("WL_ASSERT_SITES"); selection && *selection) {
      if (StringRef(language) != "c") report_fatal_error("assertion sites require C source");
      SmallVector<StringRef, 32> entries;
      StringRef(selection).split(entries, ',');
      if (entries.size() > 128) report_fatal_error("too many assertion sites");
      for (StringRef entry : entries) {
        SmallVector<StringRef, 3> fields;
        entry.split(fields, ':');
        unsigned line = 0, column = 0, offset = 0;
        if (fields.size() != 3 || fields[0].getAsInteger(10, line) || !line ||
            fields[1].getAsInteger(10, column) || !column ||
            fields[2].getAsInteger(10, offset) || offset > 65536) report_fatal_error("invalid assertion site");
        for (const auto &existing : assertions) {
          if ((existing.line == line && existing.column == column) || existing.offset == offset)
            report_fatal_error("duplicate assertion site");
        }
        assertions.push_back({line, column, offset, false});
      }
    }
    std::unique_ptr<raw_fd_ostream> inventoryFile;
    if (const char *path = std::getenv("WL_OBSERVER_INVENTORY")) {
      std::error_code error;
      inventoryFile = std::make_unique<raw_fd_ostream>(path, error, sys::fs::OF_Text);
      if (error) report_fatal_error("observer inventory could not be opened");
    }
    raw_ostream &inventory = inventoryFile ? static_cast<raw_ostream &>(*inventoryFile) : errs();

    if (mixedProcess) {
      if (mixedAnalysis->closed) {
        inventory << (StringRef(language) == "c" ? mixedCRows : mixedRustRows);
        inventory << (StringRef(language) == "c" ? mixedCPeerRows : mixedRustPeerRows);
      }
    } else if (singleAnalysis.closed && !processObligations.empty()) {
      const auto sourceHash = mixedSourceHash(sourceFile);
      if (!sourceHash) report_fatal_error("process provider source identity is unavailable");
      unsigned ordinal = 0;
      for (const ProcessObligation &obligation : processObligations) {
        const ProcessProviderEffect &provider = *obligation.provider;
        json::Array arguments, callbacks;
        for (const auto &argument : provider.arguments) arguments.push_back(argument);
        for (size_t index = 0; index < provider.callbacks.size(); ++index) {
          const ProcessCallbackEffect &callback = provider.callbacks[index];
          json::Array roles, targets;
          for (const auto &role : callback.arguments) roles.push_back(role);
          for (const auto &name : obligation.callbackTargets[index]) targets.push_back(name);
          callbacks.push_back(json::Object{{"argument", callback.argument}, {"dispatch", "direct"},
            {"abi", "sysv-amd64"}, {"arguments", std::move(roles)}, {"returns", callback.returns}, {"targets", std::move(targets)}});
        }
        const DILocation *location = obligation.call->getDebugLoc().get();
        const char *debugSource = std::getenv("WL_OBSERVER_DEBUG_SOURCE");
        const bool unitLocation = location && mixedSourceMatches(location->getFile(),
          debugSource && *debugSource ? debugSource : sourceFile);
        json::Object metadata{{"version", 1}, {"siteId", (Twine("provider-") + language + "-" + Twine(++ordinal)).str()},
          {"language", language}, {"sourceSha256", *sourceHash}, {"summarySha256", processSummaries.digest},
          {"inventorySha256", nullptr}, {"callKind", "direct"}, {"symbol", provider.name}, {"abi", provider.abi},
          {"symbolVersion", provider.symbolVersion}, {"effect", provider.effect},
          {"provider", json::Object{{"class", provider.providerClass}, {"buildId", provider.providerIdentity},
            {"objectSha256", provider.providerSha256}}}, {"arguments", std::move(arguments)},
          {"returns", provider.returns}, {"callbacks", std::move(callbacks)},
          {"functionName", obligation.call->getFunction()->getName().str()},
          {"locationSource", unitLocation ? json::Value("compiled-unit") : json::Value(nullptr)},
          {"line", location ? location->getLine() : 0U}, {"column", location ? location->getColumn() : 0U}};
        inventory << "WL_PROCESS_PROVIDER_OBLIGATION " << json::Value(std::move(metadata)) << "\n";
      }
    }

    bool authoredObserverSymbols = false;
    for (const GlobalValue &value : module.global_values())
      if (value.getName().starts_with("__wl_")) authoredObserverSymbols = true;
    LLVMContext &context = module.getContext();
    auto *u32 = Type::getInt32Ty(context);
    auto *u64 = Type::getInt64Ty(context);
    auto memoryHook = module.getOrInsertFunction("__wl_record_memory", Type::getVoidTy(context), u32, u32, u32, u64, u64);
    auto compareHook = module.getOrInsertFunction("__wl_record_compare_exchange", Type::getVoidTy(context),
      u32, u32, u64, u64, u64, u64, u32, u32, u32, u32);
    auto rmwHook = module.getOrInsertFunction("__wl_record_atomic_rmw", Type::getVoidTy(context),
      u32, u32, u32, u64, u64, u64, u64, u32);
    auto predicateHook = module.getOrInsertFunction("__wl_record_comparison", Type::getVoidTy(context),
      u32, u32, u32, u64, u64, u32);
    auto callsiteHook = module.getOrInsertFunction("__wl_record_callsite", Type::getVoidTy(context), u32);
    auto indirectCallHook = module.getOrInsertFunction("__wl_record_indirect_call", Type::getVoidTy(context), u32, u64);
    auto moduleLoadHook = module.getOrInsertFunction("__wl_record_module_load", Type::getVoidTy(context), u32, u32, u64);
    auto heapAllocateHook = module.getOrInsertFunction("__wl_heap_allocate", u64, u32, u64, u64, u32, u32);
    auto heapFreeAttemptHook = module.getOrInsertFunction("__wl_heap_free_attempt", u64, u32, u64, u64, u32);
    auto heapFreeCompleteHook = module.getOrInsertFunction("__wl_heap_free_complete", Type::getVoidTy(context), u32, u64, u32);
    auto heapReallocAttemptHook = module.getOrInsertFunction("__wl_heap_realloc_attempt", u64, u32, u64, u64, u64, u32);
    auto heapReallocResultHook = module.getOrInsertFunction("__wl_heap_realloc_result", u64, u32, u32, u64, u64, u64, u64, u64, u64, u32);
    auto heapAccessHook = module.getOrInsertFunction("__wl_heap_access", Type::getVoidTy(context), u32, u64, u64, u32, u32, u32, u32);
    auto rustAllocEnterHook = module.getOrInsertFunction("__wl_rust_alloc_enter", u64, u32, u32);
    auto rustAllocLeaveHook = module.getOrInsertFunction("__wl_rust_alloc_leave", Type::getVoidTy(context), u64);
    auto rustHeapAllocateHook = module.getOrInsertFunction("__wl_rust_heap_allocate", Type::getVoidTy(context), u64, u64, u64);
    auto rustHeapFreeAttemptHook = module.getOrInsertFunction("__wl_rust_heap_free_attempt", u64, u64, u64, u64);
    auto rustHeapFreeCompleteHook = module.getOrInsertFunction("__wl_rust_heap_free_complete", Type::getVoidTy(context), u64);
    auto rustHeapReallocAttemptHook = module.getOrInsertFunction("__wl_rust_heap_realloc_attempt", u64, u64, u64, u64);
    auto rustHeapReallocResultHook = module.getOrInsertFunction("__wl_rust_heap_realloc_result", Type::getVoidTy(context), u64, u64, u64, u64);
    unsigned nextSite = StringRef(language) == "c" ? 1000000 : 2000000;
    unsigned count = 0;
    unsigned skipped = 0;
    const char *debugSource = std::getenv("WL_OBSERVER_DEBUG_SOURCE");
    auto sourceMatches = [&](const DIFile *file) {
      if (!file) return false;
      std::string name = file->getFilename().str();
      if (!name.empty() && name.front() != '/') name = (file->getDirectory() + "/" + name).str();
      return name == (debugSource && *debugSource ? debugSource : sourceFile);
    };
    bool libcThreadProfile = false;
    bool closedThreadCertified = false;
    if (!focusedLines && !atomicOnly && StringRef(language) == "c" &&
        closedCThreadProfile(module, sourceMatches, libcThreadProfile)) {
      const char *libcProfile = std::getenv("WL_OBSERVER_C_THREAD_PROFILE");
      const bool profileDisabled = libcProfile && StringRef(libcProfile) == "0";
      auto handoffs = cThreadHandoffs(module, nullptr, false, sourceMatches);
      DenseSet<const CallBase *> guards;
      Function *main = module.getFunction("main");
      const bool helperProof = main && handoffs && mixedTrustedHeader(module, sourceFile) &&
        mixedCGuards(module, *main, *handoffs, guards);
      if (helperProof && !profileDisabled && (!libcThreadProfile || (libcProfile && StringRef(libcProfile) == "1"))) {
        if (libcThreadProfile) {
          IRBuilder<> before(&*main->getEntryBlock().getFirstInsertionPt());
          auto qualify = module.getOrInsertFunction("witness_qualify_thread_libc", Type::getVoidTy(context));
          before.CreateCall(qualify);
        }
        inventory << "WL_THREAD_PROFILE {\"closedThreadProfile\":true";
        if (libcThreadProfile) inventory << ",\"libcThreadProfile\":true";
        inventory << "}\n";
        closedThreadCertified = true;
      }
    }

    auto site = [&](StringRef kind, const Function &function, unsigned line, unsigned column,
                    int parameter, bool isAtomic, bool isVolatile, unsigned widthBytes = 0,
                    StringRef ordering = "", StringRef failureOrdering = "", StringRef operation = "", bool weak = false,
                    StringRef predicate = "", StringRef callee = "", unsigned calleeLine = 0,
                    Value *storageAddress = nullptr, StringRef closedSite = "", unsigned rustCustody = 0,
                    StringRef allocator = "c-malloc") -> unsigned {
      if (count++ >= siteLimit) report_fatal_error("observer site limit exceeded");
      unsigned id = ++nextSite;
      json::Object metadata{{"id", id}, {"kind", kind.str()}, {"language", language},
        {"functionName", function.getName().str()}, {"line", line}, {"column", column},
        {"atomic", isAtomic}, {"volatile", isVolatile}};
      if (parameter >= 0) metadata["parameter"] = parameter;
      if (widthBytes) metadata["widthBytes"] = widthBytes;
      if (!ordering.empty()) metadata["order"] = ordering.str();
      if (!operation.empty()) metadata["operation"] = operation.str();
      if (kind == "pthread" || kind == "pthread-barrier") metadata["abi"] = "c";
      if (!closedSite.empty()) metadata[operation == "pthread_mutex_init" ? "closedInitSite" :
        operation == "pthread_mutex_unlock" ? "closedUnlockSite" :
        operation == "pthread_mutex_destroy" ? "closedDestroySite" : "closedLockSite"] = closedSite.str();
      if (rustCustody) metadata["rustPthreadCustody"] = rustCustody;
      if (kind == "heapallocate" || kind == "heapfree") metadata["allocator"] = allocator.str();
      if (!predicate.empty()) metadata["predicate"] = predicate.str();
      if (!callee.empty()) {
        metadata["callee"] = callee.str();
        metadata["calleeLine"] = calleeLine;
      }
      if (!failureOrdering.empty()) {
        metadata["failureOrder"] = failureOrdering.str();
        metadata["weak"] = weak;
      }
      if (auto storage = staticStorage(storageAddress, widthBytes, module.getDataLayout())) {
        metadata["storage"] = std::move(*storage);
      }
      inventory << "WL_SITE " << json::Value(std::move(metadata)) << "\n";
      return id;
    };

    auto skipNamed = [&](StringRef function, unsigned line, unsigned column, StringRef operation, StringRef reason) {
      if (skipped++ >= siteLimit) report_fatal_error("observer skipped site limit exceeded");
      json::Object metadata{{"language", language}, {"functionName", function.str()},
        {"line", line}, {"column", column}, {"operation", operation.str()}, {"reason", reason.str()}};
      inventory << "WL_SKIP " << json::Value(std::move(metadata)) << "\n";
    };
    auto skip = [&](const Function &function, unsigned line, unsigned column, StringRef operation, StringRef reason) {
      skipNamed(function.getName(), line, column, operation, reason);
    };

    // Header and generated bodies can contain calls without an authored location
    bool unmappedProcessBoundary = false;
    bool processTraversalLimited = false;
    DenseSet<const Function *> reachable;
    if (StringRef(language) == "rust") {
      SmallVector<const Function *, 32> pending;
      for (const Function &function : module) {
        const auto *subprogram = function.getSubprogram();
        if (!function.isDeclaration() && subprogram && sourceMatches(subprogram->getFile()) && reachable.insert(&function).second)
          pending.push_back(&function);
      }
      unsigned work = siteLimit * 64;
      for (size_t index = 0; index < pending.size() && !unmappedProcessBoundary; ++index) {
        for (const BasicBlock &block : *pending[index]) for (const Instruction &instruction : block) {
          if (!work) { processTraversalLimited = true; unmappedProcessBoundary = true; break; }
          --work;
          const auto *call = dyn_cast<CallBase>(&instruction);
          const auto *target = call ? dyn_cast<Function>(call->getCalledOperand()->stripPointerCastsAndAliases()) : nullptr;
          if (target && !target->isDeclaration() && reachable.insert(target).second) pending.push_back(target);
        }
      }
    }
    for (const Function &function : module) {
      if (unmappedProcessBoundary) break;
      const auto *subprogram = function.getSubprogram();
      if (function.isDeclaration() || (subprogram && sourceMatches(subprogram->getFile()))) continue;
      for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
        const auto *call = dyn_cast<CallBase>(&instruction);
        // Unreachable generic dispatch does not imply an escape from authored code
        if (call && (StringRef(language) == "c" || reachable.contains(&function) || call->isInlineAsm() ||
            isa<Function>(call->getCalledOperand()->stripPointerCastsAndAliases())) && processBoundaryCall(*call)) unmappedProcessBoundary = true;
      }
      if (unmappedProcessBoundary) break;
    }
    // A named process function can be passed into otherwise unlocated dispatch code
    for (const Function &function : module) {
      if (unmappedProcessBoundary) break;
      if (!processBoundaryName(function.getName())) continue;
      for (const Use &use : function.uses()) {
        const auto *call = dyn_cast<CallBase>(use.getUser());
        if (!call || !call->isCallee(&use)) { unmappedProcessBoundary = true; break; }
      }
    }
    if (unmappedProcessBoundary) skipNamed("<unmapped>", 0, 0, "process-boundary",
      processTraversalLimited ? "analysis-limit" : "unsupported-operation");

    HeapTransfers transfers;
    std::unique_ptr<Module> transferPeer;
    std::unique_ptr<Module> transferRuntime;
    const char *peerPath = std::getenv("WL_OBSERVER_PEER_IR");
    if (!focusedLines && !atomicOnly && !authoredObserverSymbols) {
      const char *runtimePath = std::getenv("WL_OBSERVER_RUNTIME_IR");
      if (peerPath) transferPeer = heapTransferIR(module, peerPath, sourceFile);
      if (runtimePath) transferRuntime = heapTransferIR(module, runtimePath, sourceFile);
      if (transferPeer) {
        SmallString<256> peerSource(sys::path::parent_path(sourceFile));
        sys::path::append(peerSource, StringRef(language) == "c" ? "source.rs" : "source.c");
        transfers = heapTransfers(module, *transferPeer, transferRuntime.get(), sourceMatches, peerSource);
      }
    }
    DenseSet<const Instruction *> qualifiedCreates;
    const char *threadProfile = std::getenv("WL_OBSERVER_THREAD_HANDOFF_PROFILE");
    if (!focusedLines && !atomicOnly && !authoredObserverSymbols && StringRef(language) == "c" && threadProfile &&
        (StringRef(threadProfile) == "single" || StringRef(threadProfile) == "mixed")) {
      const bool mixed = StringRef(threadProfile) == "mixed";
      if (auto handoffs = cThreadHandoffs(module, transferPeer.get(), mixed, sourceMatches)) {
        if (!closedThreadCertified) if (auto proof = cThreadCustody(module, mixed ? transferPeer.get() : nullptr,
            mixed ? transferRuntime.get() : nullptr, *handoffs, sourceMatches, sourceFile)) {
          Function *main = module.getFunction("main");
          IRBuilder<> before(&*main->getEntryBlock().getFirstInsertionPt());
          before.CreateCall(module.getOrInsertFunction("witness_qualify_c_thread_libc", Type::getVoidTy(context)));
          json::Object receipt{{"cSourceSha256", proof->cSourceSha256}};
          if (!proof->rustSourceSha256.empty()) receipt["rustSourceSha256"] = proof->rustSourceSha256;
          inventory << "WL_C_THREAD_CUSTODY " << json::Value(std::move(receipt)) << "\n";
        }
        qualifyCThreadHandoffs(module, *handoffs, inventory, qualifiedCreates);
      }
    }
    HeapThreadTransfers threadTransfers;
    if (threadProfile && (StringRef(threadProfile) == "single" || StringRef(threadProfile) == "mixed") && !qualifiedCreates.empty())
      threadTransfers = heapThreadTransfers(module, qualifiedCreates, transfers, sourceMatches,
        StringRef(threadProfile) == "single" && !std::getenv("WL_OBSERVER_PEER_IR") && !std::getenv("WL_OBSERVER_RUNTIME_IR"));
    std::optional<MixedScope> heapScope;
    if (StringRef(language) == "rust" && transferRuntime && heapTransferModuleSafe(module) && (!peerPath ||
        (transferPeer && heapTransferModuleSafe(*transferPeer) && llvm::none_of(transferPeer->global_values(),
          [](const GlobalValue &value) { return value.getName().starts_with("__wl_"); })))) {
      SmallString<256> runtimeSource(sys::path::parent_path(sourceFile));
      sys::path::append(runtimeSource, "witness.rs");
      const auto hash = mixedSourceHash(runtimeSource);
      if (hash && *hash == witnessRuntimeSha256)
        heapScope = mixedScope(transferPeer ? *transferPeer : module, module, *transferRuntime, runtimeSource);
    }
    // Check the authored modules before creating internal aliases for borrowed pointers
    makeHeapBorrowEntries(module, transfers);
    auto heapTransferSame = module.getOrInsertFunction("__wl_heap_transfer_same", u32, u64, u64);
    auto heapTransferUnavailable = module.getOrInsertFunction("__wl_heap_transfer_unavailable", Type::getVoidTy(context));
    auto heapTransferAccess = module.getOrInsertFunction("__wl_heap_transfer_access", Type::getVoidTy(context), u32, u64, u64, u64, u32, u32, u32, u32);
    auto heapThreadAvailable = module.getOrInsertFunction("__wl_heap_thread_available", u64, u64);
    auto heapThreadBorrowOrigin = module.getOrInsertFunction("__wl_heap_thread_borrow_origin", u64, PointerType::get(context, 0));
    auto heapThreadFree = module.getOrInsertFunction("__wl_heap_thread_free_attempt", u64, u32, u64, u32);
    auto heapThreadAccess = module.getOrInsertFunction("__wl_heap_thread_access", Type::getVoidTy(context), u32, u64, u32, u32, u32, u32);

    // Only checked local core bodies may carry an allocation through a wrapper
    DenseMap<const Instruction *, RustHeapWrapper> wrappers;
    if (StringRef(language) == "rust" && !atomicOnly && !authoredObserverSymbols) {
      SmallVector<CallBase *, 32> candidates;
      for (Function &function : module) {
        const auto *subprogram = function.getSubprogram();
        if (!subprogram || !sourceMatches(subprogram->getFile())) continue;
        for (BasicBlock &block : function) for (Instruction &instruction : block)
          if (auto *call = dyn_cast<CallBase>(&instruction)) candidates.push_back(call);
      }
      RustHeapWrapperCache cache;
      for (CallBase *call : candidates)
        if (auto proof = rustHeapWrapper(*call, cache)) wrappers[call] = *proof;
    }

    // Prove authored pointer effects before hooks change the bodies of local helpers
    DenseMap<Function *, HeapPlan> heapPlans;
    for (Function &function : module) {
      if (function.isDeclaration() || function.getName().starts_with("__witnesslane_check_eq_")) continue;
      const auto *subprogram = function.getSubprogram();
      if (subprogram && sourceMatches(subprogram->getFile()))
        heapPlans[&function] = heapPlan(function, transfers, threadTransfers, wrappers, transferRuntime.get(), transferPeer.get(),
                                        heapScope ? &*heapScope : nullptr);
    }

    if (StringRef(language) == "rust" &&
        (std::getenv("WL_RUST_MUTEX_SITES") || std::getenv("WL_RUST_MUTEX_UNAVAILABLE"))) {
      observeRustMutexes(module, sourceMatches, [&](const Function &function, unsigned line, unsigned column, StringRef operation) {
        return site("rust-mutex", function, line, column, -1, false, false, 0, "", "", operation);
      }, skipNamed);
    }

    const bool closedMutexEligible = StringRef(language) == "c" && !containsInlineAssembly(module);
    DenseMap<const Value *, bool> mutexCustody;
    const char *entryPath = std::getenv("WL_RUST_INERT_C_IR");
    const bool rustUnit = StringRef(language) == "rust";
    if (rustUnit && llvm::any_of(module, [](const Function &function) {
          return !function.isDeclaration() && rustAllocatorFamily(function);
        })) inventory << "WL_RUST_GLOBAL_ALLOCATOR\n";
    const auto rustAllocator = rustUnit ? rustAllocatorGraph(module) : RustAllocatorGraph{{}, {}, {}, false, true};
    const auto inertC = rustUnit && entryPath ? inertCCompanion(module, entryPath) : std::nullopt;
    const auto rustCustody = rustUnit && (!entryPath || inertC)
      ? rustPthreadCustody(module, sourceMatches) : DenseMap<const CallBase *, unsigned>();
    if (!rustCustody.empty()) {
      inventory << "WL_RUST_PTHREAD_PROFILE {\"compiler\":\"" << rustCompilerCommit << "\",\"proof\":\"boxed-pthread-v1\"";
      if (inertC) inventory << ",\"inertC\":{\"sourcePath\":\"source.c\",\"irPath\":\"c.observed.ll\",\"sourceSha256\":\""
        << inertC->sourceSha256 << "\",\"irSha256\":\"" << inertC->irSha256 << "\"}";
      inventory << "}\n";
    }
    // Mark only calls that actually execute, before an operation can leave the process group
    bool boundaryAddressTaken = false;
    for (const Function &function : module) {
      const StringRef name = function.getName();
      if (!processBoundaryName(name) && name != "dlopen" && name != "dlmopen") continue;
      for (const Use &use : function.uses()) {
        const auto *call = dyn_cast<CallBase>(use.getUser());
        if (!call || !call->isCallee(&use)) { boundaryAddressTaken = true; break; }
      }
      if (boundaryAddressTaken) break;
    }
    SmallVector<CallBase *, 64> processCalls;
    SmallVector<CallBase *, 64> indirectBoundaryChecks;
    bool unmarkableProcessBoundary = unmappedProcessBoundary || !module.getModuleInlineAsm().empty();
    for (Function &function : module) {
      if (function.isDeclaration()) continue;
      const auto *subprogram = function.getSubprogram();
      const bool authored = subprogram && sourceMatches(subprogram->getFile());
      for (BasicBlock &block : function) for (Instruction &instruction : block) {
        auto *call = dyn_cast<CallBase>(&instruction);
        if (!call) continue;
        const auto *target = dyn_cast<Function>(call->getCalledOperand()->stripPointerCastsAndAliases());
        const bool loader = target && (target->getName() == "dlopen" || target->getName() == "dlmopen");
        const bool boundary = loader || ((StringRef(language) == "c" || authored || reachable.contains(&function) ||
            processTraversalLimited || call->isInlineAsm() || target) && processBoundaryCall(*call));
        if (!boundary) continue;
        // A naked function cannot safely call the marker using the normal ABI
        if (function.hasFnAttribute(Attribute::Naked)) unmarkableProcessBoundary = true;
        else if (!target && !call->isInlineAsm() && !boundaryAddressTaken) indirectBoundaryChecks.push_back(call);
        else processCalls.push_back(call);
      }
    }
    if (!processCalls.empty()) {
      if (module.getNamedValue("__wl_mark_process_boundary")) report_fatal_error("reserved process boundary symbol");
      auto marker = module.getOrInsertFunction("__wl_mark_process_boundary", Type::getVoidTy(context));
      cast<Function>(marker.getCallee())->setVisibility(GlobalValue::HiddenVisibility);
      for (CallBase *call : processCalls) {
        IRBuilder<> before(call);
        before.CreateCall(marker);
      }
    }
    if (!indirectBoundaryChecks.empty()) {
      if (module.getNamedValue("__wl_check_indirect_boundary")) report_fatal_error("reserved process boundary symbol");
      auto *voidPtr = PointerType::getUnqual(context);
      auto checker = module.getOrInsertFunction("__wl_check_indirect_boundary", Type::getVoidTy(context), voidPtr);
      cast<Function>(checker.getCallee())->setVisibility(GlobalValue::HiddenVisibility);
      for (CallBase *call : indirectBoundaryChecks) {
        IRBuilder<> before(call);
        Value *callee = call->getCalledOperand();
        if (callee->getType() != voidPtr) callee = before.CreatePointerCast(callee, voidPtr);
        before.CreateCall(checker, {callee});
      }
    }
    if (!mixedProcess && singleAnalysis.closed && !unmarkableProcessBoundary && processObligations.empty())
      inventory << "WL_PROCESS_BOUNDARY_PROFILE {\"version\":1}\n";
    if (!module.getModuleInlineAsm().empty()) skipNamed("<module>", 0, 0, "process-boundary", "unsupported-control-flow");
    unsigned pthreadWork = siteLimit * 16;
    for (Function &function : module) {
      // Generated check forwarding code does not describe authored memory accesses
      if (function.isDeclaration() || function.getName().starts_with("__witnesslane_check_eq_")) continue;
      auto *subprogram = function.getSubprogram();
      if (!subprogram || !sourceMatches(subprogram->getFile())) continue;
      if (!rustAllocator.complete) skip(function, subprogram->getLine(), 0, "rust-global-allocator", "analysis-limit");

      std::vector<Instruction *> original;
      std::set<std::pair<unsigned, unsigned>> allocatorLocations;
      AllocaInst *rustAllocSlot = nullptr;
      DenseSet<BasicBlock *> rustAllocUnwinds;
      bool mustTail = false;
      // Walk reachable blocks in reverse post-order so every dominating allocation is visited first
      SmallPtrSet<BasicBlock *, 32> visitedBlocks;
      ReversePostOrderTraversal<Function *> rpot(&function);
      for (BasicBlock *block : rpot) {
        visitedBlocks.insert(block);
        for (Instruction &instruction : *block) {
          original.push_back(&instruction);
          if (auto *call = dyn_cast<CallInst>(&instruction); call && call->isMustTailCall()) mustTail = true;
        }
      }
      // Still scan unreachable blocks for musttail calls and static site inventory
      for (BasicBlock &block : function) {
        if (visitedBlocks.contains(&block)) continue;
        for (Instruction &instruction : block) {
          original.push_back(&instruction);
          if (auto *call = dyn_cast<CallInst>(&instruction); call && call->isMustTailCall()) mustTail = true;
        }
      }
      // This inventory also applies when focus settings or musttail prevent probes
      for (Instruction *instruction : original) {
        const auto *call = dyn_cast<CallBase>(instruction);
        if (!call || !processBoundaryCall(*call)) continue;
        const DILocation *source = instruction->getDebugLoc().get();
        while (source && !sourceMatches(source->getFile())) source = source->getInlinedAt();
        skip(function, source ? source->getLine() : subprogram->getLine(), source ? source->getColumn() : 0,
          "process-boundary", function.hasFnAttribute(Attribute::Naked) ? "unsupported-control-flow" : "unsupported-operation");
      }
      // A hook between a musttail call and return would invalidate the module
      if (mustTail) {
        if (rustUnit && rustAllocator.complete && rustAllocator.reachable.contains(&function))
          skip(function, subprogram->getLine(), 0, "rust-global-allocator", "unsupported-allocator");
        skip(function, subprogram->getLine(), 0, "function", "must-tail");
        continue;
      }
      HeapPlan heap = std::move(heapPlans[&function]);
      std::unique_ptr<DominatorTree> pthreadDominators;
      DenseMap<Instruction *, Value *> allocationTokens;
      DenseSet<Instruction *> borrowedUses;
      DenseSet<Instruction *> threadUses;
      if (auto found = threadTransfers.uses.find(&function); found != threadTransfers.uses.end()) {
        for (Instruction *use : found->second) threadUses.insert(use);
      }
      if (auto found = transfers.accesses.find(&function); found != transfers.accesses.end()) {
        for (Instruction *access : found->second) borrowedUses.insert(access);
      }
      DenseSet<Instruction *> neededAllocations;
      DenseSet<Instruction *> neededFrees;
      if (focusedLines && !atomicOnly) {
        DenseMap<Instruction *, SmallVector<Instruction *, 4>> lifetimes;
        for (const auto &entry : heap.origins) {
          auto *call = dyn_cast<CallInst>(entry.first);
          if (cAllocatorCall(call, "free") || cAllocatorCall(call, "realloc"))
            lifetimes[entry.second].push_back(entry.first);
        }
        SmallVector<Instruction *, 16> pending;
        auto need = [&](Instruction *allocation) {
          if (allocation && neededAllocations.insert(allocation).second) pending.push_back(allocation);
        };
        // Seed only selected operations with a proved local allocation
        for (Instruction *instruction : original) {
          const auto *location = instruction->getDebugLoc().get();
          if (!location || !sourceMatches(location->getFile()) || !lines.count(location->getLine())) continue;
          if (heap.allocations.count(instruction)) need(instruction);
          need(heap.origins.lookup(instruction));
        }
        while (!pending.empty()) {
          Instruction *allocation = pending.pop_back_val();
          // Reallocations join the old and new lifetimes in both directions
          need(heap.origins.lookup(allocation));
          for (Instruction *use : lifetimes[allocation]) {
            if (heap.allocations.count(use)) need(use);
            else neededFrees.insert(use);
          }
        }
      }

      for (Instruction *instruction : original) {
        if (isa<ReturnInst>(instruction)) {
          continue;
        }
        Value *wrappedAddress = nullptr;
        Value *wrappedValue = nullptr;
        unsigned wrappedKind = 0;
        auto *call = dyn_cast<CallBase>(instruction);
        const bool wrappedVolatile = call && StringRef(language) == "rust" &&
          rustVolatileCall(*call, wrappedAddress, wrappedValue, wrappedKind);
        const DILocation *location = instruction->getDebugLoc().get();
        const Function *allocatorTarget = call ? call->getCalledFunction() : nullptr;
        if (rustUnit && allocatorTarget && rustAllocator.reachable.contains(allocatorTarget)) {
          const DILocation *source = location;
          while (source && !sourceMatches(source->getFile())) source = source->getInlinedAt();
          if (source) {
            const bool selected = !atomicOnly && (!focusedLines || lines.count(source->getLine()));
            if (rustAllocator.customAllocator || !rustAllocator.complete) {
              if (allocatorLocations.insert({source->getLine(), source->getColumn()}).second) {
                skip(function, source->getLine(), source->getColumn(), "rust-global-allocator",
                  selected ? "unsupported-allocator" : "not-selected");
              }
            } else if (!selected) {
              if (allocatorLocations.insert({source->getLine(), source->getColumn()}).second) {
                skip(function, source->getLine(), source->getColumn(), "rust-global-allocator", "not-selected");
              }
            } else {
              const bool canAlloc = rustAllocator.reachableAlloc.contains(allocatorTarget);
              const bool canFree = rustAllocator.reachableFree.contains(allocatorTarget);
              Instruction *normalAfter = call->getNextNode();
              if (auto *invoke = dyn_cast<InvokeInst>(call)) {
                BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
                normalAfter = edge ? edge->getTerminator() : nullptr;
              }
              if ((canAlloc || canFree) && normalAfter) {
                allocatorLocations.insert({source->getLine(), source->getColumn()});
                const unsigned allocId = canAlloc ? site("heapallocate", function, source->getLine(), source->getColumn(),
                  -1, false, false, 0, "", "", "", false, "", "", 0, nullptr, "", 0, "rust-global") : 0;
                const unsigned freeId = canFree ? site("heapfree", function, source->getLine(), source->getColumn(),
                  -1, false, false, 0, "", "", "", false, "", "", 0, nullptr, "", 0, "rust-global") : 0;
                IRBuilder<> before(call);
                Value *previous = before.CreateCall(rustAllocEnterHook, {ConstantInt::get(u32, allocId), ConstantInt::get(u32, freeId)});
                if (auto *invoke = dyn_cast<InvokeInst>(call)) {
                  if (!rustAllocSlot) {
                    IRBuilder<> entry(&*function.getEntryBlock().getFirstInsertionPt());
                    rustAllocSlot = entry.CreateAlloca(u64, nullptr, "wl.rust.alloc");
                    entry.CreateStore(ConstantInt::get(u64, 0), rustAllocSlot);
                  }
                  before.CreateStore(previous, rustAllocSlot);
                  rustAllocUnwinds.insert(invoke->getUnwindDest());
                }
                IRBuilder<> after(normalAfter);
                after.CreateCall(rustAllocLeaveHook, {previous});
              } else if (allocatorLocations.insert({source->getLine(), source->getColumn()}).second) {
                skip(function, source->getLine(), source->getColumn(), "rust-global-allocator", "unsupported-control-flow");
              }
            }
          }
        }
        if (location && !sourceMatches(location->getFile()) && StringRef(language) == "rust") {
          // Rust can inline atomic and volatile methods through the core library
          const auto *load = dyn_cast<LoadInst>(instruction);
          const auto *store = dyn_cast<StoreInst>(instruction);
          if ((load && (load->isVolatile() || load->isAtomic())) ||
              (store && (store->isVolatile() || store->isAtomic())) ||
              isa<AtomicRMWInst>(instruction) || isa<AtomicCmpXchgInst>(instruction) || isa<FenceInst>(instruction) || wrappedVolatile) {
            while (location && !sourceMatches(location->getFile())) location = location->getInlinedAt();
          }
        }
        if (!location || !sourceMatches(location->getFile())) continue;
        if (StringRef(language) == "rust" && call &&
            (isa<CallInst>(call) || isa<InvokeInst>(call)) && !call->getCalledFunction() &&
            !isa<InlineAsm>(call->getCalledOperand()) &&
            !isa<Function>(call->getCalledOperand()->stripPointerCasts()) &&
            call->getCalledOperand()->getType()->isPointerTy() &&
            module.getDataLayout().getPointerTypeSizeInBits(call->getCalledOperand()->getType()) <= 64) {
          unsigned id = site("indirect-call", function, location->getLine(), location->getColumn(), -1, false, false);
          IRBuilder<> before(call);
          Value *target = before.CreateFreeze(call->getCalledOperand());
          call->setCalledOperand(target);
          before.CreateCall(indirectCallHook, {ConstantInt::get(u32, id), before.CreatePtrToInt(target, u64)});
        }
        if (call) {
          Function *target = call->getCalledFunction();
          FunctionType *type = call->getFunctionType();
          const bool named = target && target->isDeclaration() &&
            (target->getName() == "dlopen" || target->getName() == "dlmopen");
          const bool namespaced = named && target->getName() == "dlmopen";
          const unsigned offset = namespaced ? 1 : 0;
          if (named && (isa<CallInst>(call) || isa<InvokeInst>(call)) && call->arg_size() == 2 + offset &&
              !type->isVarArg() && type->getReturnType()->isPointerTy() &&
              (!namespaced || type->getParamType(0)->isIntegerTy(64)) && type->getParamType(offset)->isPointerTy() &&
              type->getParamType(offset + 1)->isIntegerTy(32)) {
            unsigned id = site("module-load", function, location->getLine(), location->getColumn(), -1,
              false, false, 0, "", "", target->getName());
            IRBuilder<> before(call);
            Value *namespaceId = namespaced ? before.CreateFreeze(call->getArgOperand(0)) : ConstantInt::get(u64, 0);
            before.CreateCall(moduleLoadHook, {ConstantInt::get(u32, id), ConstantInt::get(u32, 0), namespaceId});
            Instruction *next = nullptr;
            if (auto *direct = dyn_cast<CallInst>(call)) next = direct->getNextNode();
            else if (auto *invoke = dyn_cast<InvokeInst>(call); invoke && invoke->getNormalDest()->getSinglePredecessor())
              next = &*invoke->getNormalDest()->getFirstInsertionPt();
            if (next) {
              IRBuilder<> after(next);
              Value *success = after.CreateIsNotNull(after.CreateFreeze(call));
              after.CreateCall(moduleLoadHook, {ConstantInt::get(u32, id), ConstantInt::get(u32, 1), after.CreateZExt(success, u64)});
            }
          }
        }
        if (call) {
          const StringRef closedSite = closedMutexEligible ? closedMutexOperation(*call, mutexCustody, pthreadWork) : "";
          if (!closedSite.empty()) {
            const StringRef target = call->getCalledFunction()->getName();
            const StringRef operation = target == "witness_mutex_init" ? "pthread_mutex_init" :
              (target == "witness_mutex_lock_default" || target == "witness_mutex_lock") ? "pthread_mutex_lock" :
              (target == "witness_mutex_trylock_default" || target == "witness_mutex_trylock") ? "pthread_mutex_trylock" :
              target == "witness_mutex_destroy" ? "pthread_mutex_destroy" : "pthread_mutex_unlock";
            unsigned id = site("pthread", function, location->getLine(), location->getColumn(), -1,
              false, false, 0, "", "", operation, false, "", "", 0, nullptr, closedSite);
            observePthreadCall(*call, module, operation, "g-c-pthread-" + std::to_string(id), true);
            continue;
          }
          PthreadTarget target = pthreadTarget(*call, pthreadDominators, pthreadWork);
          StringRef barrier = pthreadBarrierOperation(target.function);
          if (!barrier.empty()) {
            if (target.resolved && supportedPthreadBarrierCall(*call, *target.function, barrier)) {
              unsigned id = site("pthread-barrier", function, location->getLine(), location->getColumn(), -1,
                false, false, 0, "", "", barrier);
              std::string name = std::string(StringRef(language) == "rust" ? "g-r-pthread-barrier-" : "g-c-pthread-barrier-") + std::to_string(id);
              observePthreadCall(*call, module, barrier, name);
            } else skip(function, location->getLine(), location->getColumn(), barrier, "unsupported-operation");
            continue;
          }
          StringRef operation = pthreadMutexOperation(target.function);
          if (!operation.empty()) {
            if (target.resolved && supportedPthreadCall(*call, *target.function, operation)) {
              // Calls already routed through C source wrappers have a different target symbol
              const unsigned group = rustCustody.lookup(call);
              unsigned id = site("pthread", function, location->getLine(), location->getColumn(), -1,
                false, false, 0, "", "", operation, false, "", "", 0, nullptr, "", group);
              std::string name = std::string(StringRef(language) == "rust" ? "g-r-pthread-" : "g-c-pthread-") + std::to_string(id);
              observePthreadCall(*call, module, operation, name, false, group && operation == "pthread_mutex_init");
            } else skip(function, location->getLine(), location->getColumn(), operation, "unsupported-operation");
            continue;
          }
        }
        const bool selectedHeap = !focusedLines || lines.count(location->getLine());
        if (focusedLines && selectedHeap && heap.escapedUses.contains(instruction))
          skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
        if (!atomicOnly && (selectedHeap || neededAllocations.contains(instruction) || neededFrees.contains(instruction))) {
          Value *heapLanguage = ConstantInt::get(u32, StringRef(language) == "rust");
          auto *direct = dyn_cast<CallInst>(instruction);
          if (direct && threadTransfers.creates.contains(direct)) {
            if (Instruction *source = heap.origins.lookup(instruction)) {
              Value *token = allocationTokens.lookup(source);
              if (!token) token = ConstantInt::get(u64, 0);
              IRBuilder<> before(direct);
              SmallVector<Value *, 6> args(direct->args());
              args.push_back(before.CreateCall(heapThreadAvailable, {token}));
              SmallVector<Type *, 6> types;
              for (Value *arg : args) types.push_back(arg->getType());
              auto wrapper = module.getOrInsertFunction("__witnesslane_compiled_thread_create_heap",
                FunctionType::get(direct->getType(), types, false));
              CallInst *replacement = before.CreateCall(wrapper, args);
              replacement->setDebugLoc(direct->getDebugLoc());
              replacement->takeName(direct);
              direct->replaceAllUsesWith(replacement);
              direct->eraseFromParent();
              continue;
            }
          }
          if (direct && transfers.calls.contains(instruction)) {
            Instruction *source = heap.origins.lookup(instruction);
            if (source || threadUses.contains(instruction)) {
              IRBuilder<> before(direct);
              Value *token = source ? allocationTokens.lookup(source) : nullptr;
              Value *originThread = ConstantInt::get(u64, 0);
              if (!source) {
                IRBuilder<> entry(&*function.getEntryBlock().getFirstInsertionPt());
                Value *slot = entry.CreateAlloca(u64, nullptr, "heap.origin.thread");
                token = before.CreateCall(heapThreadBorrowOrigin, {slot});
                originThread = before.CreateLoad(u64, slot);
              }
              if (!token) token = ConstantInt::get(u64, 0);
              Function *target = direct->getCalledFunction();
              auto canonical = module.getOrInsertFunction(heapTargetName(target->getName()), target->getFunctionType());
              auto borrowed = module.getOrInsertFunction(heapBorrowName(target->getName()), heapBorrowType(target->getFunctionType()));
              cast<Function>(canonical.getCallee())->setVisibility(GlobalValue::HiddenVisibility);
              cast<Function>(borrowed.getCallee())->setVisibility(GlobalValue::HiddenVisibility);
              // One pointer value and its allocation token cross the actual call
              Value *pointer = before.CreateFreeze(direct->getArgOperand(0));
              direct->setArgOperand(0, pointer);
              Value *actualAddress = before.CreatePtrToInt(direct->getCalledOperand(), u64);
              Value *canonicalAddress = before.CreatePtrToInt(canonical.getCallee(), u64);
              // A runtime check keeps LLVM from folding distinct declarations apart
              Value *same = before.CreateCall(heapTransferSame, {actualAddress, canonicalAddress});
              Value *sameTarget = before.CreateICmpNE(same, ConstantInt::get(u32, 0));
              Instruction *matchedTerminator = nullptr, *otherTerminator = nullptr;
              SplitBlockAndInsertIfThenElse(sameTarget, direct, &matchedTerminator, &otherTerminator);
              BasicBlock *merge = direct->getParent();
              direct->moveBefore(otherTerminator->getIterator());
              IRBuilder<> fallback(direct);
              fallback.CreateCall(heapTransferUnavailable);
              IRBuilder<> matched(matchedTerminator);
              CallInst *borrowCall = matched.CreateCall(borrowed, {pointer, token, originThread});
              borrowCall->setAttributes(direct->getAttributes());
              borrowCall->setCallingConv(direct->getCallingConv());
              borrowCall->setDebugLoc(direct->getDebugLoc());
              if (!direct->getType()->isVoidTy()) {
                PHINode *result = PHINode::Create(direct->getType(), 2, "heap.borrow.result", merge->getFirstInsertionPt());
                result->addIncoming(borrowCall, matchedTerminator->getParent());
                result->addIncoming(direct, otherTerminator->getParent());
                direct->replaceUsesWithIf(result, [result](Use &use) { return use.getUser() != result; });
              }
            }
          }
          if (direct && heap.allocations.count(instruction) && direct->getNextNode() && cAllocatorCall(direct, "realloc")) {
            unsigned freeId = site("heapfree", function, location->getLine(), location->getColumn(), -1,
              false, false, 0, "", "", "realloc");
            unsigned allocId = site("heapallocate", function, location->getLine(), location->getColumn(), -1,
              false, false, 0, "", "", "realloc");
            Instruction *source = heap.origins.lookup(instruction);
            Value *token = source ? allocationTokens.lookup(source) : nullptr;
            if (!token) token = ConstantInt::get(u64, 0);
            IRBuilder<> before(direct);
            Value *oldAddress = before.CreatePtrToInt(before.CreateFreeze(direct->getArgOperand(0)), u64);
            Value *oldBase = source ? before.CreatePtrToInt(before.CreateFreeze(source), u64) : ConstantInt::get(u64, 0);
            Value *size = before.CreateFreeze(direct->getArgOperand(1));
            Value *attempt = before.CreateCall(heapReallocAttemptHook,
              {ConstantInt::get(u32, freeId), oldAddress, token, size, heapLanguage});
            IRBuilder<> after(direct->getNextNode());
            Value *address = after.CreatePtrToInt(after.CreateFreeze(direct), u64);
            allocationTokens[instruction] = after.CreateCall(heapReallocResultHook,
              {ConstantInt::get(u32, freeId), ConstantInt::get(u32, allocId), attempt,
               oldAddress, oldBase, token, address, size, heapLanguage});
            if (heap.escaped.count(instruction)) skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
          } else if (direct && heap.allocations.count(instruction) && direct->getNextNode()) {
            IRBuilder<> after(direct->getNextNode());
            unsigned id = site("heapallocate", function, location->getLine(), location->getColumn(), -1, false, false);
            Value *address = after.CreatePtrToInt(after.CreateFreeze(direct), u64);
            Value *size = after.CreateFreeze(direct->getArgOperand(0));
            const bool zeroed = cAllocatorCall(direct, "calloc");
            Value *allocatorKind = ConstantInt::get(u32, 0);
            if (zeroed) {
              Value *product = after.CreateBinaryIntrinsic(Intrinsic::umul_with_overflow, size,
                after.CreateFreeze(direct->getArgOperand(1)));
              size = after.CreateExtractValue(product, 0);
              Value *overflow = after.CreateExtractValue(product, 1);
              allocatorKind = after.CreateSelect(overflow, ConstantInt::get(u32, 2), ConstantInt::get(u32, 1));
            }
            if (uint64_t mask = heap.alignmentMasks.lookup(instruction)) {
              Value *aligned = after.CreateICmpEQ(after.CreateAnd(address, ConstantInt::get(u64, mask)), ConstantInt::get(u64, 0));
              // Bit 2 marks an unqualified allocation without changing its allocator kind
              allocatorKind = after.CreateSelect(aligned, allocatorKind, after.CreateOr(allocatorKind, ConstantInt::get(u32, 4)));
            }
            allocationTokens[instruction] = after.CreateCall(heapAllocateHook,
              {ConstantInt::get(u32, id), address, size, allocatorKind, heapLanguage});
            if (heap.escaped.count(instruction)) skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
          }
          if (cAllocatorCall(direct, "free") && direct->getNextNode()) {
            IRBuilder<> before(direct);
            unsigned id = site("heapfree", function, location->getLine(), location->getColumn(), -1, false, false);
            Instruction *source = heap.origins.lookup(instruction);
            Value *token = source ? allocationTokens.lookup(source) : nullptr;
            if (!token) token = ConstantInt::get(u64, 0);
            Value *address = before.CreatePtrToInt(before.CreateFreeze(direct->getArgOperand(0)), u64);
            Value *attempt = threadUses.contains(instruction) ?
              before.CreateCall(heapThreadFree, {ConstantInt::get(u32, id), address, heapLanguage}) :
              before.CreateCall(heapFreeAttemptHook, {ConstantInt::get(u32, id), address, token, heapLanguage});
            IRBuilder<> after(direct->getNextNode());
            after.CreateCall(heapFreeCompleteHook, {ConstantInt::get(u32, id), attempt, heapLanguage});
          }
          Instruction *source = heap.origins.lookup(instruction);
          bool borrowed = borrowedUses.contains(instruction);
          bool threadUse = threadUses.contains(instruction);
          const auto wrappedHeap = wrappers.find(instruction);
          if (selectedHeap && source && call && wrappedHeap != wrappers.end()) {
            const RustHeapWrapper &access = wrappedHeap->second;
            if (Value *token = allocationTokens.lookup(source)) {
              unsigned id = site("heapaccess", function, location->getLine(), location->getColumn(), -1,
                access.atomic, !access.atomic, access.width, "", "",
                access.mode == 0 ? "read" : "write");
              IRBuilder<> before(call);
              Value *pointer = before.CreatePtrToInt(before.CreateFreeze(call->getArgOperand(0)), u64);
              before.CreateCall(heapAccessHook, {ConstantInt::get(u32, id), pointer, token,
                ConstantInt::get(u32, access.width), ConstantInt::get(u32, access.mode),
                ConstantInt::get(u32, access.atomic), heapLanguage});
            } else skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
          }
          if (selectedHeap && (source || borrowed || threadUse) && !isa<CallInst>(instruction)) {
            Value *address = nullptr;
            Type *type = nullptr;
            unsigned mode = 0;
            bool isAtomic = false;
            bool isVolatile = false;
            if (auto *load = dyn_cast<LoadInst>(instruction)) {
              address = load->getPointerOperand(); type = load->getType(); isAtomic = load->isAtomic();
              isVolatile = load->isVolatile();
            } else if (auto *store = dyn_cast<StoreInst>(instruction)) {
              address = store->getPointerOperand(); type = store->getValueOperand()->getType(); mode = 1; isAtomic = store->isAtomic();
              isVolatile = store->isVolatile();
            } else if (auto *rmw = dyn_cast<AtomicRMWInst>(instruction)) {
              address = rmw->getPointerOperand(); type = rmw->getValOperand()->getType(); mode = 2; isAtomic = true;
              isVolatile = rmw->isVolatile();
            } else if (auto *cas = dyn_cast<AtomicCmpXchgInst>(instruction)) {
              address = cas->getPointerOperand(); type = cas->getCompareOperand()->getType(); mode = 2; isAtomic = true;
              isVolatile = cas->isVolatile();
            }
            Value *token = borrowed ? function.getArg(1) : allocationTokens.lookup(source);
            if (address && type && type->isSized()) {
              if (!token && !threadUse) {
                // A dependency without a usable site cannot supply a token
                skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
              } else {
                TypeSize size = module.getDataLayout().getTypeStoreSize(type);
                if (!size.isScalable() && (size.getFixedValue() == 1 || size.getFixedValue() == 2 ||
                    size.getFixedValue() == 4 || size.getFixedValue() == 8)) {
                  unsigned width = static_cast<unsigned>(size.getFixedValue());
                  StringRef operation = mode == 0 ? "read" : mode == 1 ? "write" : "read-write";
                  unsigned id = site("heapaccess", function, location->getLine(), location->getColumn(), -1,
                    isAtomic, isVolatile, width, "", "", operation);
                  IRBuilder<> before(instruction);
                  Value *pointer = before.CreatePtrToInt(before.CreateFreeze(address), u64);
                  if (threadUse) {
                    before.CreateCall(heapThreadAccess, {ConstantInt::get(u32, id), pointer, ConstantInt::get(u32, width),
                      ConstantInt::get(u32, mode), ConstantInt::get(u32, isAtomic), heapLanguage});
                  } else if (borrowed) {
                    before.CreateCall(heapTransferAccess, {ConstantInt::get(u32, id), pointer, token, function.getArg(2),
                      ConstantInt::get(u32, width), ConstantInt::get(u32, mode), ConstantInt::get(u32, isAtomic), heapLanguage});
                  } else before.CreateCall(heapAccessHook, {ConstantInt::get(u32, id), pointer, token,
                    ConstantInt::get(u32, width), ConstantInt::get(u32, mode), ConstantInt::get(u32, isAtomic), heapLanguage});
                } else skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-width");
              }
            }
          }
        }
        if (auto *comparison = dyn_cast<ICmpInst>(instruction); comparison &&
            !atomicOnly && (!focusedLines || lines.count(location->getLine())) &&
            storedComparison(*comparison)) {
          Type *operand = comparison->getOperand(0)->getType();
          unsigned bits = operand->isIntegerTy() ? operand->getIntegerBitWidth() : 0;
          Instruction *nextInstruction = comparison->getNextNode();
          if ((bits == 8 || bits == 16 || bits == 32 || bits == 64) && nextInstruction) {
            IRBuilder<> after(nextInstruction);
            unsigned id = site("comparison", function, location->getLine(), location->getColumn(), -1,
              false, false, bits / 8, "", "", "", false, ICmpInst::getPredicateName(comparison->getPredicate()));
            auto extend = [&](Value *value) { return after.CreateZExtOrTrunc(after.CreateFreeze(value), u64); };
            after.CreateCall(predicateHook, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
              ConstantInt::get(u32, comparisonCode(comparison->getPredicate())), extend(comparison->getOperand(0)),
              extend(comparison->getOperand(1)), after.CreateZExt(after.CreateFreeze(comparison), u32)});
          }
        }
        if (auto *direct = dyn_cast<CallInst>(instruction); direct && !atomicOnly &&
            (!focusedLines || lines.count(location->getLine()))) {
          Function *target = direct->getCalledFunction();
          DISubprogram *origin = target ? target->getSubprogram() : nullptr;
          if (target && !target->isDeclaration() && !target->isInterposable() && origin && sourceMatches(origin->getFile()) &&
              !origin->getName().empty() && origin->getLine() && !direct->isMustTailCall()) {
            unsigned bits = direct->getType()->isIntegerTy() ? direct->getType()->getIntegerBitWidth() : 0;
            unsigned width = bits == 8 || bits == 16 || bits == 32 || bits == 64 ? bits / 8 : 0;
            IRBuilder<> before(direct);
            unsigned id = site("callsite", function, location->getLine(), location->getColumn(), -1,
              false, false, width, "", "", "", false, "", origin->getName(), origin->getLine());
            before.CreateCall(callsiteHook, {ConstantInt::get(u32, id)});
          }
        }
        if (call && !location->getInlinedAt()) {
          Function *target = call->getCalledFunction();
          if (target && target->isDeclaration() && target->getName() == "__assert_fail" && call->arg_size() == 4) {
            for (auto &assertion : assertions) {
              if (assertion.line != location->getLine() || assertion.column != location->getColumn()) continue;
              if (assertion.emitted) report_fatal_error("assertion compiler location is ambiguous");
              IRBuilder<> before(instruction);
              auto event = module.getOrInsertFunction("witness_event", Type::getVoidTy(context), u32,
                PointerType::get(context, 0), u64, u64);
              const std::string name = "g-c-assert-" + std::to_string(assertion.offset);
              before.CreateCall(event, {ConstantInt::get(u32, 11), before.CreateGlobalString(name),
                ConstantInt::get(u64, 0), ConstantInt::get(u64, 1)});
              assertion.emitted = true;
            }
          }
        }
        StringRef rustMethod;
        bool rustBoolean = false, rustPointer = false, rustSupported = false;
        const bool rustAtomic = call && StringRef(language) == "rust" &&
          rustAtomicMethod(*call, rustMethod, rustBoolean, rustPointer, rustSupported);
        const bool rustCompare = rustAtomic && (rustMethod == "compare_exchange" || rustMethod == "compare_exchange_weak");
        const bool rustLoad = rustAtomic && rustMethod == "load";
        const bool rustStore = rustAtomic && rustMethod == "store";
        const bool rustRmw = rustAtomic && (rustMethod == "swap" || rustMethod == "fetch_add");
        const bool rustUnknownRmw = rustAtomic && rustMethod.starts_with("fetch_") && rustMethod != "fetch_add";
        const bool fenceOperation = isa<FenceInst>(instruction) ||
          (call && StringRef(language) == "rust" && rustFenceCall(*call));
        const bool compareOperation = isa<AtomicCmpXchgInst>(instruction) || rustCompare;
        const bool rmwOperation = isa<AtomicRMWInst>(instruction) || rustRmw || rustUnknownRmw;
        const bool loadOperation = isa<LoadInst>(instruction) || rustLoad || (wrappedVolatile && wrappedKind == 4);
        const bool storeOperation = isa<StoreInst>(instruction) || rustStore || (wrappedVolatile && wrappedKind == 5);
        const auto *atomicLoad = dyn_cast<LoadInst>(instruction);
        const auto *atomicStore = dyn_cast<StoreInst>(instruction);
        const bool atomicAccess = rustLoad || rustStore || (atomicLoad && atomicLoad->isAtomic()) || (atomicStore && atomicStore->isAtomic());
        // Record omitted locations as compile-time coverage without installing a hot-path hook
        if ((fenceOperation || compareOperation || rmwOperation || loadOperation || storeOperation) &&
            ((atomicOnly && !fenceOperation && !compareOperation && !rmwOperation && !atomicAccess) || (focusedLines && lines.find(location->getLine()) == lines.end()))) {
          skip(function, location->getLine(), location->getColumn(),
            fenceOperation ? "atomic-fence" : compareOperation ? "compare-exchange" : rmwOperation ? "atomic-rmw" : loadOperation ? "load" : "store", "not-selected");
          continue;
        }
        if (fenceOperation) {
          skip(function, location->getLine(), location->getColumn(), "atomic-fence", "unsupported-operation");
          continue;
        }
        if (rustAtomic && !rustSupported && (rustCompare || rustRmw || rustUnknownRmw || rustLoad || rustStore)) {
          skip(function, location->getLine(), location->getColumn(), rustCompare ? "compare-exchange" :
            rustRmw || rustUnknownRmw ? "atomic-rmw" : rustLoad ? "load" : "store", "unsupported-operation");
          continue;
        }
        if (rustAtomic && rustMethod == "compare_and_swap") {
          skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-operation");
          continue;
        }
        if (rustCompare) {
          const bool weak = rustMethod == "compare_exchange_weak";
          auto *result = dyn_cast<StructType>(call->getType());
          if (call->arg_size() != 5 || !result || result->getNumElements() != 2 ||
              !call->getArgOperand(0)->getType()->isPointerTy() ||
              (!call->getArgOperand(1)->getType()->isIntegerTy() && !call->getArgOperand(1)->getType()->isPointerTy()) ||
              call->getArgOperand(1)->getType() != call->getArgOperand(2)->getType() ||
              !result->getElementType(0)->isIntegerTy() ||
              (result->getElementType(1) != call->getArgOperand(1)->getType() &&
               !(rustBoolean && call->getArgOperand(1)->getType()->isIntegerTy(1) && result->getElementType(1)->isIntegerTy(8)))) {
            skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-operation");
            continue;
          }
          const unsigned bits = atomicValueBits(module.getDataLayout(), call->getArgOperand(1)->getType(), rustBoolean);
          const int successOrder = rustOrder(call->getArgOperand(3));
          const int failureOrder = rustOrder(call->getArgOperand(4));
          if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
            skip(function, location->getLine(), location->getColumn(), "compare-exchange", rustPointer ? "unsupported-pointer" : "unsupported-width");
            continue;
          }
          if (successOrder < 0 || failureOrder < 0 || failureOrder == 2 || failureOrder == 3) {
            skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-order");
            continue;
          }
          // The decoder only returns codes from zero through four
          const unsigned successCode = static_cast<unsigned>(successOrder);
          const unsigned failureCode = static_cast<unsigned>(failureOrder);
          if (module.getDataLayout().getPointerTypeSizeInBits(call->getArgOperand(0)->getType()) > 64 ||
              module.getDataLayout().isNonIntegralPointerType(call->getArgOperand(0)->getType())) {
            skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-pointer");
            continue;
          }
          Instruction *insertion = instruction->getNextNode();
          if (auto *invoke = dyn_cast<InvokeInst>(instruction)) {
            BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
            insertion = edge ? edge->getTerminator() : nullptr;
          }
          if (!insertion) {
            skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-control-flow");
            continue;
          }
          IRBuilder<> after(insertion);
          unsigned id = site("atomiccompareexchange", function, location->getLine(), location->getColumn(), -1,
            true, false, bits / 8, orderName(successCode), orderName(failureCode), "", weak,
            "", "", 0, call->getArgOperand(0));
          auto extend = [&](Value *value) { return atomicValue(after, value, u64); };
          auto *expected = extend(call->getArgOperand(1));
          // The pinned Rust ABI returns the Result discriminant and its old-value payload
          auto *discriminant = after.CreateFreeze(after.CreateExtractValue(call, 0));
          auto *oldValue = after.CreateExtractValue(call, 1);
          auto *oldBits = extend(oldValue);
          auto *success = after.CreateZExt(after.CreateICmpEQ(discriminant, ConstantInt::get(discriminant->getType(), 0)), u32);
          auto *address = after.CreatePtrToInt(after.CreateFreeze(call->getArgOperand(0)), u64);
          after.CreateCall(compareHook, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8), expected,
            extend(call->getArgOperand(2)), oldBits, address, success,
            ConstantInt::get(u32, successCode), ConstantInt::get(u32, failureCode), ConstantInt::get(u32, weak)});
          if (rustPointer) skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
          continue;
        }
        if (rustUnknownRmw) {
          skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-operation");
          continue;
        }
        if (rustLoad || rustStore || rustRmw) {
          const unsigned expectedArgs = rustLoad ? 2 : 3;
          Value *operand = !rustLoad && call->arg_size() > 1 ? call->getArgOperand(1) : nullptr;
          Value *value = rustStore ? operand : call;
          if (call->arg_size() != expectedArgs || !call->getArgOperand(0)->getType()->isPointerTy() ||
              !value || (!value->getType()->isIntegerTy() && !value->getType()->isPointerTy()) ||
              (rustRmw && operand->getType() != value->getType()) || (rustPointer && rustMethod == "fetch_add")) {
            skip(function, location->getLine(), location->getColumn(), rustRmw ? "atomic-rmw" : rustLoad ? "load" : "store", "unsupported-operation");
            continue;
          }
          const unsigned bits = atomicValueBits(module.getDataLayout(), value->getType(), rustBoolean);
          const int order = rustOrder(call->getArgOperand(expectedArgs - 1));
          const StringRef operation = rustRmw ? "atomic-rmw" : rustLoad ? "load" : "store";
          if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
            skip(function, location->getLine(), location->getColumn(), operation, rustPointer ? "unsupported-pointer" : "unsupported-width");
            continue;
          }
          if (order < 0 || (rustLoad && (order == 2 || order == 3)) || (rustStore && (order == 1 || order == 3))) {
            skip(function, location->getLine(), location->getColumn(), operation, "unsupported-order");
            continue;
          }
          // The decoder only returns codes from zero through four
          const unsigned orderCodeValue = static_cast<unsigned>(order);
          if (module.getDataLayout().getPointerTypeSizeInBits(call->getArgOperand(0)->getType()) > 64 ||
              module.getDataLayout().isNonIntegralPointerType(call->getArgOperand(0)->getType())) {
            skip(function, location->getLine(), location->getColumn(), operation, "unsupported-pointer");
            continue;
          }
          Instruction *insertion = instruction->getNextNode();
          if (auto *invoke = dyn_cast<InvokeInst>(instruction)) {
            BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
            insertion = edge ? edge->getTerminator() : nullptr;
          }
          if (!insertion) {
            skip(function, location->getLine(), location->getColumn(), rustRmw ? "atomic-rmw" : rustLoad ? "load" : "store", "unsupported-control-flow");
            continue;
          }
          IRBuilder<> after(insertion);
          const bool exchange = rustMethod == "swap";
          const StringRef rmwOperationName = exchange ? "exchange" : "fetch-add";
          unsigned id = site(rustRmw ? "atomicrmw" : rustLoad ? "valueread" : "valuewrite", function,
            location->getLine(), location->getColumn(), -1, true, false, bits / 8, orderName(orderCodeValue), "",
            rustRmw ? rmwOperationName : "", false, "", "", 0, call->getArgOperand(0));
          auto extend = [&](Value *input) { return atomicValue(after, input, u64); };
          auto *address = after.CreatePtrToInt(after.CreateFreeze(call->getArgOperand(0)), u64);
          if (rustRmw) {
            auto *old = after.CreateFreeze(call);
            auto *argument = after.CreateFreeze(operand);
            auto *result = exchange ? argument : after.CreateAdd(old, argument);
            after.CreateCall(rmwHook, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
              ConstantInt::get(u32, exchange ? 0 : 1), extend(argument), extend(old), extend(result),
              address, ConstantInt::get(u32, orderCodeValue)});
          } else {
            after.CreateCall(memoryHook, {ConstantInt::get(u32, rustLoad ? 4 : 5), ConstantInt::get(u32, id),
              ConstantInt::get(u32, bits / 8), extend(value), address});
          }
          if (rustPointer) skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
          continue;
        }
        Value *address = nullptr;
        Value *value = nullptr;
        bool isAtomic = false, isVolatile = false;
        StringRef ordering;
        unsigned kind = 0;
        if (auto *load = dyn_cast<LoadInst>(instruction)) {
          if (!load->getType()->isIntegerTy() && !(load->isAtomic() && load->getType()->isPointerTy())) {
            skip(function, location->getLine(), location->getColumn(), "load", "non-integer");
            continue;
          }
          address = load->getPointerOperand(); value = load; kind = 4;
          isAtomic = load->isAtomic(); isVolatile = load->isVolatile();
          if (isAtomic) ordering = toIRString(load->getOrdering());
        } else if (auto *store = dyn_cast<StoreInst>(instruction)) {
          if (!store->getValueOperand()->getType()->isIntegerTy() &&
              !(store->isAtomic() && store->getValueOperand()->getType()->isPointerTy())) {
            skip(function, location->getLine(), location->getColumn(), "store", "non-integer");
            continue;
          }
          address = store->getPointerOperand(); value = store->getValueOperand(); kind = 5;
          isAtomic = store->isAtomic(); isVolatile = store->isVolatile();
          if (isAtomic) ordering = toIRString(store->getOrdering());
        } else if (auto *rmw = dyn_cast<AtomicRMWInst>(instruction)) {
          const bool exchange = rmw->getOperation() == AtomicRMWInst::Xchg;
          const bool add = rmw->getOperation() == AtomicRMWInst::Add;
          if ((!exchange && !add) || rmw->getSyncScopeID() != SyncScope::System ||
              (!rmw->getValOperand()->getType()->isIntegerTy() &&
               !(exchange && rmw->getValOperand()->getType()->isPointerTy()))) {
            skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-operation");
            continue;
          }
          const unsigned bits = atomicValueBits(module.getDataLayout(), rmw->getValOperand()->getType());
          if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
            skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-width");
            continue;
          }
          if (module.getDataLayout().getPointerTypeSizeInBits(rmw->getPointerOperand()->getType()) > 64) {
            skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-pointer");
            continue;
          }
          Instruction *insertion = rmw->getNextNode();
          if (!insertion) {
            skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-control-flow");
            continue;
          }
          IRBuilder<> after(insertion);
          unsigned id = site("atomicrmw", function, location->getLine(), location->getColumn(), -1, true,
            rmw->isVolatile(), bits / 8, toIRString(rmw->getOrdering()), "", exchange ? "exchange" : "fetch-add",
            false, "", "", 0, rmw->getPointerOperand());
          auto *operand = after.CreateFreeze(rmw->getValOperand());
          auto *observed = after.CreateFreeze(rmw);
          auto *result = exchange ? operand : after.CreateAdd(observed, operand);
          auto extend = [&](Value *value) { return atomicValue(after, value, u64); };
          auto *recordAddress = after.CreatePtrToInt(after.CreateFreeze(rmw->getPointerOperand()), u64);
          after.CreateCall(rmwHook, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
            ConstantInt::get(u32, exchange ? 0 : 1), extend(operand), extend(observed), extend(result),
            recordAddress, ConstantInt::get(u32, orderCode(rmw->getOrdering()))});
          if (rmw->getValOperand()->getType()->isPointerTy())
            skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
          continue;
        } else if (auto *compare = dyn_cast<AtomicCmpXchgInst>(instruction)) {
          if (compare->getSyncScopeID() != SyncScope::System ||
              (!compare->getCompareOperand()->getType()->isIntegerTy() && !compare->getCompareOperand()->getType()->isPointerTy())) {
            skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-operation");
            continue;
          }
          const unsigned bits = atomicValueBits(module.getDataLayout(), compare->getCompareOperand()->getType());
          if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
            skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-width");
            continue;
          }
          if (module.getDataLayout().getPointerTypeSizeInBits(compare->getPointerOperand()->getType()) > 64) {
            skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-pointer");
            continue;
          }
          Instruction *insertion = instruction->getNextNode();
          if (!insertion) {
            skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-control-flow");
            continue;
          }
          IRBuilder<> after(insertion);
          unsigned id = site("atomiccompareexchange", function, location->getLine(), location->getColumn(), -1,
            true, compare->isVolatile(), bits / 8, toIRString(compare->getSuccessOrdering()), toIRString(compare->getFailureOrdering()),
            "", compare->isWeak(), "", "", 0, compare->getPointerOperand());
          auto *oldValue = after.CreateExtractValue(compare, 0);
          auto *success = after.CreateExtractValue(compare, 1);
          auto extend = [&](Value *value) { return atomicValue(after, value, u64); };
          auto *recordAddress = after.CreatePtrToInt(after.CreateFreeze(compare->getPointerOperand()), u64);
          after.CreateCall(compareHook, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
            extend(compare->getCompareOperand()), extend(compare->getNewValOperand()), extend(oldValue), recordAddress,
            after.CreateZExt(after.CreateFreeze(success), u32), ConstantInt::get(u32, orderCode(compare->getSuccessOrdering())),
            ConstantInt::get(u32, orderCode(compare->getFailureOrdering())), ConstantInt::get(u32, compare->isWeak())});
          if (compare->getCompareOperand()->getType()->isPointerTy())
            skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
          continue;
        } else if (isa<MemIntrinsic>(instruction)) {
          skip(function, location->getLine(), location->getColumn(), "memory-intrinsic", "unsupported-operation");
          continue;
        } else if (wrappedVolatile) {
          address = wrappedAddress; value = wrappedValue; kind = wrappedKind;
          isVolatile = true;
        }
        if (!address) continue;
        const bool systemScope = !isAtomic || (atomicLoad && atomicLoad->getSyncScopeID() == SyncScope::System) ||
                                 (atomicStore && atomicStore->getSyncScopeID() == SyncScope::System);
        const bool supportedOrder = !isAtomic || ordering == "monotonic" || ordering == "seq_cst" ||
                                    (kind == 4 && ordering == "acquire") || (kind == 5 && ordering == "release");
        if (isAtomic && (!systemScope || !supportedOrder)) {
          skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-operation");
          continue;
        }
        if (module.getDataLayout().getPointerTypeSizeInBits(address->getType()) > 64) {
          skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-pointer");
          continue;
        }
        const unsigned bits = atomicValueBits(module.getDataLayout(), value->getType());
        if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
          skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-width");
          continue;
        }
        Instruction *insertion = instruction->getNextNode();
        if (auto *invoke = dyn_cast<InvokeInst>(instruction)) {
          // The normal edge is the only path where an invoked access completed
          BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
          insertion = edge ? edge->getTerminator() : nullptr;
        }
        if (!insertion) {
          skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-control-flow");
          continue;
        }
        IRBuilder<> after(insertion);
        unsigned id = site(kind == 4 ? "valueread" : "valuewrite", function, location->getLine(),
                           location->getColumn(), -1, isAtomic, isVolatile, bits / 8, ordering,
                           "", "", false, "", "", 0, address);
        // Reuse the original SSA value and address without another memory access
        auto *observed = atomicValue(after, value, u64);
        auto *observedAddress = after.CreatePtrToInt(after.CreateFreeze(address), u64);
        after.CreateCall(memoryHook, {ConstantInt::get(u32, kind), ConstantInt::get(u32, id),
                         ConstantInt::get(u32, bits / 8), observed, observedAddress});
        if (isAtomic && value->getType()->isPointerTy())
          skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
      }
      if (rustAllocSlot) {
        for (BasicBlock *cleanup : rustAllocUnwinds) {
          Instruction *insertion = nullptr;
          if (auto *lpad = cleanup->getLandingPadInst()) insertion = lpad->getNextNode();
          else insertion = &*cleanup->getFirstInsertionPt();
          if (!insertion) continue;
          IRBuilder<> after(insertion);
          Value *saved = after.CreateLoad(u64, rustAllocSlot);
          after.CreateCall(rustAllocLeaveHook, {saved});
        }
      }
      if (rustUnit && rustAllocator.complete && allocatorLocations.empty() && rustAllocator.reachable.contains(&function)) {
        const bool selected = !atomicOnly && (!focusedLines || lines.count(subprogram->getLine()));
        skip(function, subprogram->getLine(), 0, "rust-global-allocator", selected ? "unsupported-allocator" : "not-selected");
      }

    }
    if (rustUnit && rustAllocator.complete && !rustAllocator.customAllocator && !atomicOnly) {
      for (Function &function : module) {
        if (function.isDeclaration()) continue;
        SmallVector<CallBase *, 8> allocCalls;
        for (BasicBlock &block : function) for (Instruction &instruction : block) {
          auto *call = dyn_cast<CallBase>(&instruction);
          const Function *callee = call ? call->getCalledFunction() : nullptr;
          if (callee && rustAllocatorOp(*callee) != RustAllocatorOp::None) allocCalls.push_back(call);
        }
        for (CallBase *call : allocCalls) {
          const RustAllocatorOp op = rustAllocatorOp(*call->getCalledFunction());
          Instruction *normalAfter = call->getNextNode();
          if (auto *invoke = dyn_cast<InvokeInst>(call)) {
            BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
            normalAfter = edge ? edge->getTerminator() : nullptr;
          }
          if (!normalAfter) continue;
          if (op == RustAllocatorOp::Alloc) {
            IRBuilder<> after(normalAfter);
            Value *address = after.CreatePtrToInt(after.CreateFreeze(call), u64);
            Value *size = after.CreateFreeze(call->getArgOperand(0));
            Value *alignment = after.CreateFreeze(call->getArgOperand(1));
            after.CreateCall(rustHeapAllocateHook, {address, size, alignment});
          } else if (op == RustAllocatorOp::Dealloc) {
            IRBuilder<> before(call);
            Value *address = before.CreatePtrToInt(before.CreateFreeze(call->getArgOperand(0)), u64);
            Value *size = before.CreateFreeze(call->getArgOperand(1));
            Value *alignment = before.CreateFreeze(call->getArgOperand(2));
            Value *attempt = before.CreateCall(rustHeapFreeAttemptHook, {address, size, alignment});
            IRBuilder<> after(normalAfter);
            after.CreateCall(rustHeapFreeCompleteHook, {attempt});
          } else if (op == RustAllocatorOp::Realloc) {
            IRBuilder<> before(call);
            Value *oldAddress = before.CreatePtrToInt(before.CreateFreeze(call->getArgOperand(0)), u64);
            Value *oldSize = before.CreateFreeze(call->getArgOperand(1));
            Value *alignment = before.CreateFreeze(call->getArgOperand(2));
            Value *attempt = before.CreateCall(rustHeapReallocAttemptHook, {oldAddress, oldSize, alignment});
            IRBuilder<> after(normalAfter);
            Value *newAddress = after.CreatePtrToInt(after.CreateFreeze(call), u64);
            Value *newSize = after.CreateFreeze(call->getArgOperand(3));
            after.CreateCall(rustHeapReallocResultHook, {attempt, newAddress, newSize, alignment});
          }
        }
      }
    }
    if (StringRef(language) == "c") {
      for (Function &function : module) {
        SmallVector<MemIntrinsic *, 32> bounded;
        uint64_t largestMove = 0;
        bool hasMove = false;
        for (BasicBlock &block : function) for (Instruction &instruction : block) {
          auto *memory = dyn_cast<MemIntrinsic>(&instruction);
          if (!memory || !boundedInlineMemory(*memory)) continue;
          bounded.push_back(memory);
          if (auto *move = dyn_cast<MemMoveInst>(memory)) {
            hasMove = true;
            largestMove = std::max(largestMove, cast<ConstantInt>(move->getLength())->getZExtValue());
          }
        }
        AllocaInst *scratch = nullptr;
        if (hasMove) {
          IRBuilder<> entry(&*function.getEntryBlock().getFirstInsertionPt());
          scratch = entry.CreateAlloca(ArrayType::get(entry.getInt8Ty(), std::max(uint64_t{1}, largestMove)), nullptr, "wl.move");
          scratch->setAlignment(Align(1));
        }
        for (MemIntrinsic *memory : bounded) lowerBoundedMemory(*memory, scratch);
      }
    }
    for (const auto &assertion : assertions) {
      json::Object metadata{{"line", assertion.line}, {"column", assertion.column},
        {"siteId", "g-c-assert-" + std::to_string(assertion.offset)}, {"emitted", assertion.emitted}};
      inventory << "WL_ASSERT " << json::Value(std::move(metadata)) << "\n";
    }
    // A final receipt makes a truncated inventory fail the builder's check
    if (mixedProcess) {
      if (mixedAnalysis->closed) {
        inventory << "WL_PROCESS_PROVIDER_SUMMARY {\"version\":2,\"summarySha256\":\"" << processSummaries.digest
          << "\",\"obligations\":" << processObligations.size()
          << ",\"cObligations\":" << mixedAnalysis->c.size()
          << ",\"rustObligations\":" << mixedAnalysis->rust.size()
          << ",\"cObligationsSha256\":\"" << toHex(SHA256::hash(arrayRefFromStringRef(mixedCRows)), true)
          << "\",\"rustObligationsSha256\":\"" << toHex(SHA256::hash(arrayRefFromStringRef(mixedRustRows)), true)
          << "\",\"cPeerObligations\":" << mixedAnalysis->cPeers.size()
          << ",\"rustPeerObligations\":" << mixedAnalysis->rustPeers.size()
          << ",\"cPeerObligationsSha256\":\"" << toHex(SHA256::hash(arrayRefFromStringRef(mixedCPeerRows)), true)
          << "\",\"rustPeerObligationsSha256\":\"" << toHex(SHA256::hash(arrayRefFromStringRef(mixedRustPeerRows)), true) << "\"}\n";
      } else {
        json::Object incomplete{{"reason", mixedAnalysis->reason.substr(0, 512)},
          {"summarySha256", processSummaries.digest}, {"version", 2}};
        inventory << "WL_PROCESS_PROVIDER_INCOMPLETE " << json::Value(std::move(incomplete)) << "\n";
      }
    } else if (StringRef(language) == "c" && processSummaries.recognized) {
      if (singleAnalysis.closed) {
        inventory << "WL_PROCESS_PROVIDER_SUMMARY {\"version\":1,\"summarySha256\":\"" << processSummaries.digest
          << "\",\"obligations\":" << processObligations.size() << "}\n";
      } else {
        json::Object incomplete{{"reason", singleAnalysis.reason.substr(0, 512)},
          {"summarySha256", processSummaries.digest}, {"version", 1}};
        inventory << "WL_PROCESS_PROVIDER_INCOMPLETE " << json::Value(std::move(incomplete)) << "\n";
      }
    }
    if (inventoryFile) {
      inventoryFile->flush();
      if (inventoryFile->has_error()) report_fatal_error("observer inventory could not be written");
    }
    return PreservedAnalyses::none();
  }
};
}

extern "C" LLVM_ATTRIBUTE_WEAK PassPluginLibraryInfo llvmGetPassPluginInfo() {
  return {LLVM_PLUGIN_API_VERSION, "witnesslane-observer", LLVM_VERSION_STRING,
    [](PassBuilder &builder) {
      builder.registerPipelineParsingCallback([](StringRef name, ModulePassManager &passes,
                                                  ArrayRef<PassBuilder::PipelineElement>) {
        if (name == "wl-observe") {
          passes.addPass(ObserverPass());
          return true;
        }
        if (name == "wl-runtime-effects") {
          passes.addPass(RuntimeEffectsPass());
          return true;
        }
        return false;
      });
    }};
}
