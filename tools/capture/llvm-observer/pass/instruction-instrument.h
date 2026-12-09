// Per-instruction instrumentation: calls, pthread/barrier sync, comparisons, assertions, atomics, and memory ops

// Returns true if the instruction was handled as a pthread/barrier call and should skip further hooks
bool instrumentCallControlAndSync(Module &module, Function &function, CallBase *call, const DILocation *location,
                                  const ObserverConfig &config, const ObserverHooks &hooks,
                                  const DenseMap<const CallBase *, unsigned> &rustCustody,
                                  const DenseMap<const CallBase *, ClosedMutexDecision> &closedDecisions,
                                  std::unique_ptr<DominatorTree> &pthreadDominators, unsigned &pthreadWork,
                                  ObserverEmitter &emitter) {
  if (!call) return false;
  if (config.isRust && (isa<CallInst>(call) || isa<InvokeInst>(call)) && !call->getCalledFunction() &&
      !isa<InlineAsm>(call->getCalledOperand()) &&
      !isa<Function>(call->getCalledOperand()->stripPointerCasts()) &&
      call->getCalledOperand()->getType()->isPointerTy() &&
      module.getDataLayout().getPointerTypeSizeInBits(call->getCalledOperand()->getType()) <= 64) {
    unsigned id = emitter.site("indirect-call", function, location->getLine(), location->getColumn(), -1, false, false);
    IRBuilder<> before(call);
    Value *target = before.CreateFreeze(call->getCalledOperand());
    call->setCalledOperand(target);
    before.CreateCall(hooks.indirectCall, {ConstantInt::get(hooks.u32, id), before.CreatePtrToInt(target, hooks.u64)});
  }
  {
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
      unsigned id = emitter.site("module-load", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", target->getName());
      IRBuilder<> before(call);
      Value *namespaceId = namespaced ? before.CreateFreeze(call->getArgOperand(0)) : ConstantInt::get(hooks.u64, 0);
      before.CreateCall(hooks.moduleLoad, {ConstantInt::get(hooks.u32, id), ConstantInt::get(hooks.u32, 0), namespaceId});
      Instruction *next = nullptr;
      if (auto *direct = dyn_cast<CallInst>(call)) next = direct->getNextNode();
      else if (auto *invoke = dyn_cast<InvokeInst>(call); invoke && invoke->getNormalDest()->getSinglePredecessor())
        next = &*invoke->getNormalDest()->getFirstInsertionPt();
      if (next) {
        IRBuilder<> after(next);
        Value *success = after.CreateIsNotNull(after.CreateFreeze(call));
        after.CreateCall(hooks.moduleLoad, {ConstantInt::get(hooks.u32, id), ConstantInt::get(hooks.u32, 1), after.CreateZExt(success, hooks.u64)});
      }
    }
  }
  if (auto found = closedDecisions.find(call); found != closedDecisions.end()) {
    const ClosedMutexDecision &decision = found->second;
    if (decision.peerClosed) {
      unsigned id = emitter.site("pthread", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", decision.operation, false, "", "", 0, nullptr, "", 0, "c-malloc", "", true);
      observePthreadCall(*call, module, decision.operation, "g-r-pthread-" + std::to_string(id),
        true, false, false, false);
    } else {
      unsigned id = emitter.site("pthread", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", decision.operation, false, "", "", 0, nullptr, decision.closedSite);
      observePthreadCall(*call, module, decision.operation, "g-c-pthread-" + std::to_string(id),
        true, false, decision.closedDynamic, decision.popSiteArg);
    }
    return true;
  }
  PthreadTarget target = pthreadTarget(*call, pthreadDominators, pthreadWork);
  StringRef barrier = pthreadBarrierOperation(target.function);
  if (!barrier.empty()) {
    if (target.resolved && supportedPthreadBarrierCall(*call, *target.function, barrier)) {
      unsigned id = emitter.site("pthread-barrier", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", barrier);
      std::string name = std::string(config.isRust ? "g-r-pthread-barrier-" : "g-c-pthread-barrier-") + std::to_string(id);
      observePthreadCall(*call, module, barrier, name);
    } else emitter.skip(function, location->getLine(), location->getColumn(), barrier, "unsupported-operation");
    return true;
  }
  StringRef operation = pthreadMutexOperation(target.function);
  if (!operation.empty()) {
    if (target.resolved && supportedPthreadCall(*call, *target.function, operation)) {
      // Calls already routed through C source wrappers have a different target symbol
      const unsigned group = rustCustody.lookup(call);
      unsigned id = emitter.site("pthread", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", operation, false, "", "", 0, nullptr, "", group);
      std::string name = std::string(config.isRust ? "g-r-pthread-" : "g-c-pthread-") + std::to_string(id);
      observePthreadCall(*call, module, operation, name, false, group && operation == "pthread_mutex_init");
    } else emitter.skip(function, location->getLine(), location->getColumn(), operation, "unsupported-operation");
    return true;
  }
  return false;
}

void instrumentComparisonCallsiteAndAssert(Module &module, Function &function, Instruction *instruction, CallBase *call,
                                           const DILocation *location, ObserverConfig &config, const ObserverHooks &hooks,
                                           ObserverEmitter &emitter) {
  if (auto *comparison = dyn_cast<ICmpInst>(instruction); comparison &&
      !config.atomicOnly && (!config.focusedLines || config.lines.count(location->getLine())) &&
      storedComparison(*comparison)) {
    Type *operand = comparison->getOperand(0)->getType();
    unsigned bits = operand->isIntegerTy() ? operand->getIntegerBitWidth() : 0;
    Instruction *nextInstruction = comparison->getNextNode();
    if ((bits == 8 || bits == 16 || bits == 32 || bits == 64) && nextInstruction) {
      IRBuilder<> after(nextInstruction);
      unsigned id = emitter.site("comparison", function, location->getLine(), location->getColumn(), -1,
        false, false, bits / 8, "", "", "", false, ICmpInst::getPredicateName(comparison->getPredicate()));
      auto extend = [&](Value *value) { return after.CreateZExtOrTrunc(after.CreateFreeze(value), hooks.u64); };
      after.CreateCall(hooks.predicate, {ConstantInt::get(hooks.u32, id), ConstantInt::get(hooks.u32, bits / 8),
        ConstantInt::get(hooks.u32, comparisonCode(comparison->getPredicate())), extend(comparison->getOperand(0)),
        extend(comparison->getOperand(1)), after.CreateZExt(after.CreateFreeze(comparison), hooks.u32)});
    }
  }
  if (auto *direct = dyn_cast<CallInst>(instruction); direct && !config.atomicOnly &&
      (!config.focusedLines || config.lines.count(location->getLine()))) {
    Function *target = direct->getCalledFunction();
    DISubprogram *origin = target ? target->getSubprogram() : nullptr;
    if (target && !target->isDeclaration() && !target->isInterposable() && origin && config.sourceMatches(origin->getFile()) &&
        !origin->getName().empty() && origin->getLine() && !direct->isMustTailCall()) {
      unsigned bits = direct->getType()->isIntegerTy() ? direct->getType()->getIntegerBitWidth() : 0;
      unsigned width = bits == 8 || bits == 16 || bits == 32 || bits == 64 ? bits / 8 : 0;
      IRBuilder<> before(direct);
      unsigned id = emitter.site("callsite", function, location->getLine(), location->getColumn(), -1,
        false, false, width, "", "", "", false, "", origin->getName(), origin->getLine());
      before.CreateCall(hooks.callsite, {ConstantInt::get(hooks.u32, id)});
    }
  }
  if (call && !location->getInlinedAt()) {
    Function *target = call->getCalledFunction();
    if (target && target->isDeclaration() && target->getName() == "__assert_fail" && call->arg_size() == 4) {
      LLVMContext &context = module.getContext();
      for (auto &assertion : config.assertions) {
        if (assertion.line != location->getLine() || assertion.column != location->getColumn()) continue;
        if (assertion.emitted) report_fatal_error("assertion compiler location is ambiguous");
        IRBuilder<> before(instruction);
        auto event = module.getOrInsertFunction("witness_event", Type::getVoidTy(context), hooks.u32,
          PointerType::get(context, 0), hooks.u64, hooks.u64);
        const std::string name = "g-c-assert-" + std::to_string(assertion.offset);
        before.CreateCall(event, {ConstantInt::get(hooks.u32, 11), before.CreateGlobalString(name),
          ConstantInt::get(hooks.u64, 0), ConstantInt::get(hooks.u64, 1)});
        assertion.emitted = true;
      }
    }
  }
}

void instrumentRustAtomicCall(const Module &module, const Function &function, Instruction *instruction, CallBase *call,
                              const DILocation *location, StringRef rustMethod, bool rustBoolean, bool rustPointer,
                              bool rustCompare, bool rustLoad, bool rustStore, bool rustRmw,
                              const ObserverHooks &hooks, ObserverEmitter &emitter) {
  auto *u32 = hooks.u32;
  auto *u64 = hooks.u64;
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
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-operation");
      return;
    }
    const unsigned bits = atomicValueBits(module.getDataLayout(), call->getArgOperand(1)->getType(), rustBoolean);
    const int successOrder = rustOrder(call->getArgOperand(3));
    const int failureOrder = rustOrder(call->getArgOperand(4));
    if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", rustPointer ? "unsupported-pointer" : "unsupported-width");
      return;
    }
    if (successOrder < 0 || failureOrder < 0 || failureOrder == 2 || failureOrder == 3) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-order");
      return;
    }
    // The decoder only returns codes from zero through four
    const unsigned successCode = static_cast<unsigned>(successOrder);
    const unsigned failureCode = static_cast<unsigned>(failureOrder);
    if (module.getDataLayout().getPointerTypeSizeInBits(call->getArgOperand(0)->getType()) > 64 ||
        module.getDataLayout().isNonIntegralPointerType(call->getArgOperand(0)->getType())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-pointer");
      return;
    }
    Instruction *insertion = instruction->getNextNode();
    if (auto *invoke = dyn_cast<InvokeInst>(instruction)) {
      BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
      insertion = edge ? edge->getTerminator() : nullptr;
    }
    if (!insertion) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-control-flow");
      return;
    }
    IRBuilder<> after(insertion);
    unsigned id = emitter.site("atomiccompareexchange", function, location->getLine(), location->getColumn(), -1,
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
    after.CreateCall(hooks.compare, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8), expected,
      extend(call->getArgOperand(2)), oldBits, address, success,
      ConstantInt::get(u32, successCode), ConstantInt::get(u32, failureCode), ConstantInt::get(u32, weak)});
    if (rustPointer) emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
    return;
  }
  const unsigned expectedArgs = rustLoad ? 2 : 3;
  Value *operand = !rustLoad && call->arg_size() > 1 ? call->getArgOperand(1) : nullptr;
  Value *value = rustStore ? operand : call;
  if (call->arg_size() != expectedArgs || !call->getArgOperand(0)->getType()->isPointerTy() ||
      !value || (!value->getType()->isIntegerTy() && !value->getType()->isPointerTy()) ||
      (rustRmw && operand->getType() != value->getType()) || (rustPointer && rustMethod == "fetch_add")) {
    emitter.skip(function, location->getLine(), location->getColumn(), rustRmw ? "atomic-rmw" : rustLoad ? "load" : "store", "unsupported-operation");
    return;
  }
  const unsigned bits = atomicValueBits(module.getDataLayout(), value->getType(), rustBoolean);
  const int order = rustOrder(call->getArgOperand(expectedArgs - 1));
  const StringRef operation = rustRmw ? "atomic-rmw" : rustLoad ? "load" : "store";
  if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
    emitter.skip(function, location->getLine(), location->getColumn(), operation, rustPointer ? "unsupported-pointer" : "unsupported-width");
    return;
  }
  if (order < 0 || (rustLoad && (order == 2 || order == 3)) || (rustStore && (order == 1 || order == 3))) {
    emitter.skip(function, location->getLine(), location->getColumn(), operation, "unsupported-order");
    return;
  }
  // The decoder only returns codes from zero through four
  const unsigned orderCodeValue = static_cast<unsigned>(order);
  if (module.getDataLayout().getPointerTypeSizeInBits(call->getArgOperand(0)->getType()) > 64 ||
      module.getDataLayout().isNonIntegralPointerType(call->getArgOperand(0)->getType())) {
    emitter.skip(function, location->getLine(), location->getColumn(), operation, "unsupported-pointer");
    return;
  }
  Instruction *insertion = instruction->getNextNode();
  if (auto *invoke = dyn_cast<InvokeInst>(instruction)) {
    BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
    insertion = edge ? edge->getTerminator() : nullptr;
  }
  if (!insertion) {
    emitter.skip(function, location->getLine(), location->getColumn(), rustRmw ? "atomic-rmw" : rustLoad ? "load" : "store", "unsupported-control-flow");
    return;
  }
  IRBuilder<> after(insertion);
  const bool exchange = rustMethod == "swap";
  const StringRef rmwOperationName = exchange ? "exchange" : "fetch-add";
  unsigned id = emitter.site(rustRmw ? "atomicrmw" : rustLoad ? "valueread" : "valuewrite", function,
    location->getLine(), location->getColumn(), -1, true, false, bits / 8, orderName(orderCodeValue), "",
    rustRmw ? rmwOperationName : "", false, "", "", 0, call->getArgOperand(0));
  auto extend = [&](Value *input) { return atomicValue(after, input, u64); };
  auto *address = after.CreatePtrToInt(after.CreateFreeze(call->getArgOperand(0)), u64);
  if (rustRmw) {
    auto *old = after.CreateFreeze(call);
    auto *argument = after.CreateFreeze(operand);
    auto *result = exchange ? argument : after.CreateAdd(old, argument);
    after.CreateCall(hooks.rmw, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
      ConstantInt::get(u32, exchange ? 0 : 1), extend(argument), extend(old), extend(result),
      address, ConstantInt::get(u32, orderCodeValue)});
  } else {
    after.CreateCall(hooks.memory, {ConstantInt::get(u32, rustLoad ? 4 : 5), ConstantInt::get(u32, id),
      ConstantInt::get(u32, bits / 8), extend(value), address});
  }
  if (rustPointer) emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
}

static bool isNonEscapingLocalAlloca(const Value *ptr) {
  const auto *alloca = dyn_cast<AllocaInst>(ptr);
  if (!alloca) return false;
  for (const User *user : alloca->users()) {
    if (const auto *load = dyn_cast<LoadInst>(user)) {
      if (load->getPointerOperand() != alloca) return false;
    } else if (const auto *store = dyn_cast<StoreInst>(user)) {
      if (store->getPointerOperand() != alloca || store->getValueOperand() == alloca) return false;
    } else if (const auto *ii = dyn_cast<IntrinsicInst>(user)) {
      const auto id = ii->getIntrinsicID();
      if (id != Intrinsic::lifetime_start && id != Intrinsic::lifetime_end) return false;
    } else {
      return false;
    }
  }
  return true;
}

void instrumentAtomicAndMemory(const Module &module, const Function &function, Instruction *instruction, CallBase *call,
                               const DILocation *location, bool wrappedVolatile, Value *wrappedAddress,
                               Value *wrappedValue, unsigned wrappedKind, const ObserverConfig &config,
                               const ObserverHooks &hooks, ObserverEmitter &emitter) {
  auto *u32 = hooks.u32;
  auto *u64 = hooks.u64;
  StringRef rustMethod;
  bool rustBoolean = false, rustPointer = false, rustSupported = false;
  const bool rustAtomic = call && config.isRust &&
    rustAtomicMethod(*call, rustMethod, rustBoolean, rustPointer, rustSupported);
  const bool rustCompare = rustAtomic && (rustMethod == "compare_exchange" || rustMethod == "compare_exchange_weak");
  const bool rustLoad = rustAtomic && rustMethod == "load";
  const bool rustStore = rustAtomic && rustMethod == "store";
  const bool rustRmw = rustAtomic && (rustMethod == "swap" || rustMethod == "fetch_add");
  const bool rustUnknownRmw = rustAtomic && rustMethod.starts_with("fetch_") && rustMethod != "fetch_add";
  const bool fenceOperation = isa<FenceInst>(instruction) ||
    (call && config.isRust && rustFenceCall(*call));
  const bool compareOperation = isa<AtomicCmpXchgInst>(instruction) || rustCompare;
  const bool rmwOperation = isa<AtomicRMWInst>(instruction) || rustRmw || rustUnknownRmw;
  const bool loadOperation = isa<LoadInst>(instruction) || rustLoad || (wrappedVolatile && wrappedKind == 4);
  const bool storeOperation = isa<StoreInst>(instruction) || rustStore || (wrappedVolatile && wrappedKind == 5);
  const auto *atomicLoad = dyn_cast<LoadInst>(instruction);
  const auto *atomicStore = dyn_cast<StoreInst>(instruction);
  const bool atomicAccess = rustLoad || rustStore || (atomicLoad && atomicLoad->isAtomic()) || (atomicStore && atomicStore->isAtomic());
  // Record omitted locations as compile-time coverage without installing a hot-path hook
  if ((fenceOperation || compareOperation || rmwOperation || loadOperation || storeOperation) &&
      ((config.atomicOnly && !fenceOperation && !compareOperation && !rmwOperation && !atomicAccess) ||
       (config.focusedLines && config.lines.find(location->getLine()) == config.lines.end()))) {
    emitter.skip(function, location->getLine(), location->getColumn(),
      fenceOperation ? "atomic-fence" : compareOperation ? "compare-exchange" : rmwOperation ? "atomic-rmw" : loadOperation ? "load" : "store", "not-selected");
    return;
  }
  if (fenceOperation) {
    emitter.skip(function, location->getLine(), location->getColumn(), "atomic-fence", "unsupported-operation");
    return;
  }
  if (rustAtomic && !rustSupported && (rustCompare || rustRmw || rustUnknownRmw || rustLoad || rustStore)) {
    emitter.skip(function, location->getLine(), location->getColumn(), rustCompare ? "compare-exchange" :
      rustRmw || rustUnknownRmw ? "atomic-rmw" : rustLoad ? "load" : "store", "unsupported-operation");
    return;
  }
  if (rustAtomic && rustMethod == "compare_and_swap") {
    emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-operation");
    return;
  }
  if (rustUnknownRmw) {
    emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-operation");
    return;
  }
  if (rustCompare || rustLoad || rustStore || rustRmw) {
    instrumentRustAtomicCall(module, function, instruction, call, location, rustMethod, rustBoolean, rustPointer,
      rustCompare, rustLoad, rustStore, rustRmw, hooks, emitter);
    return;
  }

  Value *address = nullptr;
  Value *value = nullptr;
  bool isAtomic = false, isVolatile = false;
  StringRef ordering;
  unsigned kind = 0;
  if (auto *load = dyn_cast<LoadInst>(instruction)) {
    Type *ty = load->getType();
    const bool nonIntScalar = ty->isPointerTy() || ty->isFloatTy() || ty->isDoubleTy();
    if (!ty->isIntegerTy() && !(!load->isAtomic() && nonIntScalar) && !(load->isAtomic() && ty->isPointerTy())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "load", "non-integer");
      return;
    }
    if (!load->isAtomic() && !load->isVolatile() && (nonIntScalar || !config.focusedLines) &&
        isNonEscapingLocalAlloca(load->getPointerOperand())) {
      return;
    }
    address = load->getPointerOperand(); value = load; kind = 4;
    isAtomic = load->isAtomic(); isVolatile = load->isVolatile();
    if (isAtomic) ordering = toIRString(load->getOrdering());
  } else if (auto *store = dyn_cast<StoreInst>(instruction)) {
    Type *ty = store->getValueOperand()->getType();
    const bool nonIntScalar = ty->isPointerTy() || ty->isFloatTy() || ty->isDoubleTy();
    if (!ty->isIntegerTy() && !(!store->isAtomic() && nonIntScalar) && !(store->isAtomic() && ty->isPointerTy())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "store", "non-integer");
      return;
    }
    if (!store->isAtomic() && !store->isVolatile() && (nonIntScalar || !config.focusedLines) &&
        isNonEscapingLocalAlloca(store->getPointerOperand())) {
      return;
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
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-operation");
      return;
    }
    const unsigned bits = atomicValueBits(module.getDataLayout(), rmw->getValOperand()->getType());
    if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-width");
      return;
    }
    if (module.getDataLayout().getPointerTypeSizeInBits(rmw->getPointerOperand()->getType()) > 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-pointer");
      return;
    }
    Instruction *insertion = rmw->getNextNode();
    if (!insertion) {
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-control-flow");
      return;
    }
    IRBuilder<> after(insertion);
    unsigned id = emitter.site("atomicrmw", function, location->getLine(), location->getColumn(), -1, true,
      rmw->isVolatile(), bits / 8, toIRString(rmw->getOrdering()), "", exchange ? "exchange" : "fetch-add",
      false, "", "", 0, rmw->getPointerOperand());
    auto *operand = after.CreateFreeze(rmw->getValOperand());
    auto *observed = after.CreateFreeze(rmw);
    auto *result = exchange ? operand : after.CreateAdd(observed, operand);
    auto extend = [&](Value *input) { return atomicValue(after, input, u64); };
    auto *recordAddress = after.CreatePtrToInt(after.CreateFreeze(rmw->getPointerOperand()), u64);
    after.CreateCall(hooks.rmw, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
      ConstantInt::get(u32, exchange ? 0 : 1), extend(operand), extend(observed), extend(result),
      recordAddress, ConstantInt::get(u32, orderCode(rmw->getOrdering()))});
    if (rmw->getValOperand()->getType()->isPointerTy())
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
    return;
  } else if (auto *compare = dyn_cast<AtomicCmpXchgInst>(instruction)) {
    if (compare->getSyncScopeID() != SyncScope::System ||
        (!compare->getCompareOperand()->getType()->isIntegerTy() && !compare->getCompareOperand()->getType()->isPointerTy())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-operation");
      return;
    }
    const unsigned bits = atomicValueBits(module.getDataLayout(), compare->getCompareOperand()->getType());
    if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-width");
      return;
    }
    if (module.getDataLayout().getPointerTypeSizeInBits(compare->getPointerOperand()->getType()) > 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-pointer");
      return;
    }
    Instruction *insertion = instruction->getNextNode();
    if (!insertion) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-control-flow");
      return;
    }
    IRBuilder<> after(insertion);
    unsigned id = emitter.site("atomiccompareexchange", function, location->getLine(), location->getColumn(), -1,
      true, compare->isVolatile(), bits / 8, toIRString(compare->getSuccessOrdering()), toIRString(compare->getFailureOrdering()),
      "", compare->isWeak(), "", "", 0, compare->getPointerOperand());
    auto *oldValue = after.CreateExtractValue(compare, 0);
    auto *success = after.CreateExtractValue(compare, 1);
    auto extend = [&](Value *input) { return atomicValue(after, input, u64); };
    auto *recordAddress = after.CreatePtrToInt(after.CreateFreeze(compare->getPointerOperand()), u64);
    after.CreateCall(hooks.compare, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
      extend(compare->getCompareOperand()), extend(compare->getNewValOperand()), extend(oldValue), recordAddress,
      after.CreateZExt(after.CreateFreeze(success), u32), ConstantInt::get(u32, orderCode(compare->getSuccessOrdering())),
      ConstantInt::get(u32, orderCode(compare->getFailureOrdering())), ConstantInt::get(u32, compare->isWeak())});
    if (compare->getCompareOperand()->getType()->isPointerTy())
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
    return;
  } else if (auto *mem = dyn_cast<MemIntrinsic>(instruction)) {
    if (config.atomicOnly || (config.focusedLines && config.lines.find(location->getLine()) == config.lines.end())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "memory-intrinsic", "not-selected");
      return;
    }
    Value *dest = mem->getRawDest();
    Value *len = mem->getLength();
    const DataLayout &dl = module.getDataLayout();
    if (!dest || !len || !dest->getType()->isPointerTy() || !len->getType()->isIntegerTy() ||
        dl.getPointerTypeSizeInBits(dest->getType()) > 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "memory-intrinsic", "unsupported-operation");
      return;
    }
    if (auto *transfer = dyn_cast<MemTransferInst>(mem)) {
      Value *src = transfer->getRawSource();
      if (!src || !src->getType()->isPointerTy() || dl.getPointerTypeSizeInBits(src->getType()) > 64) {
        emitter.skip(function, location->getLine(), location->getColumn(), "memory-intrinsic", "unsupported-operation");
        return;
      }
    }
    Instruction *insertion = instruction->getNextNode();
    if (!insertion) {
      emitter.skip(function, location->getLine(), location->getColumn(), "memory-intrinsic", "unsupported-control-flow");
      return;
    }
    IRBuilder<> after(insertion);
    Value *lenU64 = after.CreateZExtOrTrunc(after.CreateFreeze(len), u64);
    if (auto *transfer = dyn_cast<MemTransferInst>(mem)) {
      unsigned readId = emitter.site("valueread", function, location->getLine(), location->getColumn(), -1,
        false, mem->isVolatile(), 1, "", "", "", false, "", "", 0, transfer->getRawSource());
      Value *srcAddr = after.CreatePtrToInt(after.CreateFreeze(transfer->getRawSource()), u64);
      after.CreateCall(hooks.memRange, {ConstantInt::get(u32, 4), ConstantInt::get(u32, readId), srcAddr, lenU64});
    }
    unsigned writeId = emitter.site("valuewrite", function, location->getLine(), location->getColumn(), -1,
      false, mem->isVolatile(), 1, "", "", "", false, "", "", 0, dest);
    Value *destAddr = after.CreatePtrToInt(after.CreateFreeze(dest), u64);
    after.CreateCall(hooks.memRange, {ConstantInt::get(u32, 5), ConstantInt::get(u32, writeId), destAddr, lenU64});
    return;
  } else if (wrappedVolatile) {
    address = wrappedAddress; value = wrappedValue; kind = wrappedKind;
    isVolatile = true;
  }
  if (!address) return;
  const bool systemScope = !isAtomic || (atomicLoad && atomicLoad->getSyncScopeID() == SyncScope::System) ||
                           (atomicStore && atomicStore->getSyncScopeID() == SyncScope::System);
  const bool supportedOrder = !isAtomic || ordering == "monotonic" || ordering == "seq_cst" ||
                              (kind == 4 && ordering == "acquire") || (kind == 5 && ordering == "release");
  if (isAtomic && (!systemScope || !supportedOrder)) {
    emitter.skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-operation");
    return;
  }
  if (module.getDataLayout().getPointerTypeSizeInBits(address->getType()) > 64) {
    emitter.skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-pointer");
    return;
  }
  const unsigned bits = atomicValueBits(module.getDataLayout(), value->getType());
  if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
    emitter.skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-width");
    return;
  }
  Instruction *insertion = instruction->getNextNode();
  if (auto *invoke = dyn_cast<InvokeInst>(instruction)) {
    // The normal edge is the only path where an invoked access completed
    BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
    insertion = edge ? edge->getTerminator() : nullptr;
  }
  if (!insertion) {
    emitter.skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-control-flow");
    return;
  }
  IRBuilder<> after(insertion);
  unsigned id = emitter.site(kind == 4 ? "valueread" : "valuewrite", function, location->getLine(),
                     location->getColumn(), -1, isAtomic, isVolatile, bits / 8, ordering,
                     "", "", false, "", "", 0, address);
  // Reuse the original SSA value and address without another memory access
  auto *observed = atomicValue(after, value, u64);
  auto *observedAddress = after.CreatePtrToInt(after.CreateFreeze(address), u64);
  after.CreateCall(hooks.memory, {ConstantInt::get(u32, kind), ConstantInt::get(u32, id),
                   ConstantInt::get(u32, bits / 8), observed, observedAddress});
  if (isAtomic && value->getType()->isPointerTy())
    emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
}
