// Heap proof preparation, transfer/borrow instrumentation, Rust allocator hooks, and C inline memory lowering

struct HeapModuleState {
  HeapTransfers transfers;
  std::unique_ptr<Module> transferPeer;
  std::unique_ptr<Module> transferRuntime;
  DenseSet<const Instruction *> qualifiedCreates;
  HeapThreadTransfers threadTransfers;
  std::optional<MixedScope> heapScope;
  DenseMap<const Instruction *, RustHeapWrapper> wrappers;
  DenseMap<Function *, HeapPlan> plans;
  RustAllocatorGraph rustAllocator{{}, {}, {}, false, true};
  DenseMap<const CallBase *, unsigned> rustCustody;
};

HeapModuleState prepareHeapModuleState(Module &module, const ObserverConfig &config, ObserverHooks &hooks,
                                       ObserverEmitter &emitter, bool authoredObserverSymbols,
                                       bool closedThreadCertified) {
  HeapModuleState state;
  LLVMContext &context = module.getContext();
  auto sourceMatches = [&](const DIFile *file) { return config.sourceMatches(file); };
  const char *peerPath = std::getenv("WL_OBSERVER_PEER_IR");
  if (!config.focusedLines && !config.atomicOnly && !authoredObserverSymbols) {
    const char *runtimePath = std::getenv("WL_OBSERVER_RUNTIME_IR");
    if (peerPath) state.transferPeer = heapTransferIR(module, peerPath, config.sourceFile);
    if (runtimePath) state.transferRuntime = heapTransferIR(module, runtimePath, config.sourceFile);
    SmallString<256> peerSource;
    if (state.transferPeer) {
      peerSource = sys::path::parent_path(config.sourceFile);
      sys::path::append(peerSource, config.isC ? "source.rs" : "source.c");
    }
    state.transfers = heapTransfers(module, state.transferPeer.get(), state.transferRuntime.get(), sourceMatches, peerSource);
  }
  const char *threadProfile = std::getenv("WL_OBSERVER_THREAD_HANDOFF_PROFILE");
  if (!config.focusedLines && !config.atomicOnly && !authoredObserverSymbols && config.isC && threadProfile &&
      (StringRef(threadProfile) == "single" || StringRef(threadProfile) == "mixed")) {
    const bool mixed = StringRef(threadProfile) == "mixed";
    if (auto handoffs = cThreadHandoffs(module, state.transferPeer.get(), mixed, sourceMatches)) {
      if (!closedThreadCertified) {
        if (auto proof = cThreadCustody(module, mixed ? state.transferPeer.get() : nullptr,
            mixed ? state.transferRuntime.get() : nullptr, *handoffs, sourceMatches, config.sourceFile)) {
          Function *main = module.getFunction("main");
          IRBuilder<> before(&*main->getEntryBlock().getFirstInsertionPt());
          before.CreateCall(module.getOrInsertFunction("witness_qualify_c_thread_libc", Type::getVoidTy(context)));
          json::Object receipt{{"cSourceSha256", proof->cSourceSha256}};
          if (!proof->rustSourceSha256.empty()) receipt["rustSourceSha256"] = proof->rustSourceSha256;
          config.inventory() << "WL_C_THREAD_CUSTODY " << json::Value(std::move(receipt)) << "\n";
        } else if (cPrivateJoinHandles(module, *handoffs)) {
          config.inventory() << "WL_C_JOIN_HANDLE_CUSTODY {\"cJoinHandleCustody\":true}\n";
        }
      }
      qualifyCThreadHandoffs(module, *handoffs, config.inventory(), state.qualifiedCreates);
    }
  }
  if (threadProfile && (StringRef(threadProfile) == "single" || StringRef(threadProfile) == "mixed") &&
      !state.qualifiedCreates.empty()) {
    state.threadTransfers = heapThreadTransfers(module, state.qualifiedCreates, state.transfers, sourceMatches,
      StringRef(threadProfile) == "single" && !std::getenv("WL_OBSERVER_PEER_IR") && !std::getenv("WL_OBSERVER_RUNTIME_IR"));
    addThreadTransferReceivers(module, state.transferPeer.get(), state.transferRuntime.get(),
      sourceMatches, state.threadTransfers, state.transfers);
  }
  if (config.isRust && state.transferRuntime && heapTransferModuleSafe(module) && (!peerPath ||
      (state.transferPeer && heapTransferModuleSafe(*state.transferPeer) && llvm::none_of(state.transferPeer->global_values(),
        [](const GlobalValue &value) { return value.getName().starts_with("__wl_"); })))) {
    SmallString<256> runtimeSource(sys::path::parent_path(config.sourceFile));
    sys::path::append(runtimeSource, "witness.rs");
    const auto hash = mixedSourceHash(runtimeSource);
    if (hash && *hash == witnessRuntimeSha256)
      state.heapScope = mixedScope(state.transferPeer ? *state.transferPeer : module, module, *state.transferRuntime, runtimeSource);
  }
  // Check the authored modules before creating internal aliases for borrowed pointers
  makeHeapBorrowEntries(module, state.transfers, &state.threadTransfers);
  declareObserverTransferHooks(module, hooks);

  // Only checked local core bodies may carry an allocation through a wrapper
  if (config.isRust && !config.atomicOnly && !authoredObserverSymbols) {
    SmallVector<CallBase *, 32> candidates;
    for (Function &function : module) {
      const auto *subprogram = function.getSubprogram();
      if (!subprogram || !config.sourceMatches(subprogram->getFile())) continue;
      for (BasicBlock &block : function) for (Instruction &instruction : block)
        if (auto *call = dyn_cast<CallBase>(&instruction)) candidates.push_back(call);
    }
    RustHeapWrapperCache cache;
    for (CallBase *call : candidates)
      if (auto proof = rustHeapWrapper(*call, cache)) state.wrappers[call] = *proof;
  }

  // Prove authored pointer effects before hooks change the bodies of local helpers
  for (Function &function : module) {
    if (function.isDeclaration() || function.getName().starts_with("__witnesslane_check_eq_")) continue;
    const auto *subprogram = function.getSubprogram();
    if (subprogram && config.sourceMatches(subprogram->getFile()))
      state.plans[&function] = heapPlan(function, state.transfers, state.threadTransfers, state.wrappers,
        state.transferRuntime.get(), state.transferPeer.get(), state.heapScope ? &*state.heapScope : nullptr);
  }

  if (config.isRust &&
      (std::getenv("WL_RUST_MUTEX_SITES") || std::getenv("WL_RUST_MUTEX_UNAVAILABLE"))) {
    observeRustMutexes(module, sourceMatches, [&](const Function &function, unsigned line, unsigned column, StringRef operation) {
      return emitter.site("rust-mutex", function, line, column, -1, false, false, 0, "", "", operation);
    }, [&](StringRef function, unsigned line, unsigned column, StringRef operation, StringRef reason) {
      emitter.skipNamed(function, line, column, operation, reason);
    });
  }

  const char *entryPath = std::getenv("WL_RUST_INERT_C_IR");
  if (config.isRust && llvm::any_of(module, [](const Function &function) {
        return !function.isDeclaration() && rustAllocatorFamily(function);
      })) config.inventory() << "WL_RUST_GLOBAL_ALLOCATOR\n";
  if (config.isRust) state.rustAllocator = rustAllocatorGraph(module);
  const auto inertC = config.isRust && entryPath ? inertCCompanion(module, entryPath) : std::nullopt;
  if (config.isRust && (!entryPath || inertC)) state.rustCustody = rustPthreadCustody(module, sourceMatches);
  if (!state.rustCustody.empty()) {
    config.inventory() << "WL_RUST_PTHREAD_PROFILE {\"compiler\":\"" << rustCompilerCommit << "\",\"proof\":\"boxed-pthread-v1\"";
    if (inertC) config.inventory() << ",\"inertC\":{\"sourcePath\":\"source.c\",\"irPath\":\"c.observed.ll\",\"sourceSha256\":\""
      << inertC->sourceSha256 << "\",\"irSha256\":\"" << inertC->irSha256 << "\"}";
    config.inventory() << "}\n";
  }
  return state;
}

void computeFocusedHeapLifetimes(const std::vector<Instruction *> &original, const HeapPlan &heap,
                                 const ObserverConfig &config, DenseSet<Instruction *> &neededAllocations,
                                 DenseSet<Instruction *> &neededFrees) {
  if (!config.focusedLines || config.atomicOnly) return;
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
    if (!location || !config.sourceMatches(location->getFile()) || !config.lines.count(location->getLine())) continue;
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

void instrumentRustAllocatorScope(Function &function, CallBase *call, const DILocation *location,
                                  const ObserverConfig &config, const ObserverHooks &hooks,
                                  const RustAllocatorGraph &rustAllocator, ObserverEmitter &emitter,
                                  std::set<std::pair<unsigned, unsigned>> &allocatorLocations,
                                  AllocaInst *&rustAllocSlot, AllocaInst *&rustAllocActive,
                                  DenseSet<BasicBlock *> &rustAllocUnwinds) {
  const Function *allocatorTarget = call ? call->getCalledFunction() : nullptr;
  if (!config.isRust || !allocatorTarget || !rustAllocator.reachable.contains(allocatorTarget)) return;
  const DILocation *source = location;
  while (source && !config.sourceMatches(source->getFile())) source = source->getInlinedAt();
  if (!source) return;
  const bool selected = !config.atomicOnly && (!config.focusedLines || config.lines.count(source->getLine()));
  if (rustAllocator.customAllocator || !rustAllocator.complete) {
    if (allocatorLocations.insert({source->getLine(), source->getColumn()}).second) {
      emitter.skip(function, source->getLine(), source->getColumn(), "rust-global-allocator",
        selected ? "unsupported-allocator" : "not-selected");
    }
    return;
  }
  if (!selected) {
    if (allocatorLocations.insert({source->getLine(), source->getColumn()}).second)
      emitter.skip(function, source->getLine(), source->getColumn(), "rust-global-allocator", "not-selected");
    return;
  }
  const bool canAlloc = rustAllocator.reachableAlloc.contains(allocatorTarget);
  const bool canFree = rustAllocator.reachableFree.contains(allocatorTarget);
  Instruction *normalAfter = call->getNextNode();
  if (auto *invoke = dyn_cast<InvokeInst>(call)) {
    BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
    normalAfter = edge ? edge->getTerminator() : nullptr;
  }
  if ((canAlloc || canFree) && normalAfter) {
    allocatorLocations.insert({source->getLine(), source->getColumn()});
    const unsigned allocId = canAlloc ? emitter.site("heapallocate", function, source->getLine(), source->getColumn(),
      -1, false, false, 0, "", "", "", false, "", "", 0, nullptr, "", 0, "rust-global") : 0;
    const unsigned freeId = canFree ? emitter.site("heapfree", function, source->getLine(), source->getColumn(),
      -1, false, false, 0, "", "", "", false, "", "", 0, nullptr, "", 0, "rust-global") : 0;
    IRBuilder<> before(call);
    Value *previous = before.CreateCall(hooks.rustAllocEnter, {ConstantInt::get(hooks.u32, allocId), ConstantInt::get(hooks.u32, freeId)});
    Type *i1Ty = Type::getInt1Ty(function.getContext());
    if (auto *invoke = dyn_cast<InvokeInst>(call)) {
      if (!rustAllocSlot) {
        IRBuilder<> entry(&*function.getEntryBlock().getFirstInsertionPt());
        rustAllocSlot = entry.CreateAlloca(hooks.u64, nullptr, "wl.rust.alloc");
        entry.CreateStore(ConstantInt::get(hooks.u64, 0), rustAllocSlot);
        rustAllocActive = entry.CreateAlloca(i1Ty, nullptr, "wl.rust.alloc.active");
        entry.CreateStore(ConstantInt::getFalse(i1Ty), rustAllocActive);
      }
      before.CreateStore(previous, rustAllocSlot);
      before.CreateStore(ConstantInt::getTrue(i1Ty), rustAllocActive);
      rustAllocUnwinds.insert(invoke->getUnwindDest());
    }
    IRBuilder<> after(normalAfter);
    if (isa<InvokeInst>(call) && rustAllocActive)
      after.CreateStore(ConstantInt::getFalse(i1Ty), rustAllocActive);
    after.CreateCall(hooks.rustAllocLeave, {previous});
  } else if (allocatorLocations.insert({source->getLine(), source->getColumn()}).second) {
    emitter.skip(function, source->getLine(), source->getColumn(), "rust-global-allocator", "unsupported-control-flow");
  }
}

// Returns true if the instruction was replaced and erased from the function
bool instrumentHeapInstruction(Module &module, Function &function, Instruction *instruction, CallBase *call,
                               const DILocation *location, const ObserverConfig &config, const ObserverHooks &hooks,
                               const HeapModuleState &state, const HeapPlan &heap,
                               const DenseSet<Instruction *> &borrowedUses, const DenseSet<Instruction *> &threadUses,
                               const DenseSet<Instruction *> &neededAllocations, const DenseSet<Instruction *> &neededFrees,
                               DenseMap<Instruction *, Value *> &allocationTokens, ObserverEmitter &emitter) {
  const bool selectedHeap = !config.focusedLines || config.lines.count(location->getLine());
  if (config.focusedLines && selectedHeap && heap.escapedUses.contains(instruction))
    emitter.skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
  if (config.atomicOnly || (!selectedHeap && !neededAllocations.contains(instruction) && !neededFrees.contains(instruction)))
    return false;

  auto *u32 = hooks.u32;
  auto *u64 = hooks.u64;
  Value *heapLanguage = ConstantInt::get(u32, config.isRust);
  auto *direct = dyn_cast<CallInst>(instruction);
  if (direct && state.threadTransfers.creates.contains(direct)) {
    Instruction *source = heap.origins.lookup(instruction);
    const bool borrowedCreate = borrowedUses.contains(instruction) && function.arg_size() >= 2;
    if (source || borrowedCreate) {
      Value *token = source ? allocationTokens.lookup(source)
                            : function.getArg(static_cast<unsigned>(function.arg_size() - 2));
      if (!token) token = ConstantInt::get(u64, 0);
      IRBuilder<> before(direct);
      SmallVector<Value *, 6> args(direct->args());
      args.push_back(before.CreateCall(hooks.heapThreadAvailable, {token}));
      SmallVector<Type *, 6> types;
      for (Value *arg : args) types.push_back(arg->getType());
      auto wrapper = module.getOrInsertFunction("__witnesslane_compiled_thread_create_heap",
        FunctionType::get(direct->getType(), types, false));
      CallInst *replacement = before.CreateCall(wrapper, args);
      replacement->setDebugLoc(direct->getDebugLoc());
      replacement->takeName(direct);
      direct->replaceAllUsesWith(replacement);
      direct->eraseFromParent();
      return true;
    }
  }
  if (call && state.transfers.calls.contains(instruction)) {
    const HeapTransferCall callInfo = state.transfers.calls.lookup(instruction);
    Instruction *source = heap.origins.lookup(instruction);
    const bool borrowedForward = borrowedUses.contains(instruction) && function.arg_size() >= 2;
    if (source || threadUses.contains(instruction) || borrowedForward) {
      IRBuilder<> before(call);
      Value *token = source ? allocationTokens.lookup(source) : nullptr;
      Value *originThread = ConstantInt::get(u64, 0);
      if (borrowedForward && !source) {
        token = function.getArg(static_cast<unsigned>(function.arg_size() - 2));
        originThread = function.getArg(static_cast<unsigned>(function.arg_size() - 1));
      } else if (!source) {
        IRBuilder<> entry(&*function.getEntryBlock().getFirstInsertionPt());
        Value *slot = entry.CreateAlloca(u64, nullptr, "heap.origin.thread");
        token = before.CreateCall(hooks.heapThreadBorrowOrigin, {slot});
        originThread = before.CreateLoad(u64, slot);
      }
      if (!token) token = ConstantInt::get(u64, 0);
      Function *target = call->getCalledFunction();
      // One pointer value and its allocation token cross the actual call
      Value *pointer = before.CreateFreeze(call->getArgOperand(callInfo.pointerArg));
      call->setArgOperand(callInfo.pointerArg, pointer);
      SmallVector<Value *, 6> borrowArgs;
      for (Value *arg : call->args()) borrowArgs.push_back(arg);
      borrowArgs.push_back(token);
      borrowArgs.push_back(originThread);
      if (callInfo.localInternal) {
        if (Function *borrowed = module.getFunction(heapBorrowName(target->getName()))) {
          CallBase *borrowCall = nullptr;
          if (auto *invoke = dyn_cast<InvokeInst>(call))
            borrowCall = before.CreateInvoke(borrowed, invoke->getNormalDest(), invoke->getUnwindDest(), borrowArgs);
          else borrowCall = before.CreateCall(borrowed, borrowArgs);
          borrowCall->setAttributes(call->getAttributes());
          borrowCall->setCallingConv(call->getCallingConv());
          borrowCall->setDebugLoc(call->getDebugLoc());
          if (!call->getType()->isVoidTy()) call->replaceAllUsesWith(borrowCall);
          call->eraseFromParent();
          return true;
        }
      } else if (direct) {
        auto canonical = module.getOrInsertFunction(heapTargetName(target->getName()), target->getFunctionType());
        auto borrowed = module.getOrInsertFunction(heapBorrowName(target->getName()), heapBorrowType(target->getFunctionType()));
        cast<GlobalValue>(canonical.getCallee())->setVisibility(GlobalValue::HiddenVisibility);
        cast<GlobalValue>(borrowed.getCallee())->setVisibility(GlobalValue::HiddenVisibility);
        Value *actualAddress = before.CreatePtrToInt(direct->getCalledOperand(), u64);
        Value *canonicalAddress = before.CreatePtrToInt(canonical.getCallee(), u64);
        // A runtime check keeps LLVM from folding distinct declarations apart
        Value *same = before.CreateCall(hooks.heapTransferSame, {actualAddress, canonicalAddress});
        Value *sameTarget = before.CreateICmpNE(same, ConstantInt::get(u32, 0));
        Instruction *matchedTerminator = nullptr, *otherTerminator = nullptr;
        SplitBlockAndInsertIfThenElse(sameTarget, direct, &matchedTerminator, &otherTerminator);
        BasicBlock *merge = direct->getParent();
        direct->moveBefore(otherTerminator->getIterator());
        IRBuilder<> fallback(direct);
        fallback.CreateCall(hooks.heapTransferUnavailable);
        IRBuilder<> matched(matchedTerminator);
        CallInst *borrowCall = matched.CreateCall(borrowed, borrowArgs);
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
  }
  if (direct && heap.allocations.count(instruction) && direct->getNextNode() && cAllocatorCall(direct, "realloc")) {
    unsigned freeId = emitter.site("heapfree", function, location->getLine(), location->getColumn(), -1,
      false, false, 0, "", "", "realloc");
    unsigned allocId = emitter.site("heapallocate", function, location->getLine(), location->getColumn(), -1,
      false, false, 0, "", "", "realloc");
    Instruction *source = heap.origins.lookup(instruction);
    Value *token = source ? allocationTokens.lookup(source) : nullptr;
    if (!token) token = ConstantInt::get(u64, 0);
    IRBuilder<> before(direct);
    Value *oldAddress = before.CreatePtrToInt(before.CreateFreeze(direct->getArgOperand(0)), u64);
    Value *oldBase = source ? before.CreatePtrToInt(before.CreateFreeze(source), u64) : ConstantInt::get(u64, 0);
    Value *size = before.CreateFreeze(direct->getArgOperand(1));
    Value *attempt = before.CreateCall(hooks.heapReallocAttempt,
      {ConstantInt::get(u32, freeId), oldAddress, token, size, heapLanguage});
    IRBuilder<> after(direct->getNextNode());
    Value *address = after.CreatePtrToInt(after.CreateFreeze(direct), u64);
    allocationTokens[instruction] = after.CreateCall(hooks.heapReallocResult,
      {ConstantInt::get(u32, freeId), ConstantInt::get(u32, allocId), attempt,
       oldAddress, oldBase, token, address, size, heapLanguage});
    if (heap.escaped.count(instruction)) emitter.skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
  } else if (direct && heap.allocations.count(instruction) && direct->getNextNode()) {
    IRBuilder<> beforeAlloc(direct);
    beforeAlloc.CreateCall(hooks.heapDirectEnter);
    IRBuilder<> after(direct->getNextNode());
    unsigned id = emitter.site("heapallocate", function, location->getLine(), location->getColumn(), -1, false, false);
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
    allocationTokens[instruction] = after.CreateCall(hooks.heapAllocate,
      {ConstantInt::get(u32, id), address, size, allocatorKind, heapLanguage});
    if (heap.escaped.count(instruction)) emitter.skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
  }
  if (cAllocatorCall(direct, "free") && direct->getNextNode()) {
    IRBuilder<> before(direct);
    Instruction *source = heap.origins.lookup(instruction);
    const bool borrowedFree = borrowedUses.contains(instruction);
    const bool threadFree = threadUses.contains(instruction);
    const unsigned nonHeap = (!source && !borrowedFree && !threadFree)
      ? knownNonHeapOrigin(direct->getArgOperand(0)) : 0;
    const StringRef provenance = nonHeap == 1 ? "stack" : nonHeap == 2 ? "global" : "";
    unsigned id = emitter.site("heapfree", function, location->getLine(), location->getColumn(), -1,
      false, false, 0, "", "", "", false, "", "", 0, nullptr, "", 0, "c-malloc", provenance);
    Value *token = source ? allocationTokens.lookup(source) : nullptr;
    if (!token) token = ConstantInt::get(u64, 0);
    Value *address = before.CreatePtrToInt(before.CreateFreeze(direct->getArgOperand(0)), u64);
    const unsigned borrowTokenArg = borrowedFree ? static_cast<unsigned>(function.arg_size() - 2) : 0;
    const unsigned borrowThreadArg = borrowedFree ? static_cast<unsigned>(function.arg_size() - 1) : 0;
    Value *attempt = threadFree
      ? before.CreateCall(hooks.heapThreadFree, {ConstantInt::get(u32, id), address, heapLanguage})
      : borrowedFree
        ? before.CreateCall(hooks.heapTransferFree, {ConstantInt::get(u32, id), address, function.getArg(borrowTokenArg), function.getArg(borrowThreadArg), heapLanguage})
        : nonHeap
          ? before.CreateCall(hooks.heapNonHeapFreeAttempt, {ConstantInt::get(u32, id), address, ConstantInt::get(u32, nonHeap), heapLanguage})
          : before.CreateCall(hooks.heapFreeAttempt, {ConstantInt::get(u32, id), address, token, heapLanguage});
    IRBuilder<> after(direct->getNextNode());
    after.CreateCall(hooks.heapFreeComplete, {ConstantInt::get(u32, id), attempt, heapLanguage});
  }
  Instruction *source = heap.origins.lookup(instruction);
  const bool borrowed = borrowedUses.contains(instruction);
  const bool threadUse = threadUses.contains(instruction);
  const auto wrappedHeap = state.wrappers.find(instruction);
  if (selectedHeap && (source || borrowed) && call && wrappedHeap != state.wrappers.end()) {
    const RustHeapWrapper &access = wrappedHeap->second;
    Value *token = borrowed ? function.getArg(static_cast<unsigned>(function.arg_size() - 2)) : allocationTokens.lookup(source);
    if (token) {
      unsigned id = emitter.site("heapaccess", function, location->getLine(), location->getColumn(), -1,
        access.atomic, access.isVolatile, access.width, "", "",
        access.mode == 0 ? "read" : access.mode == 1 ? "write" : "read-write");
      IRBuilder<> before(call);
      Value *pointer = before.CreatePtrToInt(before.CreateFreeze(call->getArgOperand(0)), u64);
      if (borrowed) {
        before.CreateCall(hooks.heapTransferAccess, {ConstantInt::get(u32, id), pointer, token,
          function.getArg(static_cast<unsigned>(function.arg_size() - 1)),
          ConstantInt::get(u32, access.width), ConstantInt::get(u32, access.mode),
          ConstantInt::get(u32, access.atomic), heapLanguage});
      } else {
        before.CreateCall(hooks.heapAccess, {ConstantInt::get(u32, id), pointer, token,
          ConstantInt::get(u32, access.width), ConstantInt::get(u32, access.mode),
          ConstantInt::get(u32, access.atomic), heapLanguage});
      }
    } else emitter.skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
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
    Value *token = borrowed ? function.getArg(static_cast<unsigned>(function.arg_size() - 2)) : allocationTokens.lookup(source);
    if (address && type && type->isSized()) {
      if (!token && !threadUse) {
        // A dependency without a usable site cannot supply a token
        emitter.skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-provenance");
      } else {
        TypeSize size = module.getDataLayout().getTypeStoreSize(type);
        if (!size.isScalable() && (size.getFixedValue() == 1 || size.getFixedValue() == 2 ||
            size.getFixedValue() == 4 || size.getFixedValue() == 8)) {
          unsigned width = static_cast<unsigned>(size.getFixedValue());
          StringRef operation = mode == 0 ? "read" : mode == 1 ? "write" : "read-write";
          unsigned id = emitter.site("heapaccess", function, location->getLine(), location->getColumn(), -1,
            isAtomic, isVolatile, width, "", "", operation);
          IRBuilder<> before(instruction);
          Value *pointer = before.CreatePtrToInt(before.CreateFreeze(address), u64);
          if (threadUse) {
            before.CreateCall(hooks.heapThreadAccess, {ConstantInt::get(u32, id), pointer, ConstantInt::get(u32, width),
              ConstantInt::get(u32, mode), ConstantInt::get(u32, isAtomic), heapLanguage});
          } else if (borrowed) {
            before.CreateCall(hooks.heapTransferAccess, {ConstantInt::get(u32, id), pointer, token,
              function.getArg(static_cast<unsigned>(function.arg_size() - 1)),
              ConstantInt::get(u32, width), ConstantInt::get(u32, mode), ConstantInt::get(u32, isAtomic), heapLanguage});
          } else {
            before.CreateCall(hooks.heapAccess, {ConstantInt::get(u32, id), pointer, token,
              ConstantInt::get(u32, width), ConstantInt::get(u32, mode), ConstantInt::get(u32, isAtomic), heapLanguage});
          }
        } else emitter.skip(function, location->getLine(), location->getColumn(), "heap-access", "unsupported-width");
      }
    }
  }
  return false;
}

void instrumentRustGlobalAllocatorCalls(Module &module, const ObserverConfig &config,
                                        const ObserverHooks &hooks, const RustAllocatorGraph &rustAllocator) {
  if (!config.isRust || !rustAllocator.complete || rustAllocator.customAllocator || config.atomicOnly) return;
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
        IRBuilder<> before(call);
        before.CreateCall(hooks.rustDirectEnter);
        IRBuilder<> after(normalAfter);
        after.CreateCall(hooks.rustDirectLeave);
        Value *address = after.CreatePtrToInt(after.CreateFreeze(call), hooks.u64);
        Value *size = after.CreateFreeze(call->getArgOperand(0));
        Value *alignment = after.CreateFreeze(call->getArgOperand(1));
        after.CreateCall(hooks.rustHeapAllocate, {address, size, alignment});
      } else if (op == RustAllocatorOp::Dealloc) {
        IRBuilder<> before(call);
        Value *address = before.CreatePtrToInt(before.CreateFreeze(call->getArgOperand(0)), hooks.u64);
        Value *size = before.CreateFreeze(call->getArgOperand(1));
        Value *alignment = before.CreateFreeze(call->getArgOperand(2));
        Value *attempt = before.CreateCall(hooks.rustHeapFreeAttempt, {address, size, alignment});
        before.CreateCall(hooks.rustDirectEnter);
        IRBuilder<> after(normalAfter);
        after.CreateCall(hooks.rustDirectLeave);
        after.CreateCall(hooks.rustHeapFreeComplete, {attempt});
      } else if (op == RustAllocatorOp::Realloc) {
        IRBuilder<> before(call);
        Value *oldAddress = before.CreatePtrToInt(before.CreateFreeze(call->getArgOperand(0)), hooks.u64);
        Value *oldSize = before.CreateFreeze(call->getArgOperand(1));
        Value *alignment = before.CreateFreeze(call->getArgOperand(2));
        Value *attempt = before.CreateCall(hooks.rustHeapReallocAttempt, {oldAddress, oldSize, alignment});
        before.CreateCall(hooks.rustDirectEnter);
        IRBuilder<> after(normalAfter);
        after.CreateCall(hooks.rustDirectLeave);
        Value *newAddress = after.CreatePtrToInt(after.CreateFreeze(call), hooks.u64);
        Value *newSize = after.CreateFreeze(call->getArgOperand(3));
        after.CreateCall(hooks.rustHeapReallocResult, {attempt, newAddress, newSize, alignment});
      }
    }
  }
}

void lowerBoundedCInlineMemory(Module &module, const ObserverConfig &config) {
  if (!config.isC) return;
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
