enum class HeapOrigin { Unknown, Visiting, Allocation, Nullable };

HeapOrigin joinHeapOrigin(HeapOrigin first, HeapOrigin second) {
  if (first == HeapOrigin::Unknown || second == HeapOrigin::Unknown) return HeapOrigin::Unknown;
  if (first == HeapOrigin::Nullable || second == HeapOrigin::Nullable) return HeapOrigin::Nullable;
  return HeapOrigin::Allocation;
}

// Every branch must lead back to the same allocation or a null pointer
HeapOrigin heapOrigin(Value *value, Instruction *allocation, DominatorTree &dominators,
                      DenseMap<Value *, HeapOrigin> &seen, unsigned depth = 0) {
  if (value == allocation) return HeapOrigin::Allocation;
  if (isa<ConstantPointerNull>(value)) return HeapOrigin::Nullable;
  if (depth >= 128) return HeapOrigin::Unknown;
  // A loop can carry a different instance of the same allocation site
  if (auto *instruction = dyn_cast<Instruction>(value);
      instruction && !dominators.dominates(allocation, instruction)) return HeapOrigin::Unknown;
  if (auto entry = seen.find(value); entry != seen.end()) {
    return entry->second == HeapOrigin::Visiting ? HeapOrigin::Unknown : entry->second;
  }
  if (seen.size() >= 4096) return HeapOrigin::Unknown;
  seen[value] = HeapOrigin::Visiting;
  HeapOrigin origin = HeapOrigin::Unknown;
  if (auto *cast = dyn_cast<BitCastInst>(value)) {
    origin = heapOrigin(cast->getOperand(0), allocation, dominators, seen, depth + 1);
  } else if (auto *call = dyn_cast<CallBase>(value); call && !call->arg_empty() &&
             pureIdentityReturn(call, call->getArgOperand(0))) {
    origin = heapOrigin(call->getArgOperand(0), allocation, dominators, seen, depth + 1);
  } else if (auto *gep = dyn_cast<GetElementPtrInst>(value)) {
    // A nonzero offset from null can look like a live allocation address
    if (heapOrigin(gep->getPointerOperand(), allocation, dominators, seen, depth + 1) == HeapOrigin::Allocation) {
      origin = HeapOrigin::Allocation;
    }
  } else if (auto *select = dyn_cast<SelectInst>(value)) {
    origin = joinHeapOrigin(heapOrigin(select->getTrueValue(), allocation, dominators, seen, depth + 1),
                            heapOrigin(select->getFalseValue(), allocation, dominators, seen, depth + 1));
  } else if (auto *phi = dyn_cast<PHINode>(value); phi && phi->getNumIncomingValues()) {
    origin = HeapOrigin::Allocation;
    for (Value *incoming : phi->incoming_values()) {
      origin = joinHeapOrigin(origin, heapOrigin(incoming, allocation, dominators, seen, depth + 1));
      if (origin == HeapOrigin::Unknown) break;
    }
  }
  seen[value] = origin;
  return origin;
}

// Track local pointer uses and explicitly proved transfers without guessing from addresses
struct RustHeapWrapper {
  unsigned width;
  unsigned mode;
  unsigned order;
  bool atomic;
};

struct RustHeapWrapperCache {
  DenseMap<std::pair<const Function *, unsigned>, bool> proofs;
  unsigned work = 0;
};

bool wrapperOrdering(AtomicOrdering ordering, unsigned expected) {
  switch (ordering) {
    case AtomicOrdering::Monotonic: return expected == 0;
    case AtomicOrdering::Acquire: return expected == 1;
    case AtomicOrdering::Release: return expected == 2;
    case AtomicOrdering::SequentiallyConsistent: return expected == 4;
    default: return false;
  }
}

// Address bits used only for an alignment or null test cannot escape
bool wrapperAddressTest(PtrToIntInst &address) {
  SmallVector<Value *, 4> pending{&address};
  SmallPtrSet<Value *, 8> seen;
  while (!pending.empty()) {
    Value *value = pending.pop_back_val();
    if (!seen.insert(value).second) continue;
    if (seen.size() > 16) return false;
    for (User *user : value->users()) {
      if (auto *operation = dyn_cast<BinaryOperator>(user); operation && operation->getOpcode() == Instruction::And) {
        pending.push_back(operation);
      } else if (auto *comparison = dyn_cast<ICmpInst>(user); comparison && nullComparison(*comparison, value)) {
        for (User *consumer : comparison->users())
          if (!isa<CondBrInst>(consumer) && !(isa<ReturnInst>(consumer) && comparison->getType()->isIntegerTy(1))) return false;
      } else if (!isa<DbgInfoIntrinsic>(user)) return false;
    }
  }
  return true;
}

// Check the real helper bodies before optimization can discard a faulting read
bool rustWrapperEffects(Function &target, const RustHeapWrapper &access, SmallPtrSetImpl<Function *> &active,
                        DenseSet<Function *> &checked, unsigned &work) {
  if (checked.contains(&target)) return true;
  if (!active.insert(&target).second || !target.hasLocalLinkage() || target.isDeclaration() || target.isVarArg() ||
      target.arg_empty() || !target.getArg(0)->getType()->isPointerTy() || target.hasFnAttribute(Attribute::ReturnsTwice) ||
      target.size() > 32 || target.getInstructionCount() > 512) return false;
  Function *copy = promotedHelper(target);
  bool valid = true;
  Value *pointer = copy->getArg(0);
  for (User *user : pointer->users()) {
    auto *instruction = dyn_cast<Instruction>(user);
    if (!instruction) { valid = false; break; }
    if (auto *load = dyn_cast<LoadInst>(instruction); load && load->getPointerOperand() == pointer) continue;
    if (auto *store = dyn_cast<StoreInst>(instruction); store && store->getPointerOperand() == pointer &&
        store->getValueOperand() != pointer) continue;
    if (auto *cast = dyn_cast<PtrToIntInst>(instruction); cast && wrapperAddressTest(*cast)) continue;
    if (auto *comparison = dyn_cast<ICmpInst>(instruction); comparison && nullComparison(*comparison, pointer)) continue;
    if (auto *call = dyn_cast<CallBase>(instruction); call && !call->arg_empty() && call->getArgOperand(0) == pointer &&
        llvm::count(call->args(), pointer) == 1) continue;
    if (!isa<DbgInfoIntrinsic>(instruction)) { valid = false; break; }
  }
  for (BasicBlock &block : *copy) {
    if (block.hasAddressTaken()) valid = false;
    for (Instruction &instruction : block) {
      if (++work > siteLimit * 16) { valid = false; break; }
      if (auto *load = dyn_cast<LoadInst>(&instruction)) {
        if (isa<AllocaInst>(getUnderlyingObject(load->getPointerOperand())) && !load->isVolatile() && !load->isAtomic()) continue;
        if (access.mode != 0 || load->getPointerOperand() != pointer || load->isVolatile() == access.atomic ||
            load->isAtomic() != access.atomic || !load->getType()->isIntegerTy(access.width * 8)) valid = false;
      } else if (auto *store = dyn_cast<StoreInst>(&instruction)) {
        if (isa<AllocaInst>(getUnderlyingObject(store->getPointerOperand())) && !store->isVolatile() && !store->isAtomic()) continue;
        if (access.mode != 1 || store->getPointerOperand() != pointer || store->isVolatile() == access.atomic ||
            store->isAtomic() != access.atomic || !store->getValueOperand()->getType()->isIntegerTy(access.width * 8)) valid = false;
      } else if (auto *call = dyn_cast<CallBase>(&instruction)) {
        Function *callee = call->getCalledFunction();
        if (!callee || call->hasOperandBundles() || call->hasFnAttr(Attribute::ReturnsTwice) ||
            (isa<CallInst>(call) && cast<CallInst>(call)->isMustTailCall())) { valid = false; continue; }
        if (callee->isIntrinsic()) {
          if (isa<DbgInfoIntrinsic>(call) || callee->getIntrinsicID() == Intrinsic::lifetime_start ||
              callee->getIntrinsicID() == Intrinsic::lifetime_end ||
              (!call->mayHaveSideEffects() && call->doesNotAccessMemory())) continue;
          valid = false;
        } else if (!callee->isDeclaration()) {
          if (call->arg_empty() || call->getArgOperand(0) != pointer || llvm::count(call->args(), pointer) != 1 ||
              !rustWrapperEffects(*callee, access, active, checked, work)) valid = false;
        } else if (!call->doesNotReturn()) valid = false;
      } else if (instruction.mayReadOrWriteMemory() || isa<IndirectBrInst>(instruction)) valid = false;
    }
    if (!valid) break;
  }
  copy->eraseFromParent();
  active.erase(&target);
  if (valid) checked.insert(&target);
  return valid;
}

// Prove the selected ordering lowers to one operation under the checked alignment
bool rustWrapperLowering(CallBase &call, const RustHeapWrapper &access, unsigned &work) {
  Function *target = call.getCalledFunction();
  SmallPtrSet<Function *, 8> active;
  DenseSet<Function *> checked;
  if (!target || !rustWrapperEffects(*target, access, active, checked, work)) return false;
  ValueToValueMapTy mapping;
  Function *copy = CloneFunction(target, mapping);
  copy->addParamAttr(0, Attribute::getWithAlignment(copy->getContext(), Align(access.width)));
  if (access.atomic) {
    Value *order = call.getArgOperand(call.arg_size() - 1);
    // Atomic wrappers have a nonempty, checked signature
    copy->getArg(copy->getFunctionType()->getNumParams() - 1)->replaceAllUsesWith(order);
  }
  PassBuilder builder;
  FunctionAnalysisManager functions;
  LoopAnalysisManager loops;
  CGSCCAnalysisManager cgscc;
  ModuleAnalysisManager modules;
  builder.registerFunctionAnalyses(functions);
  builder.registerLoopAnalyses(loops);
  builder.registerCGSCCAnalyses(cgscc);
  builder.registerModuleAnalyses(modules);
  builder.crossRegisterProxies(loops, functions, cgscc, modules);
  bool valid = true;
  for (unsigned iteration = 0; iteration < 16; ++iteration) {
    CallBase *next = nullptr;
    for (BasicBlock &block : *copy) for (Instruction &instruction : block) {
      auto *candidate = dyn_cast<CallBase>(&instruction);
      Function *callee = candidate ? candidate->getCalledFunction() : nullptr;
      if (!next && callee && !callee->isDeclaration() && !callee->isIntrinsic()) next = candidate;
    }
    if (next) {
      InlineFunctionInfo info;
      if (!InlineFunction(*next, info).isSuccess()) { valid = false; break; }
      functions.invalidate(*copy, PreservedAnalyses::none());
    }
    if (copy->getInstructionCount() > 512 || ++work > siteLimit * 16) { valid = false; break; }
    FunctionPassManager passes;
    if (auto error = builder.parsePassPipeline(passes, "sroa,instcombine,simplifycfg")) {
      consumeError(std::move(error)); valid = false; break;
    }
    passes.run(*copy, functions);
    if (!next) break;
  }
  Instruction *operation = nullptr;
  ReturnInst *returned = nullptr;
  if (copy->size() != 1) valid = false;
  for (BasicBlock &block : *copy) for (Instruction &instruction : block) {
    if (isa<DbgInfoIntrinsic>(instruction)) continue;
    if (auto *load = dyn_cast<LoadInst>(&instruction)) {
      if (operation || access.mode != 0 || load->getPointerOperand() != copy->getArg(0) ||
          load->isVolatile() == access.atomic || load->isAtomic() != access.atomic ||
          !load->getType()->isIntegerTy(access.width * 8) || load->getAlign().value() > access.width ||
          (access.atomic && !wrapperOrdering(load->getOrdering(), access.order))) valid = false;
      operation = load;
    } else if (auto *store = dyn_cast<StoreInst>(&instruction)) {
      if (operation || access.mode != 1 || store->getPointerOperand() != copy->getArg(0) ||
          store->isVolatile() == access.atomic || store->isAtomic() != access.atomic ||
          store->getValueOperand() != copy->getArg(1) || store->getAlign().value() > access.width ||
          (access.atomic && !wrapperOrdering(store->getOrdering(), access.order))) valid = false;
      operation = store;
    } else if (auto *ret = dyn_cast<ReturnInst>(&instruction)) {
      if (returned) valid = false;
      returned = ret;
    } else valid = false;
  }
  valid = valid && operation && returned && (access.mode == 0 ? returned->getReturnValue() == operation :
                                                returned->getReturnValue() == nullptr);
  functions.clear(*copy, copy->getName());
  copy->eraseFromParent();
  return valid;
}

std::optional<RustHeapWrapper> rustHeapWrapper(CallBase &call, RustHeapWrapperCache &cache) {
  Function *target = call.getCalledFunction();
  if (!target || target->isDeclaration() || !target->hasLocalLinkage() || target->isVarArg() || call.hasOperandBundles() ||
      call.getFunctionType() != target->getFunctionType() || call.getCallingConv() != target->getCallingConv() ||
      call.hasFnAttr(Attribute::ReturnsTwice) || (isa<CallInst>(call) && cast<CallInst>(call).isMustTailCall())) return std::nullopt;
  Value *address = nullptr, *value = nullptr;
  unsigned kind = 0;
  RustHeapWrapper access{};
  if (rustVolatileCall(call, address, value, kind)) {
    access.mode = kind == 4 ? 0 : 1;
  } else {
    StringRef method;
    bool boolean = false, pointer = false, supported = false;
    if (!rustAtomicMethod(call, method, boolean, pointer, supported) || !supported || boolean || pointer ||
        (method != "load" && method != "store")) return std::nullopt;
    access.mode = method == "load" ? 0 : 1;
    if (call.arg_size() != (access.mode == 0 ? 2U : 3U)) return std::nullopt;
    address = call.getArgOperand(0);
    value = access.mode == 0 ? static_cast<Value *>(&call) : call.getArgOperand(1);
    const int order = rustOrder(call.getArgOperand(call.arg_size() - 1));
    if (order < 0 || (access.mode == 0 && (order == 2 || order == 3)) ||
        (access.mode == 1 && (order == 1 || order == 3))) return std::nullopt;
    access.order = static_cast<unsigned>(order);
    access.atomic = true;
  }
  if (!address || !address->getType()->isPointerTy() || address->getType()->getPointerAddressSpace() != 0 ||
      call.arg_empty() || call.getArgOperand(0) != address || !value || !value->getType()->isIntegerTy()) return std::nullopt;
  const unsigned bits = value->getType()->getIntegerBitWidth();
  if (bits != 8 && bits != 16 && bits != 32 && bits != 64) return std::nullopt;
  access.width = bits / 8;
  const unsigned key = bits | (access.mode << 8) | (static_cast<unsigned>(access.atomic) << 9) | (access.order << 10);
  const auto id = std::make_pair(target, key);
  auto found = cache.proofs.find(id);
  if (found == cache.proofs.end()) {
    if (cache.proofs.size() >= 128 || cache.work >= siteLimit * 16) return std::nullopt;
    found = cache.proofs.insert({id, rustWrapperLowering(call, access, cache.work)}).first;
  }
  return found->second ? std::optional<RustHeapWrapper>(access) : std::nullopt;
}

HeapPlan heapPlan(Function &function, const HeapTransfers &transfers, const HeapThreadTransfers &threads,
                  const DenseMap<const Instruction *, RustHeapWrapper> &wrappers,
                  Module *runtime, Module *peer, const MixedScope *scope) {
  ValueToValueMapTy mapping;
  Function *copy = CloneFunction(&function, mapping);
  DenseMap<Instruction *, Instruction *> original;
  for (BasicBlock &block : function) for (Instruction &instruction : block) {
    auto found = mapping.find(&instruction);
    if (found == mapping.end()) continue;
    if (auto *cloned = dyn_cast_or_null<Instruction>(found->second)) original[cloned] = &instruction;
  }
  DominatorTree dominators(*copy);
  SmallVector<AllocaInst *, 32> allocas;
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (auto *allocation = dyn_cast<AllocaInst>(&instruction); allocation && isAllocaPromotable(allocation))
      allocas.push_back(allocation);
  }
  PromoteMemToReg(allocas, dominators);
  // Nonlocal returns can revisit earlier instructions without a CFG backedge
  bool nonlocalReturn = function.hasFnAttribute(Attribute::ReturnsTwice);
  for (BasicBlock &block : *copy) for (Instruction &instruction : block) {
    auto *call = dyn_cast<CallBase>(&instruction);
    Function *target = call ? call->getCalledFunction() : nullptr;
    if (call && (!target || call->hasFnAttr(Attribute::ReturnsTwice) || target->hasFnAttribute(Attribute::ReturnsTwice) ||
        target->getName() == "setjmp" || target->getName() == "_setjmp" || target->getName() == "__sigsetjmp" ||
        target->getName() == "getcontext" || target->getName() == "setcontext" || target->getName() == "swapcontext"))
      nonlocalReturn = true;
  }
  HeapPlan plan;
  for (BasicBlock &block : *copy) for (Instruction &instruction : block) {
    auto *allocation = dyn_cast<CallInst>(&instruction);
    if ((!cAllocatorCall(allocation, "malloc") && !cAllocatorCall(allocation, "calloc") &&
         !cAllocatorCall(allocation, "realloc")) || !original.count(allocation)) continue;
    Instruction *source = original.lookup(allocation);
    plan.allocations.insert(source);
    SmallPtrSet<Value *, 32> visited;
    // A mixed pointer can lose its identity without freeing the allocation
    SmallPtrSet<Value *, 32> uncertain;
    SmallVector<Value *, 32> pending{allocation};
    SmallVector<Instruction *, 32> uses;
    SmallVector<Instruction *, 32> unqualifiedUses;
    SmallVector<Instruction *, 32> escapes;
    DenseMap<Value *, HeapOrigin> origins;
    uint64_t alignmentMask = 0;
    bool incomplete = false;
    bool published = false;
    while (!pending.empty()) {
      Value *value = pending.pop_back_val();
      if (!visited.insert(value).second) continue;
      if (visited.size() > 4096) { incomplete = true; break; }
      for (User *user : value->users()) {
        auto *use = dyn_cast<Instruction>(user);
        if (!use) { incomplete = true; continue; }
        if (auto *cast = dyn_cast<BitCastInst>(use); cast && cast->getOperand(0) == value) {
          if (uncertain.contains(value)) uncertain.insert(cast);
          pending.push_back(cast);
        } else if (auto *gep = dyn_cast<GetElementPtrInst>(use); gep && gep->getPointerOperand() == value) {
          if (heapOrigin(gep, allocation, dominators, origins) == HeapOrigin::Unknown) uncertain.insert(gep);
          pending.push_back(gep);
        } else if ((isa<SelectInst>(use) || isa<PHINode>(use)) && use->getType()->isPointerTy()) {
          if (heapOrigin(use, allocation, dominators, origins) == HeapOrigin::Unknown) uncertain.insert(use);
          pending.push_back(use);
        } else if (auto *load = dyn_cast<LoadInst>(use); load && load->getPointerOperand() == value) {
          (uncertain.contains(value) ? unqualifiedUses : uses).push_back(load);
        } else if (auto *store = dyn_cast<StoreInst>(use); store && store->getPointerOperand() == value) {
          (uncertain.contains(value) ? unqualifiedUses : uses).push_back(store);
          if (store->getValueOperand() == value) escapes.push_back(use);
        } else if (auto *publishedStore = dyn_cast<StoreInst>(use); publishedStore && publishedStore->getValueOperand() == value) {
          const auto *originalStore = dyn_cast_or_null<StoreInst>(original.lookup(publishedStore));
          const auto publication = threads.publications.find(originalStore);
          auto mapped = publication == threads.publications.end() ? mapping.end() : mapping.find(publication->second);
          auto *create = mapped == mapping.end() ? nullptr : dyn_cast_or_null<Instruction>(mapped->second);
          if (!create || value->stripPointerCasts() != allocation || !dominators.dominates(allocation, publishedStore) ||
              !dominators.dominates(publishedStore, create)) escapes.push_back(use);
          else { published = true; uses.push_back(create); }
        } else if (auto *rmw = dyn_cast<AtomicRMWInst>(use); rmw && rmw->getPointerOperand() == value) {
          (uncertain.contains(value) ? unqualifiedUses : uses).push_back(rmw);
          // Storing the address also exposes it through memory
          if (rmw->getValOperand() == value) escapes.push_back(use);
        } else if (auto *cas = dyn_cast<AtomicCmpXchgInst>(use); cas && cas->getPointerOperand() == value) {
          (uncertain.contains(value) ? unqualifiedUses : uses).push_back(cas);
          if (cas->getNewValOperand() == value) escapes.push_back(use);
        } else if (auto *call = dyn_cast<CallInst>(use); cAllocatorCall(call, "free") && call->getArgOperand(0) == value) {
          (uncertain.contains(value) ? escapes : uses).push_back(call);
        } else if (auto *reallocCall = dyn_cast<CallInst>(use); cAllocatorCall(reallocCall, "realloc") && reallocCall->getArgOperand(0) == value) {
          (uncertain.contains(value) ? escapes : uses).push_back(reallocCall);
        } else if (auto *wrapperCall = dyn_cast<CallBase>(use); wrapperCall && !wrapperCall->arg_empty() && wrapperCall->getArgOperand(0) == value &&
                   llvm::count(wrapperCall->args(), value) == 1 && wrappers.contains(original.lookup(wrapperCall))) {
          if (value->stripPointerCasts() != allocation) { escapes.push_back(use); continue; }
          alignmentMask |= wrappers.lookup(original.lookup(wrapperCall)).width - 1;
          uses.push_back(wrapperCall);
        } else if (auto *transferCall = dyn_cast<CallInst>(use); transferCall && transferCall->arg_size() == 1 &&
                   transferCall->getArgOperand(0) == value && transfers.calls.contains(original.lookup(transferCall))) {
          uint64_t mask = transfers.calls.lookup(original.lookup(transferCall));
          if (uncertain.contains(value) || (mask && value->stripPointerCasts() != allocation)) { escapes.push_back(use); continue; }
          alignmentMask |= mask;
          uses.push_back(transferCall);
        } else if (auto *createCall = dyn_cast<CallInst>(use); createCall && createCall->arg_size() == 5 &&
                   createCall->getArgOperand(3) == value && createCall->getArgOperand(0) != value &&
                   createCall->getArgOperand(1) != value && createCall->getArgOperand(2) != value &&
                   createCall->getArgOperand(4) != value && threads.creates.contains(original.lookup(createCall))) {
          (uncertain.contains(value) ? escapes : uses).push_back(createCall);
        } else if (auto *identityCall = dyn_cast<CallBase>(use); pureIdentityReturn(identityCall, value)) {
          if (heapOrigin(identityCall, allocation, dominators, origins) == HeapOrigin::Unknown) uncertain.insert(identityCall);
          pending.push_back(identityCall);
        } else if (auto *address = dyn_cast<PtrToIntInst>(use)) {
          if (nullAddressOnly(*address)) continue;
          auto mask = guardedAlignmentMask(*address);
          if (!mask || value->stripPointerCasts() != allocation) { escapes.push_back(use); continue; }
          alignmentMask |= *mask;
        } else if (auto *observerCall = dyn_cast<CallBase>(use); observerCall && runtime && scope &&
                   heapObserverPointer(*observerCall, value, runtime, peer ? *peer : *function.getParent())) {
          continue;
        } else if (auto *nullCheck = dyn_cast<CallBase>(use); pureNullCheck(nullCheck, value) ||
                   instrumentedRustNullCheck(nullCheck, value, runtime, peer, scope)) {
          continue;
        } else if (!isa<ICmpInst>(use) && !isa<DbgInfoIntrinsic>(use)) {
          escapes.push_back(use);
        }
      }
    }
    // Reallocation has a separate lifecycle and cannot use this allocation guard
    incomplete |= (published || alignmentMask) && cAllocatorCall(allocation, "realloc");
    incomplete |= nonlocalReturn && !escapes.empty();
    DenseMap<BasicBlock *, Instruction *> firstEscape;
    DenseSet<BasicBlock *> afterEscape;
    SmallVector<BasicBlock *, 32> reachable;
    for (Instruction *escape : escapes) {
      BasicBlock *escapeBlock = escape->getParent();
      // A dead block cannot make a reachable use follow an escape
      if (!dominators.isReachableFromEntry(escapeBlock)) continue;
      Instruction *&first = firstEscape[escapeBlock];
      if (!first || escape->comesBefore(first)) first = escape;
      for (BasicBlock *successor : successors(escapeBlock)) {
        if (afterEscape.insert(successor).second) reachable.push_back(successor);
      }
    }
    // Mark every block reached after an escape, including a loop backedge
    for (size_t index = 0; index < reachable.size(); ++index) {
      if (reachable.size() > 4096) { incomplete = true; break; }
      for (BasicBlock *successor : successors(reachable[index])) {
        if (afterEscape.insert(successor).second) reachable.push_back(successor);
      }
    }
    if (incomplete || !firstEscape.empty() || !unqualifiedUses.empty()) plan.escaped.insert(source);
    for (Instruction *use : unqualifiedUses)
      if (Instruction *observed = original.lookup(use)) plan.escapedUses.insert(observed);
    if (!incomplete && alignmentMask) plan.alignmentMasks[source] = alignmentMask;
    for (Instruction *use : uses) {
      Instruction *observed = original.lookup(use);
      if (!observed) continue;
      Instruction *first = firstEscape.lookup(use->getParent());
      // A use keeps its origin only when no escape can precede it
      const bool affected = incomplete || afterEscape.contains(use->getParent()) ||
        (first && (first == use || first->comesBefore(use)));
      if (!affected) plan.origins[observed] = source;
      else if (!isa<CallInst>(use) || wrappers.contains(observed)) plan.escapedUses.insert(observed);
    }
  }
  copy->eraseFromParent();
  return plan;
}
