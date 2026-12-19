#include <algorithm>
#include <cassert>
#include <cerrno>
#include <cstdint>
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
#include "llvm/BinaryFormat/Dwarf.h"
#include "llvm/Demangle/Demangle.h"
#include "llvm/IRReader/IRReader.h"
#include "llvm/Support/MD5.h"
#include "llvm/Support/SourceMgr.h"
#include "llvm/Support/Path.h"
#include "llvm/IR/CFG.h"
#include "llvm/IR/DebugInfo.h"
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
#include "llvm/Transforms/Utils/ModuleUtils.h"
#include "llvm/Transforms/Utils/PromoteMemToReg.h"

using namespace llvm;

namespace {
constexpr unsigned siteLimit = 4096;

// Self-contained FIPS 180-4 SHA-256: static LLVM opt builds do not export llvm::SHA256::hash.
std::string sha256Hex(StringRef input) {
  static constexpr uint32_t k[64] = {
    0x428a2f98u,0x71374491u,0xb5c0fbcfu,0xe9b5dba5u,0x3956c25bu,0x59f111f1u,0x923f82a4u,0xab1c5ed5u,
    0xd807aa98u,0x12835b01u,0x243185beu,0x550c7dc3u,0x72be5d74u,0x80deb1feu,0x9bdc06a7u,0xc19bf174u,
    0xe49b69c1u,0xefbe4786u,0x0fc19dc6u,0x240ca1ccu,0x2de92c6fu,0x4a7484aau,0x5cb0a9dcu,0x76f988dau,
    0x983e5152u,0xa831c66du,0xb00327c8u,0xbf597fc7u,0xc6e00bf3u,0xd5a79147u,0x06ca6351u,0x14292967u,
    0x27b70a85u,0x2e1b2138u,0x4d2c6dfcu,0x53380d13u,0x650a7354u,0x766a0abbu,0x81c2c92eu,0x92722c85u,
    0xa2bfe8a1u,0xa81a664bu,0xc24b8b70u,0xc76c51a3u,0xd192e819u,0xd6990624u,0xf40e3585u,0x106aa070u,
    0x19a4c116u,0x1e376c08u,0x2748774cu,0x34b0bcb5u,0x391c0cb3u,0x4ed8aa4au,0x5b9cca4fu,0x682e6ff3u,
    0x748f82eeu,0x78a5636fu,0x84c87814u,0x8cc70208u,0x90befffau,0xa4506cebu,0xbef9a3f7u,0xc67178f2u,
  };
  uint32_t st[8] = { 0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au, 0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u };
  auto rr = [](uint32_t v, unsigned s) { return (v >> s) | (v << (32u - s)); };
  auto step = [&](const uint8_t *blk) {
    uint32_t w[64];
    for (size_t i = 0; i < 16; ++i)
      w[i] = (uint32_t(blk[i*4]) << 24u) | (uint32_t(blk[i*4+1]) << 16u) | (uint32_t(blk[i*4+2]) << 8u) | blk[i*4+3];
    for (size_t i = 16; i < 64; ++i)
      w[i] = w[i-16] + (rr(w[i-15],7u)^rr(w[i-15],18u)^(w[i-15]>>3u)) + w[i-7] + (rr(w[i-2],17u)^rr(w[i-2],19u)^(w[i-2]>>10u));
    uint32_t a=st[0], b=st[1], c=st[2], d=st[3], e=st[4], f=st[5], g=st[6], h=st[7];
    for (size_t i = 0; i < 64; ++i) {
      uint32_t t1 = h + (rr(e,6u)^rr(e,11u)^rr(e,25u)) + ((e&f)^((~e)&g)) + k[i] + w[i];
      uint32_t t2 = (rr(a,2u)^rr(a,13u)^rr(a,22u)) + ((a&b)^(a&c)^(b&c));
      h=g; g=f; f=e; e=d+t1; d=c; c=b; b=a; a=t1+t2;
    }
    st[0]+=a; st[1]+=b; st[2]+=c; st[3]+=d; st[4]+=e; st[5]+=f; st[6]+=g; st[7]+=h;
  };
  const auto *p = reinterpret_cast<const uint8_t *>(input.data());
  size_t len = input.size(), off = 0;
  for (; len - off >= 64; off += 64) step(p + off);
  uint8_t tail[64] = {};
  if (len > off) std::copy_n(p + off, len - off, tail);
  tail[len - off] = 0x80u;
  if (len - off >= 56) { step(tail); std::fill_n(tail, 64, uint8_t{0}); }
  uint64_t bits = static_cast<uint64_t>(len) * 8u;
  for (size_t i = 0; i < 8; ++i) tail[56 + i] = static_cast<uint8_t>((bits >> (56u - i * 8u)) & 0xffu);
  step(tail);
  static constexpr char hex[] = "0123456789abcdef";
  std::string out(64, '0');
  for (size_t i = 0; i < 8; ++i)
    for (size_t j = 0; j < 8; ++j) out[i * 8 + j] = hex[(st[i] >> (28u - j * 4u)) & 0xfu];
  return out;
}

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

static bool isSmallRustMemoryHelper(Function &callee, const ObserverConfig &config,
                                    const HeapModuleState &heapState, unsigned depth = 0) {
  const auto *sub = callee.getSubprogram();
  if (callee.isDeclaration() || callee.isVarArg() || callee.hasFnAttribute(Attribute::NoInline) ||
      callee.getName().starts_with("__wl_") || callee.getName().starts_with("__witnesslane_") ||
      heapState.rustAllocator.reachable.contains(&callee) || !sub || config.sourceMatches(sub->getFile())) return false;
  unsigned instCount = 0; bool hasMemoryOp = false;
  for (BasicBlock &bb : callee) for (Instruction &inst : bb) {
    if (++instCount > 48 || isa<InvokeInst>(&inst) || isa<LandingPadInst>(&inst) || isa<ResumeInst>(&inst) ||
        isa<AtomicRMWInst>(&inst) || isa<AtomicCmpXchgInst>(&inst) || isa<FenceInst>(&inst)) return false;
    if (const auto *a = dyn_cast<AllocaInst>(&inst); a && !a->isStaticAlloca()) return false;
    if (const auto *l = dyn_cast<LoadInst>(&inst)) {
      if (l->isAtomic()) return false;
      hasMemoryOp |= !isa<AllocaInst>(getUnderlyingObject(l->getPointerOperand()));
    } else if (const auto *s = dyn_cast<StoreInst>(&inst)) {
      if (s->isAtomic()) return false;
      hasMemoryOp |= !isa<AllocaInst>(getUnderlyingObject(s->getPointerOperand()));
    } else if (isa<MemIntrinsic>(&inst)) { hasMemoryOp = true; }
    else if (auto *cb = dyn_cast<CallBase>(&inst)) {
      if (cb->isInlineAsm() || cb->isMustTailCall()) return false;
      if (isa<IntrinsicInst>(cb)) continue;
      StringRef m; bool b1 = false, b2 = false, b3 = false;
      Function *t = cb->getCalledFunction();
      if (!t || processBoundaryCall(*cb) || rustFenceCall(*cb) || rustAtomicMethod(*cb, m, b1, b2, b3) ||
          !pthreadMutexOperation(t).empty() || !pthreadBarrierOperation(t).empty() ||
          t->getName().starts_with("__wl_") || t->getName().starts_with("__rust_") ||
          t->getName() == "malloc" || t->getName() == "calloc" || t->getName() == "realloc" || t->getName() == "free") return false;
      if (const auto *ts = t->getSubprogram(); ts && config.sourceMatches(ts->getFile())) return false;
      if (depth == 0 && !t->isDeclaration() && t != &callee && isSmallRustMemoryHelper(*t, config, heapState, 1)) hasMemoryOp = true;
    }
  }
  return hasMemoryOp;
}

static void inlineRustMemoryHelpers(Function &function, const ObserverConfig &config, const HeapModuleState &heapState,
    const HeapPlan &heap, const DenseSet<Instruction *> &borrowedUses, const DenseSet<Instruction *> &threadUses,
    const DenseMap<const CallBase *, ClosedMutexDecision> &closedDecisions) {
  if (!config.isRust || config.atomicOnly) return;
  for (unsigned pass = 0, inlined = 0; pass < 2 && inlined < 64; ++pass) {
    std::vector<CallBase *> worklist;
    for (BasicBlock &bb : function) for (Instruction &inst : bb) {
      auto *cb = dyn_cast<CallBase>(&inst);
      if (!cb || cb->isMustTailCall() || isa<IntrinsicInst>(cb) || heap.origins.contains(cb) || borrowedUses.contains(cb) ||
          threadUses.contains(cb) || closedDecisions.contains(cb) || heapState.rustCustody.contains(cb)) continue;
      const DILocation *loc = cb->getDebugLoc().get();
      while (loc && !config.sourceMatches(loc->getFile())) loc = loc->getInlinedAt();
      Value *a = nullptr, *v = nullptr; unsigned k = 0; StringRef m; bool b1 = false, b2 = false, b3 = false;
      if (!loc || rustVolatileCall(*cb, a, v, k) || processBoundaryCall(*cb) || rustFenceCall(*cb) ||
          rustAtomicMethod(*cb, m, b1, b2, b3)) continue;
      if (Function *c = cb->getCalledFunction(); c && c != &function && isSmallRustMemoryHelper(*c, config, heapState)) worklist.push_back(cb);
    }
    bool progress = false;
    for (CallBase *cb : worklist) if (inlined < 64) {
      InlineFunctionInfo ifi;
      if (InlineFunction(*cb, ifi).isSuccess()) { ++inlined; progress = true; }
    }
    if (!progress) break;
  }
}

void instrumentAuthoredFunction(Module &module, Function &function, const DISubprogram *subprogram,
                                ObserverConfig &config, const ObserverHooks &hooks,
                                HeapModuleState &heapState,
                                const DenseMap<const CallBase *, ClosedMutexDecision> &closedDecisions,
                                unsigned &pthreadWork, ObserverEmitter &emitter,
                                SmallVectorImpl<GlobalAtomicLocation> &observedGlobals) {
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
  inlineRustMemoryHelpers(function, config, heapState, heap, borrowedUses, threadUses, closedDecisions);
  original.clear();
  mustTail = false;
  collectFunctionInstructions(function, original, mustTail);
  DenseSet<Instruction *> neededAllocations;
  DenseSet<Instruction *> neededFrees;
  computeFocusedHeapLifetimes(original, heap, config, neededAllocations, neededFrees);
  DenseMap<const Value *, const DIType *> localTypes;
  if (!config.focusedLines && !config.atomicOnly) collectLocalDITypes(function, localTypes);
  SmallVector<std::pair<CallBase *, const DILocation *>, 8> pendingInitCalls;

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
    if (location && !config.sourceMatches(location->getFile())) {
      const bool rustInlinedMemory = config.isRust && (
        isa<LoadInst>(instruction) || isa<StoreInst>(instruction) || isa<MemIntrinsic>(instruction) ||
        isa<AtomicRMWInst>(instruction) || isa<AtomicCmpXchgInst>(instruction) || isa<FenceInst>(instruction) ||
        wrappedVolatile);
      const bool rustInlinedIndirect = config.isRust && call && (isa<CallInst>(call) || isa<InvokeInst>(call)) &&
        !call->getCalledFunction() && !isa<InlineAsm>(call->getCalledOperand()) &&
        !isa<Function>(call->getCalledOperand()->stripPointerCasts());
      Function *directTarget = call ? call->getCalledFunction() : nullptr;
      const bool inlinedDynamicLoad = directTarget && directTarget->isDeclaration() &&
        (directTarget->getName() == "dlopen" || directTarget->getName() == "dlmopen");
      if (rustInlinedMemory || rustInlinedIndirect || inlinedDynamicLoad) {
        const DILocation *walked = location;
        while (walked && !config.sourceMatches(walked->getFile())) walked = walked->getInlinedAt();
        if (walked && config.sourceMatches(walked->getFile())) {
          location = walked;
        } else if (rustInlinedIndirect) {
          // Never silently drop an inlined Rust indirect call inside an authored function
          emitter.skip(function, location->getLine(), location->getColumn(), "rust-indirect-call", "unknown-call-target");
          continue;
        }
      }
    }
    if (!location || !config.sourceMatches(location->getFile())) continue;
    if (config.isRust && call && (isa<CallInst>(call) || isa<InvokeInst>(call))) {
      if (auto offset = scopedRustMutexOffset(*call, localTypes)) observeMutexBorrow(*call, *offset, *location, emitter);
    }
    if (!config.focusedLines && !config.atomicOnly && call && call->getType()->isPointerTy()) {
      if (const Function *callee = call->getCalledFunction(); callee &&
          isSafeSingleThreadedInitCallee(*callee, config, heapState)) {
        pendingInitCalls.push_back({call, location});
      }
    }
    if (instrumentCallControlAndSync(module, function, call, location, config, hooks, heapState.rustCustody,
          closedDecisions, pthreadDominators, pthreadWork, emitter))
      continue;
    if (instrumentHeapInstruction(module, function, instruction, call, location, config, hooks, heapState, heap,
          borrowedUses, threadUses, neededAllocations, neededFrees, allocationTokens, emitter))
      continue;
    instrumentComparisonCallsiteAndAssert(module, function, instruction, call, location, config, hooks, emitter);
    instrumentAtomicAndMemory(module, function, instruction, call, location, wrappedVolatile, wrappedAddress,
      wrappedValue, wrappedKind, config, hooks, emitter, localTypes, observedGlobals);
  }
  for (const auto &[initCall, initLoc] : pendingInitCalls) {
    instrumentCallResultAtomicInit(module, function, initCall, initLoc, localTypes, hooks, emitter);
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
    SmallVector<GlobalAtomicLocation, 16> observedGlobals;
    for (Function &function : module) {
      // Generated check forwarding code does not describe authored memory accesses
      if (function.isDeclaration() || function.getName().starts_with("__witnesslane_check_eq_")) continue;
      const auto *subprogram = function.getSubprogram();
      if (!subprogram || !config.sourceMatches(subprogram->getFile())) continue;
      instrumentAuthoredFunction(module, function, subprogram, config, hooks, heapState,
        closedDecisions, pthreadWork, emitter, observedGlobals);
    }
    if (config.isRust) observeRustBarriers(module, config, emitter);
    if (config.isRust) observeRustRwlocks(module, config, emitter);
    if (config.isC && !config.focusedLines && !config.atomicOnly && !containsInlineAssembly(module))
      for (GlobalVariable &object : module.globals()) observeStaticSync(object, config, emitter);
    instrumentGlobalAtomicInitializers(module, config, hooks, emitter, observedGlobals);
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
