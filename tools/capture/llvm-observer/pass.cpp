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
#include "pass/context.h"
#include "pass/process-boundaries.h"
#include "pass/heap-instrument.h"
#include "pass/instruction-instrument.h"

bool certifyClosedCThreadProfile(Module &module, const ObserverConfig &config) {
  if (config.focusedLines || config.atomicOnly || !config.isC) return false;
  auto sourceMatches = [&](const DIFile *file) { return config.sourceMatches(file); };
  bool libcThreadProfile = false;
  if (!closedCThreadProfile(module, sourceMatches, libcThreadProfile)) return false;
  const char *libcProfile = std::getenv("WL_OBSERVER_C_THREAD_PROFILE");
  const bool profileDisabled = libcProfile && StringRef(libcProfile) == "0";
  auto handoffs = cThreadHandoffs(module, nullptr, false, sourceMatches);
  DenseSet<const CallBase *> guards;
  Function *main = module.getFunction("main");
  const bool helperProof = main && handoffs && mixedTrustedHeader(module, config.sourceFile) &&
    mixedCGuards(module, *main, *handoffs, guards);
  if (!helperProof || profileDisabled || (libcThreadProfile && (!libcProfile || StringRef(libcProfile) != "1")))
    return false;
  if (libcThreadProfile) {
    IRBuilder<> before(&*main->getEntryBlock().getFirstInsertionPt());
    auto qualify = module.getOrInsertFunction("witness_qualify_thread_libc", Type::getVoidTy(module.getContext()));
    before.CreateCall(qualify);
  }
  config.inventory() << "WL_THREAD_PROFILE {\"closedThreadProfile\":true";
  if (libcThreadProfile) config.inventory() << ",\"libcThreadProfile\":true";
  config.inventory() << "}\n";
  return true;
}

void collectFunctionInstructions(Function &function, std::vector<Instruction *> &original, bool &mustTail) {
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
}

void instrumentAuthoredFunction(Module &module, Function &function, const DISubprogram *subprogram,
                                ObserverConfig &config, const ObserverHooks &hooks,
                                HeapModuleState &heapState,
                                const DenseMap<const CallBase *, ClosedMutexDecision> &closedDecisions,
                                unsigned &pthreadWork, ObserverEmitter &emitter) {
  if (!heapState.rustAllocator.complete)
    emitter.skip(function, subprogram->getLine(), 0, "rust-global-allocator", "analysis-limit");

  std::vector<Instruction *> original;
  std::set<std::pair<unsigned, unsigned>> allocatorLocations;
  AllocaInst *rustAllocSlot = nullptr;
  AllocaInst *rustAllocActive = nullptr;
  DenseSet<BasicBlock *> rustAllocUnwinds;
  bool mustTail = false;
  collectFunctionInstructions(function, original, mustTail);

  // This inventory also applies when focus settings or musttail prevent probes
  for (Instruction *instruction : original) {
    const auto *call = dyn_cast<CallBase>(instruction);
    if (!call || !processBoundaryCall(*call)) continue;
    const DILocation *source = instruction->getDebugLoc().get();
    while (source && !config.sourceMatches(source->getFile())) source = source->getInlinedAt();
    emitter.skip(function, source ? source->getLine() : subprogram->getLine(), source ? source->getColumn() : 0,
      "process-boundary", function.hasFnAttribute(Attribute::Naked) ? "unsupported-control-flow" : "unsupported-operation");
  }
  // A hook between a musttail call and return would invalidate the module
  if (mustTail) {
    if (config.isRust && heapState.rustAllocator.complete && heapState.rustAllocator.reachable.contains(&function))
      emitter.skip(function, subprogram->getLine(), 0, "rust-global-allocator", "unsupported-allocator");
    emitter.skip(function, subprogram->getLine(), 0, "function", "must-tail");
    return;
  }

  HeapPlan heap = std::move(heapState.plans[&function]);
  std::unique_ptr<DominatorTree> pthreadDominators;
  DenseMap<Instruction *, Value *> allocationTokens;
  DenseSet<Instruction *> borrowedUses;
  DenseSet<Instruction *> threadUses;
  if (auto found = heapState.threadTransfers.uses.find(&function); found != heapState.threadTransfers.uses.end())
    for (Instruction *use : found->second) threadUses.insert(use);
  if (auto found = heapState.transfers.accesses.find(&function); found != heapState.transfers.accesses.end())
    for (Instruction *access : found->second) borrowedUses.insert(access);
  DenseSet<Instruction *> neededAllocations;
  DenseSet<Instruction *> neededFrees;
  computeFocusedHeapLifetimes(original, heap, config, neededAllocations, neededFrees);

  for (Instruction *instruction : original) {
    if (isa<ReturnInst>(instruction)) continue;
    Value *wrappedAddress = nullptr;
    Value *wrappedValue = nullptr;
    unsigned wrappedKind = 0;
    auto *call = dyn_cast<CallBase>(instruction);
    const bool wrappedVolatile = call && config.isRust &&
      rustVolatileCall(*call, wrappedAddress, wrappedValue, wrappedKind);
    const DILocation *location = instruction->getDebugLoc().get();
    instrumentRustAllocatorScope(function, call, location, config, hooks, heapState.rustAllocator,
      emitter, allocatorLocations, rustAllocSlot, rustAllocActive, rustAllocUnwinds);
    if (location && !config.sourceMatches(location->getFile()) && config.isRust) {
      // Rust can inline atomic and volatile methods through the core library
      const auto *load = dyn_cast<LoadInst>(instruction);
      const auto *store = dyn_cast<StoreInst>(instruction);
      if ((load && (load->isVolatile() || load->isAtomic() || borrowedUses.contains(instruction) || heap.origins.contains(instruction))) ||
          (store && (store->isVolatile() || store->isAtomic() || borrowedUses.contains(instruction) || heap.origins.contains(instruction))) ||
          isa<AtomicRMWInst>(instruction) || isa<AtomicCmpXchgInst>(instruction) || isa<FenceInst>(instruction) || wrappedVolatile) {
        while (location && !config.sourceMatches(location->getFile())) location = location->getInlinedAt();
      }
    }
    if (!location || !config.sourceMatches(location->getFile())) continue;
    if (instrumentCallControlAndSync(module, function, call, location, config, hooks, heapState.rustCustody,
          closedDecisions, pthreadDominators, pthreadWork, emitter))
      continue;
    if (instrumentHeapInstruction(module, function, instruction, call, location, config, hooks, heapState, heap,
          borrowedUses, threadUses, neededAllocations, neededFrees, allocationTokens, emitter))
      continue;
    instrumentComparisonCallsiteAndAssert(module, function, instruction, call, location, config, hooks, emitter);
    instrumentAtomicAndMemory(module, function, instruction, call, location, wrappedVolatile, wrappedAddress,
      wrappedValue, wrappedKind, config, hooks, emitter);
  }
  if (rustAllocSlot && rustAllocActive) {
    Type *i1Ty = Type::getInt1Ty(function.getContext());
    for (BasicBlock *cleanup : rustAllocUnwinds) {
      Instruction *insertion = nullptr;
      if (auto *lpad = cleanup->getLandingPadInst()) insertion = lpad->getNextNode();
      else insertion = &*cleanup->getFirstInsertionPt();
      if (!insertion) continue;
      IRBuilder<> check(insertion);
      Value *active = check.CreateLoad(i1Ty, rustAllocActive);
      Instruction *thenTerm = SplitBlockAndInsertIfThen(active, insertion, false);
      IRBuilder<> leave(thenTerm);
      leave.CreateStore(ConstantInt::getFalse(i1Ty), rustAllocActive);
      Value *saved = leave.CreateLoad(hooks.u64, rustAllocSlot);
      leave.CreateCall(hooks.rustAllocLeave, {saved});
    }
  }
  if (config.isRust && heapState.rustAllocator.complete && allocatorLocations.empty() &&
      heapState.rustAllocator.reachable.contains(&function)) {
    const bool selected = !config.atomicOnly && (!config.focusedLines || config.lines.count(subprogram->getLine()));
    emitter.skip(function, subprogram->getLine(), 0, "rust-global-allocator", selected ? "unsupported-allocator" : "not-selected");
  }
}

struct ObserverPass : PassInfoMixin<ObserverPass> {
  PreservedAnalyses run(Module &module, ModuleAnalysisManager &) {
    ObserverConfig config = parseObserverConfig();
    if (config.isC) checkNakedPreflight(module);
    ProcessBoundaryState processState = analyzeProcessBoundaries(module, config);
    emitProcessProviderObligations(processState, config);

    const bool authoredObserverSymbols = llvm::any_of(module.global_values(),
      [](const GlobalValue &value) { return value.getName().starts_with("__wl_"); });
    ObserverHooks hooks = declareObserverCoreHooks(module);
    ObserverEmitter emitter(module, config);
    const bool closedThreadCertified = certifyClosedCThreadProfile(module, config);

    scanUnmappedProcessBoundaries(module, config, processState, emitter);
    HeapModuleState heapState = prepareHeapModuleState(module, config, hooks, emitter,
      authoredObserverSymbols, closedThreadCertified);
    markProcessBoundaries(module, config, processState, emitter);

    const bool closedMutexEligible = config.isC && !containsInlineAssembly(module);
    const bool rustPeerClosedEligible = config.isRust && heapState.transferPeer &&
      !containsInlineAssembly(module) && !containsInlineAssembly(*heapState.transferPeer);
    unsigned pthreadWork = siteLimit * 16;
    auto sourceMatches = [&](const DIFile *file) { return config.sourceMatches(file); };
    const DenseMap<const CallBase *, ClosedMutexDecision> closedDecisions = computeClosedMutexDecisions(
      module, config.isC, config.isRust, closedMutexEligible, rustPeerClosedEligible,
      heapState.transferPeer.get(), sourceMatches, pthreadWork);
    for (Function &function : module) {
      // Generated check forwarding code does not describe authored memory accesses
      if (function.isDeclaration() || function.getName().starts_with("__witnesslane_check_eq_")) continue;
      const auto *subprogram = function.getSubprogram();
      if (!subprogram || !config.sourceMatches(subprogram->getFile())) continue;
      instrumentAuthoredFunction(module, function, subprogram, config, hooks, heapState,
        closedDecisions, pthreadWork, emitter);
    }
    instrumentRustGlobalAllocatorCalls(module, config, hooks, heapState.rustAllocator);
    lowerBoundedCInlineMemory(module, config);
    for (const auto &assertion : config.assertions) {
      json::Object metadata{{"line", assertion.line}, {"column", assertion.column},
        {"siteId", "g-c-assert-" + std::to_string(assertion.offset)}, {"emitted", assertion.emitted}};
      config.inventory() << "WL_ASSERT " << json::Value(std::move(metadata)) << "\n";
    }
    emitProcessProviderSummary(processState, config);
    if (config.inventoryFile) {
      config.inventoryFile->flush();
      if (config.inventoryFile->has_error()) report_fatal_error("observer inventory could not be written");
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
