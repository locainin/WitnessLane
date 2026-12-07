enum class HeapOrigin { Unknown, Visiting, Allocation, Nullable };

HeapOrigin joinHeapOrigin(HeapOrigin first, HeapOrigin second) {
  if (first == HeapOrigin::Unknown || second == HeapOrigin::Unknown) return HeapOrigin::Unknown;
  if (first == HeapOrigin::Nullable || second == HeapOrigin::Nullable) return HeapOrigin::Nullable;
  return HeapOrigin::Allocation;
}

// Every branch must lead back to the same allocation or a null pointer
HeapOrigin heapOrigin(Value *value, Instruction *allocation, DominatorTree &dominators,
                      DenseMap<Value *, HeapOrigin> &seen, Module *runtime, Module *peer,
                      const MixedScope *scope, unsigned depth = 0) {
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
    origin = heapOrigin(cast->getOperand(0), allocation, dominators, seen, runtime, peer, scope, depth + 1);
  } else if (auto *call = dyn_cast<CallBase>(value); call && !call->arg_empty() &&
             (pureIdentityReturn(call, call->getArgOperand(0)) ||
              instrumentedRustIdentityReturn(call, call->getArgOperand(0), runtime, peer, scope))) {
    origin = heapOrigin(call->getArgOperand(0), allocation, dominators, seen, runtime, peer, scope, depth + 1);
  } else if (auto *gep = dyn_cast<GetElementPtrInst>(value)) {
    // A nonzero offset from null can look like a live allocation address
    const HeapOrigin baseOrigin = heapOrigin(gep->getPointerOperand(), allocation, dominators, seen, runtime, peer, scope, depth + 1);
    if (baseOrigin == HeapOrigin::Allocation) {
      origin = HeapOrigin::Allocation;
    } else if (baseOrigin == HeapOrigin::Nullable && gep->hasAllZeroIndices()) {
      origin = HeapOrigin::Nullable;
    }
  } else if (auto *select = dyn_cast<SelectInst>(value)) {
    origin = joinHeapOrigin(heapOrigin(select->getTrueValue(), allocation, dominators, seen, runtime, peer, scope, depth + 1),
                            heapOrigin(select->getFalseValue(), allocation, dominators, seen, runtime, peer, scope, depth + 1));
  } else if (auto *phi = dyn_cast<PHINode>(value); phi && phi->getNumIncomingValues()) {
    origin = HeapOrigin::Allocation;
    for (Value *incoming : phi->incoming_values()) {
      origin = joinHeapOrigin(origin, heapOrigin(incoming, allocation, dominators, seen, runtime, peer, scope, depth + 1));
      if (origin == HeapOrigin::Unknown) break;
    }
  }
  seen[value] = origin;
  return origin;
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
    unsigned precheckWork = 0;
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
          if (heapOrigin(gep, allocation, dominators, origins, runtime, peer, scope) == HeapOrigin::Unknown) uncertain.insert(gep);
          pending.push_back(gep);
        } else if ((isa<SelectInst>(use) || isa<PHINode>(use)) && use->getType()->isPointerTy()) {
          if (heapOrigin(use, allocation, dominators, origins, runtime, peer, scope) == HeapOrigin::Unknown) uncertain.insert(use);
          pending.push_back(use);
        } else if (auto *load = dyn_cast<LoadInst>(use); load && load->getPointerOperand() == value) {
          (uncertain.contains(value) ? unqualifiedUses : uses).push_back(load);
        } else if (auto *store = dyn_cast<StoreInst>(use); store && store->getPointerOperand() == value) {
          (uncertain.contains(value) ? unqualifiedUses : uses).push_back(store);
          if (store->getValueOperand() == value) escapes.push_back(use);
        } else if (auto *publishedStore = dyn_cast<StoreInst>(use); publishedStore && publishedStore->getValueOperand() == value) {
          if (isDeadStackSpill(*publishedStore)) continue;
          const auto *originalStore = dyn_cast_or_null<StoreInst>(original.lookup(publishedStore));
          const auto publication = threads.publications.find(originalStore);
          auto mapped = publication == threads.publications.end() ? mapping.end() : mapping.find(publication->second);
          auto *create = mapped == mapping.end() ? nullptr : dyn_cast_or_null<Instruction>(mapped->second);
          if (!create || !sameAlignedHeapBaseInScope(value, allocation, 0, function.getParent()->getDataLayout(), runtime, peer, scope) || !dominators.dominates(allocation, publishedStore) ||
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
          const uint64_t wrapperMask = wrappers.lookup(original.lookup(wrapperCall)).width - 1;
          if (wrapperMask && !sameAlignedHeapBaseInScope(value, allocation, wrapperMask, function.getParent()->getDataLayout(), runtime, peer, scope)) {
            escapes.push_back(use);
            continue;
          }
          alignmentMask |= wrapperMask;
          (uncertain.contains(value) ? unqualifiedUses : uses).push_back(wrapperCall);
        } else if (auto *transferCall = dyn_cast<CallBase>(use); transferCall && transfers.calls.contains(original.lookup(transferCall))) {
          const HeapTransferCall callInfo = transfers.calls.lookup(original.lookup(transferCall));
          if (callInfo.pointerArg >= transferCall->arg_size() || transferCall->getArgOperand(callInfo.pointerArg) != value) {
            escapes.push_back(use);
            continue;
          }
          uint64_t mask = callInfo.alignmentMask;
          if (uncertain.contains(value) || (mask && !sameAlignedHeapBaseInScope(value, allocation, mask, function.getParent()->getDataLayout(), runtime, peer, scope))) {
            escapes.push_back(use);
            continue;
          }
          alignmentMask |= mask;
          uses.push_back(transferCall);
        } else if (auto *createCall = dyn_cast<CallInst>(use); createCall && createCall->arg_size() == 5 &&
                   createCall->getArgOperand(3) == value && createCall->getArgOperand(0) != value &&
                   createCall->getArgOperand(1) != value && createCall->getArgOperand(2) != value &&
                   createCall->getArgOperand(4) != value && threads.creates.contains(original.lookup(createCall))) {
          uint64_t mask = threads.creates.lookup(original.lookup(createCall));
          if (uncertain.contains(value) || (mask && !sameAlignedHeapBaseInScope(value, allocation, mask, function.getParent()->getDataLayout(), runtime, peer, scope))) {
            escapes.push_back(use);
            continue;
          }
          alignmentMask |= mask;
          uses.push_back(createCall);
        } else if (auto *identityCall = dyn_cast<CallBase>(use); pureIdentityReturn(identityCall, value) ||
                   instrumentedRustIdentityReturn(identityCall, value, runtime, peer, scope)) {
          if (heapOrigin(identityCall, allocation, dominators, origins, runtime, peer, scope) == HeapOrigin::Unknown)
            uncertain.insert(identityCall);
          pending.push_back(identityCall);
        } else if (auto *address = dyn_cast<PtrToIntInst>(use)) {
          if (nullAddressOnly(*address)) continue;
          auto mask = guardedAlignmentMask(*address);
          if (!mask || !sameAlignedHeapBaseInScope(value, allocation, *mask, function.getParent()->getDataLayout(), runtime, peer, scope)) { escapes.push_back(use); continue; }
          alignmentMask |= *mask;
        } else if (auto *observerCall = dyn_cast<CallBase>(use); observerCall && runtime && scope &&
                   heapObserverPointer(*observerCall, value, runtime, peer ? *peer : *function.getParent())) {
          continue;
        } else if (auto *nullCheck = dyn_cast<CallBase>(use); pureNullCheck(nullCheck, value) ||
                   instrumentedRustNullCheck(nullCheck, value, runtime, peer, scope)) {
          continue;
        } else if (auto *preCheck = dyn_cast<CallBase>(use); preCheck &&
                   rustPreconditionCheck(*preCheck, value, precheckWork)) {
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
