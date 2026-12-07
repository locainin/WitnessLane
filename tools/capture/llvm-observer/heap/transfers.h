// Check all effects around a Rust null comparison, including generated guards
bool instrumentedRustNullCheck(CallBase *call, const Value *pointer, Module *runtime, Module *peer, const MixedScope *scope) {
  Function *target = call ? call->getCalledFunction() : nullptr;
  if (!runtime || !scope || !target || (!isa<CallInst>(call) && !isa<InvokeInst>(call)) ||
      call->hasOperandBundles() || target->isDeclaration() || !target->hasLocalLinkage() || target->isVarArg() ||
      call->getFunctionType() != target->getFunctionType() || call->getCallingConv() != target->getCallingConv() ||
      call->arg_size() != 1 || call->getArgOperand(0) != pointer || !call->getType()->isIntegerTy(1) ||
      target->arg_size() != 1 || !target->getArg(0)->getType()->isPointerTy() ||
      target->size() > 16 || target->getInstructionCount() > 128) return false;
  for (Attribute::AttrKind attribute : {Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
                                       Attribute::Preallocated, Attribute::StructRet})
    if (call->paramHasAttr(0, attribute) || target->hasParamAttribute(0, attribute)) return false;
  Function *copy = promotedHelper(*target);
  Value *argument = copy->getArg(0);
  const CallBase *enter = nullptr, *observation = nullptr;
  SmallVector<const CallBase *, 2> drops;
  SmallVector<const InvokeInst *, 4> trustedInvokes;
  bool valid = true;
  for (BasicBlock &block : *copy) for (Instruction &instruction : block) {
    auto *candidate = dyn_cast<CallBase>(&instruction);
    if (!candidate || isa<DbgInfoIntrinsic>(candidate)) continue;
    if (mixedScopeSite(*candidate, *scope->enter)) {
      if (enter) valid = false;
      enter = candidate;
    } else if (heapObserverPointer(*candidate, argument, runtime, peer ? *peer : *target->getParent())) {
      if (observation) valid = false;
      observation = candidate;
    } else if (Function *glue = candidate->getCalledFunction(); glue && glue->hasLocalLinkage() &&
               mixedDropGlue(*glue, *scope->drop) && !candidate->hasOperandBundles() &&
               candidate->getFunctionType() == glue->getFunctionType() &&
               candidate->getCallingConv() == glue->getCallingConv()) {
      drops.push_back(candidate);
    } else continue;
    if (auto *invoke = dyn_cast<InvokeInst>(candidate)) trustedInvokes.push_back(invoke);
  }
  if (!enter || !observation || drops.empty() || drops.size() > 2 ||
      !mixedGuard(*enter, *drops.front(), *copy, copy->getParent()->getDataLayout(),
                  ArrayRef<const CallBase *>(drops).drop_front())) valid = false;
  DominatorTree dominators(*copy);
  unsigned work = siteLimit * 16;
  const Value *address = argument;
  const ICmpInst *comparison = nullptr;
  unsigned returns = 0;
  for (BasicBlock &block : *copy) {
    if (mixedDeadBlock(block, dominators, trustedInvokes, work)) continue;
    if (!work) { valid = false; break; }
    for (Instruction &instruction : block) {
      if (!work) { valid = false; break; }
      --work;
      if (observerScratch(instruction, copy->getDataLayout())) continue;
      if (auto *extract = dyn_cast<ExtractValueInst>(&instruction); extract &&
          extract->getAggregateOperand() == enter && extract->getNumIndices() == 1 && extract->getIndices()[0] < 2) continue;
      if (auto *candidate = dyn_cast<CallBase>(&instruction); candidate &&
          (candidate == enter || candidate == observation || llvm::is_contained(drops, candidate))) continue;
      if (auto *cast = dyn_cast<PtrToIntInst>(&instruction); cast && address == argument &&
          cast->getPointerOperand() == argument &&
          cast->getType()->getIntegerBitWidth() >= copy->getDataLayout().getPointerSizeInBits()) {
        address = cast;
      } else if (auto *cmp = dyn_cast<ICmpInst>(&instruction); cmp && !comparison && nullComparison(*cmp, address)) {
        comparison = cmp;
      } else if (auto *ret = dyn_cast<ReturnInst>(&instruction); ret && comparison && ret->getReturnValue() == comparison) {
        ++returns;
      } else if (!isa<CondBrInst>(instruction) && !isa<UncondBrInst>(instruction) &&
                 !isa<UnreachableInst>(instruction)) valid = false;
    }
  }
  const bool result = valid && comparison && returns == 1;
  copy->eraseFromParent();
  return result;
}

struct HeapTransferCall {
  uint64_t alignmentMask = 0;
  unsigned pointerArg = 0;
  bool localInternal = false;
};

bool heapTransferScalarInt(const Type *type) {
  return type->isIntegerTy(1) || type->isIntegerTy(8) || type->isIntegerTy(16) ||
         type->isIntegerTy(32) || type->isIntegerTy(64);
}

std::optional<unsigned> heapTransferPointerArg(const CallBase &call, const Function &target, bool allowInternal = false) {
  if (!isa<CallInst>(call) && !(allowInternal && isa<InvokeInst>(call))) return std::nullopt;
  if (const auto *direct = dyn_cast<CallInst>(&call); direct && direct->isTailCall()) return std::nullopt;
  const bool nonUnwinding = (allowInternal && target.hasLocalLinkage()) || target.doesNotThrow();
  if (call.hasOperandBundles() || call.arg_size() == 0 || call.arg_size() > 4 ||
      call.getCallingConv() != target.getCallingConv() ||
      (!allowInternal && call.getCallingConv() != CallingConv::C) ||
      call.getFunctionType() != target.getFunctionType() || target.isVarArg() || !nonUnwinding ||
      !(allowInternal ? (target.hasLocalLinkage() || target.hasExternalLinkage()) : target.hasExternalLinkage()) ||
      target.hasComdat() || target.isDeclaration() || target.hasFnAttribute(Attribute::Naked) ||
      !(call.getType()->isVoidTy() || heapTransferScalarInt(call.getType()))) return std::nullopt;
  const bool narrowRet = call.getType()->isIntegerTy() && call.getType()->getIntegerBitWidth() < 32;
  for (Attribute::AttrKind attribute : {Attribute::ZExt, Attribute::SExt, Attribute::NoExt}) {
    if (!narrowRet && call.getAttributes().hasRetAttr(attribute) != target.getAttributes().hasRetAttr(attribute))
      return std::nullopt;
  }
  for (Attribute::AttrKind attribute : {Attribute::InReg, Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
      Attribute::StructRet, Attribute::Preallocated, Attribute::SwiftError, Attribute::SwiftSelf,
      Attribute::SwiftAsync, Attribute::Nest}) {
    if (call.getAttributes().hasRetAttr(attribute) != target.getAttributes().hasRetAttr(attribute)) return std::nullopt;
  }
  std::optional<unsigned> pointerIndex;
  for (unsigned index = 0; index < call.arg_size(); ++index) {
    Type *paramType = call.getArgOperand(index)->getType();
    if (paramType->isPointerTy()) {
      if (pointerIndex.has_value() || paramType->getPointerAddressSpace() != 0) return std::nullopt;
      for (Attribute::AttrKind attribute : {Attribute::ZExt, Attribute::SExt, Attribute::NoExt, Attribute::InReg,
          Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca, Attribute::StructRet, Attribute::Preallocated,
          Attribute::SwiftError, Attribute::SwiftSelf, Attribute::SwiftAsync, Attribute::Nest}) {
        if (call.getAttributes().hasParamAttr(index, attribute) || target.getAttributes().hasParamAttr(index, attribute))
          return std::nullopt;
      }
      pointerIndex = index;
    } else if (heapTransferScalarInt(paramType)) {
      const bool narrowParam = paramType->getIntegerBitWidth() < 32;
      for (Attribute::AttrKind attribute : {Attribute::ZExt, Attribute::SExt, Attribute::NoExt}) {
        if (!narrowParam && call.getAttributes().hasParamAttr(index, attribute) != target.getAttributes().hasParamAttr(index, attribute))
          return std::nullopt;
      }
      for (Attribute::AttrKind attribute : {Attribute::InReg, Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
          Attribute::StructRet, Attribute::Preallocated, Attribute::SwiftError, Attribute::SwiftSelf,
          Attribute::SwiftAsync, Attribute::Nest}) {
        if (call.getAttributes().hasParamAttr(index, attribute) || target.getAttributes().hasParamAttr(index, attribute))
          return std::nullopt;
      }
    } else {
      return std::nullopt;
    }
  }
  return pointerIndex;
}

struct HeapBorrowProof {
  SmallVector<Instruction *, 8> accesses;
  uint64_t alignmentMask = 0;
};

// A borrowed argument can only reach local scalar accesses or the checked observer
std::optional<HeapBorrowProof> heapTransferUses(Function &function, Module *runtime, Module &other, bool thread = false,
                                                 const DenseMap<const Instruction *, HeapTransferCall> *borrowedCalls = nullptr,
                                                 const Instruction *root = nullptr, unsigned pointerArg = 0) {
  // A changed signature cannot preserve musttail or block address semantics
  if (function.hasFnAttribute(Attribute::ReturnsTwice)) return std::nullopt;
  for (BasicBlock &block : function) {
    if (block.hasAddressTaken()) return std::nullopt;
    for (Instruction &instruction : block) {
      auto *call = dyn_cast<CallBase>(&instruction);
      if (auto *direct = dyn_cast_or_null<CallInst>(call); direct && direct->isMustTailCall()) return std::nullopt;
      const Function *callee = call ? call->getCalledFunction() : nullptr;
      if (call && (call->hasFnAttr(Attribute::ReturnsTwice) ||
          (callee && callee->hasFnAttribute(Attribute::ReturnsTwice)))) return std::nullopt;
      if (!callee || !callee->isIntrinsic()) continue;
      StringRef name = callee->getName();
      if (name.starts_with("llvm.frameaddress") || name.starts_with("llvm.returnaddress") ||
          name.starts_with("llvm.addressofreturnaddress") || name.starts_with("llvm.read_register")) return std::nullopt;
    }
  }
  ValueToValueMapTy mapping;
  Function *copy = CloneFunction(&function, mapping);
  DenseMap<Instruction *, Instruction *> original;
  for (BasicBlock &block : function) for (Instruction &instruction : block) {
    if (auto found = mapping.find(&instruction); found != mapping.end())
      if (auto *cloned = dyn_cast_or_null<Instruction>(found->second)) original[cloned] = &instruction;
  }
  DominatorTree dominators(*copy);
  SmallVector<AllocaInst *, 16> allocas;
  for (Instruction &instruction : copy->getEntryBlock())
    if (auto *slot = dyn_cast<AllocaInst>(&instruction); slot && isAllocaPromotable(slot)) allocas.push_back(slot);
  PromoteMemToReg(allocas, dominators);
  Value *base = pointerArg < copy->arg_size() ? copy->getArg(pointerArg) : nullptr;
  if (root) {
    auto found = mapping.find(root);
    base = found == mapping.end() ? nullptr : found->second;
  }
  if (!base) { copy->eraseFromParent(); return std::nullopt; }
  SmallVector<Value *, 16> pending{base};
  SmallPtrSet<Value *, 32> seen;
  SmallVector<Instruction *, 8> accesses;
  RustHeapWrapperCache wrapperCache;
  uint64_t alignmentMask = 0;
  bool valid = true;
  unsigned work = 0;
  while (!pending.empty() && valid) {
    Value *value = pending.pop_back_val();
    if (!seen.insert(value).second) continue;
    if (seen.size() > 4096) { valid = false; break; }
    for (User *user : value->users()) {
      if (++work > siteLimit * 16) { valid = false; break; }
      auto *instruction = dyn_cast<Instruction>(user);
      if (!instruction) { valid = false; break; }
      if (auto *cast = dyn_cast<BitCastInst>(instruction); cast && cast->getOperand(0) == value) pending.push_back(cast);
      else if (auto *gep = dyn_cast<GetElementPtrInst>(instruction); gep && gep->getPointerOperand() == value) pending.push_back(gep);
      else if (auto *load = dyn_cast<LoadInst>(instruction); load && load->getPointerOperand() == value && load->getType()->isIntegerTy())
        accesses.push_back(load);
      else if (auto *store = dyn_cast<StoreInst>(instruction); store && store->getPointerOperand() == value &&
               store->getValueOperand() != value && store->getValueOperand()->getType()->isIntegerTy()) accesses.push_back(store);
      else if (auto *rmw = dyn_cast<AtomicRMWInst>(instruction); rmw && rmw->getPointerOperand() == value &&
               rmw->getValOperand() != value && rmw->getValOperand()->getType()->isIntegerTy()) accesses.push_back(rmw);
      else if (auto *cas = dyn_cast<AtomicCmpXchgInst>(instruction); cas && cas->getPointerOperand() == value &&
               cas->getNewValOperand() != value && cas->getCompareOperand()->getType()->isIntegerTy()) accesses.push_back(cas);
      else if (auto *spill = dyn_cast<StoreInst>(instruction); spill && spill->getValueOperand() == value &&
               isDeadStackSpill(*spill)) continue;
      else if (auto *freeCall = dyn_cast<CallInst>(instruction); cAllocatorCall(freeCall, "free") &&
               freeCall->getArgOperand(0) == value) accesses.push_back(freeCall);
      else if (auto *borrowedCall = dyn_cast<CallInst>(instruction); thread && borrowedCalls && borrowedCall) {
        auto foundCall = borrowedCalls->find(original.lookup(borrowedCall));
        if (foundCall != borrowedCalls->end() && foundCall->second.pointerArg < borrowedCall->arg_size() &&
            borrowedCall->getArgOperand(foundCall->second.pointerArg) == value) {
          uint64_t mask = foundCall->second.alignmentMask;
          if (mask && !sameHeapBase(value, base)) { valid = false; break; }
          alignmentMask |= mask;
          accesses.push_back(borrowedCall);
        } else { valid = false; break; }
      }
      else if (auto *address = dyn_cast<PtrToIntInst>(instruction)) {
        if (nullAddressOnly(*address)) continue;
        auto mask = guardedAlignmentMask(*address);
        if (!mask || !sameAlignedHeapBase(address->getPointerOperand(), base, *mask, function.getParent()->getDataLayout())) { valid = false; break; }
        alignmentMask |= *mask;
      }
      else if (auto *observerCall = dyn_cast<CallBase>(instruction); observerCall && heapObserverPointer(*observerCall, value, runtime, other)) continue;
      else if (auto *nullCheck = dyn_cast<CallBase>(instruction); pureNullCheck(nullCheck, value)) continue;
      else if (auto *preCheck = dyn_cast<CallBase>(instruction); preCheck && rustPreconditionCheck(*preCheck, value, work)) continue;
      else if (auto *identityCall = dyn_cast<CallBase>(instruction); pureIdentityReturn(identityCall, value)) pending.push_back(identityCall);
      else if (auto *wrapperCall = dyn_cast<CallBase>(instruction); wrapperCall && !wrapperCall->arg_empty() &&
               wrapperCall->getArgOperand(0) == value && llvm::count(wrapperCall->args(), value) == 1) {
        if (auto proof = rustHeapWrapper(*wrapperCall, wrapperCache)) {
          const uint64_t mask = proof->width - 1;
          if (mask && !sameAlignedHeapBase(value, base, mask, function.getParent()->getDataLayout())) { valid = false; break; }
          alignmentMask |= mask;
          accesses.push_back(wrapperCall);
        } else { valid = false; break; }
      }
      else if (auto *comparison = dyn_cast<ICmpInst>(instruction); comparison && nullComparison(*comparison, value)) continue;
      else if (isa<DbgInfoIntrinsic>(instruction)) continue;
      else { valid = false; break; }
    }
  }
  SmallVector<Instruction *, 8> result;
  if (valid) for (Instruction *access : accesses) {
    if (Instruction *mapped = original.lookup(access); mapped && mapped->getDebugLoc()) result.push_back(mapped);
    else { valid = false; break; }
  }
  copy->eraseFromParent();
  return valid && !result.empty() ? std::optional<HeapBorrowProof>({std::move(result), alignmentMask}) : std::nullopt;
}

struct HeapTransfers {
  DenseMap<const Instruction *, HeapTransferCall> calls;
  DenseMap<Function *, SmallVector<Instruction *, 8>> accesses;
  DenseSet<const Function *> internalTargets;
};

struct HeapThreadTransfers {
  DenseMap<const Instruction *, uint64_t> creates;
  DenseMap<Function *, SmallVector<Instruction *, 8>> uses;
  DenseMap<const StoreInst *, const CallInst *> publications;
};

struct HeapPublication { const StoreInst *store; const LoadInst *load; };
struct HeapPublicationScope {
  Function *main = nullptr;
  DenseSet<const BasicBlock *> cyclic;
  std::unique_ptr<DominatorTree> dominators;
};

// Bound the unit scan and entry graph before examining publication slots
std::optional<HeapPublicationScope> heapPublicationScope(Module &module) {
  Function *main = module.getFunction("main");
  if (!main || main->isDeclaration() || !main->use_empty() || main->hasFnAttribute(Attribute::ReturnsTwice)) return std::nullopt;
  unsigned work = 0;
  for (Function &function : module) for (BasicBlock &block : function) {
    if (&function == main) {
      const Instruction *terminator = block.getTerminator();
      if (!terminator || terminator->getNumSuccessors() > siteLimit * 16 - work) return std::nullopt;
      work += terminator->getNumSuccessors();
    }
    for (Instruction &instruction : block) {
      if (++work > siteLimit * 16) return std::nullopt;
      auto *call = dyn_cast<CallBase>(&instruction);
      const Function *target = call ? call->getCalledFunction() : nullptr;
      // Indirect calls and context operations can revisit an apparently single-use site
      if (call && (!target || call->hasFnAttr(Attribute::ReturnsTwice) ||
          target->hasFnAttribute(Attribute::ReturnsTwice) || target->getName() == "setjmp" ||
          target->getName() == "_setjmp" || target->getName() == "__sigsetjmp" || target->getName() == "getcontext" ||
          target->getName() == "setcontext" || target->getName() == "swapcontext")) return std::nullopt;
    }
  }
  DenseSet<const BasicBlock *> cyclic;
  for (auto component = scc_begin(main); !component.isAtEnd(); ++component) {
    if (component.hasCycle()) for (const BasicBlock *block : *component) cyclic.insert(block);
  }
  return HeapPublicationScope{main, std::move(cyclic), std::make_unique<DominatorTree>(*main)};
}

// One private slot can publish one allocation before the only worker starts
std::optional<HeapPublication> heapPublishedPointer(Function &worker, const CallInst &create,
                                                       const HeapPublicationScope &scope) {
  const Function *main = scope.main;
  if (worker.hasComdat() || create.getFunction() != main || scope.cyclic.contains(create.getParent()) ||
      !isa<ConstantPointerNull>(create.getArgOperand(3))) return std::nullopt;
  unsigned work = 0;
  std::optional<HeapPublication> found;
  for (BasicBlock &block : worker) for (Instruction &instruction : block) {
    if (++work > siteLimit * 16) return std::nullopt;
    auto *load = dyn_cast<LoadInst>(&instruction);
    auto *global = load ? dyn_cast<GlobalVariable>(load->getPointerOperand()) : nullptr;
    if (!load || !load->isSimple() || !load->getType()->isPointerTy() || load->getType()->getPointerAddressSpace() != 0 ||
        !global || !global->hasLocalLinkage() || global->hasComdat() || global->isConstant() || global->isThreadLocal() ||
        global->isExternallyInitialized() || !global->hasInitializer() ||
        !isa<ConstantPointerNull>(global->getInitializer()) || global->getAddressSpace() != 0) continue;
    const StoreInst *store = nullptr;
    bool valid = true;
    for (const User *user : global->users()) {
      if (++work > siteLimit * 16) return std::nullopt;
      if (user == load) continue;
      const auto *candidate = dyn_cast<StoreInst>(user);
      if (!candidate || store || !candidate->isSimple() || candidate->getPointerOperand() != global ||
          candidate->getFunction() != main) { valid = false; break; }
      store = candidate;
    }
    if (!valid || !store || scope.cyclic.contains(store->getParent()) || !scope.dominators->dominates(store, &create)) continue;
    if (found) return std::nullopt;
    found = HeapPublication{store, load};
  }
  return found;
}

// A worker is eligible only when every reference starts it through a proved wrapper
template <typename SourceMatches>
HeapThreadTransfers heapThreadTransfers(Module &module, const DenseSet<const Instruction *> &qualifiedCreates,
                                        const HeapTransfers &transfers, SourceMatches sourceMatches, bool allowPublication) {
  HeapThreadTransfers result;
  std::optional<HeapPublicationScope> publicationScope;
  if (allowPublication) publicationScope = heapPublicationScope(module);
  for (Function &worker : module) {
    const DISubprogram *source = worker.getSubprogram();
    if (!worker.hasLocalLinkage() || worker.isDeclaration() || worker.isVarArg() || worker.arg_size() != 1 ||
        !worker.getReturnType()->isPointerTy() || !worker.getArg(0)->getType()->isPointerTy() ||
        worker.getCallingConv() != CallingConv::C || !source || !sourceMatches(source->getFile()) || worker.use_empty()) continue;
    SmallVector<const Instruction *, 4> creates;
    bool valid = true;
    for (const User *user : worker.users()) {
      const auto *call = dyn_cast<CallInst>(user);
      if (!call || !qualifiedCreates.contains(call) || call->arg_size() != 5 || call->getArgOperand(2) != &worker ||
          call->getArgOperand(0) == &worker || call->getArgOperand(1) == &worker ||
          call->getArgOperand(3) == &worker || call->getArgOperand(4) == &worker) { valid = false; break; }
      creates.push_back(call);
    }
    if (!valid) continue;
    auto proof = heapTransferUses(worker, nullptr, module, true, &transfers.calls);
    if (proof) {
      result.uses[&worker] = std::move(proof->accesses);
      for (const Instruction *call : creates) result.creates[call] = proof->alignmentMask;
      continue;
    }
    if (!publicationScope || creates.size() != 1) continue;
    const auto *create = cast<CallInst>(creates.front());
    auto publication = heapPublishedPointer(worker, *create, *publicationScope);
    if (!publication) continue;
    // A borrowed call can lose provenance on only one thread
    proof = heapTransferUses(worker, nullptr, module, true, nullptr, publication->load);
    if (!proof || proof->alignmentMask) continue;
    result.uses[&worker] = std::move(proof->accesses);
    result.creates[create] = 0;
    result.publications[publication->store] = create;
  }
  return result;
}

std::string heapBorrowName(StringRef name) { return ("__wl_heap_borrow_" + name).str(); }
std::string heapTargetName(StringRef name) { return ("__wl_heap_target_" + name).str(); }

FunctionType *heapBorrowType(FunctionType *original) {
  SmallVector<Type *, 6> params(original->params());
  params.push_back(Type::getInt64Ty(original->getContext()));
  params.push_back(Type::getInt64Ty(original->getContext()));
  return FunctionType::get(original->getReturnType(), params, false);
}

void makeHeapBorrowEntries(Module &module, HeapTransfers &transfers) {
  SmallVector<Function *, 8> targets;
  for (const auto &entry : transfers.accesses) targets.push_back(entry.first);
  std::sort(targets.begin(), targets.end(), [](const Function *left, const Function *right) {
    return left->getName() < right->getName();
  });
  for (Function *target : targets) {
    const bool isInternal = transfers.internalTargets.contains(target);
    Function *borrow = Function::Create(heapBorrowType(target->getFunctionType()),
      isInternal ? GlobalValue::InternalLinkage : GlobalValue::ExternalLinkage,
      heapBorrowName(target->getName()), module);
    borrow->copyAttributesFrom(target);
    ValueToValueMapTy mapping;
    for (unsigned index = 0; index < target->arg_size(); ++index)
      mapping[target->getArg(index)] = borrow->getArg(index);
    SmallVector<ReturnInst *, 8> returns;
    CloneFunctionInto(borrow, target, mapping, CloneFunctionChangeType::LocalChangesOnly, returns);
    if (!isInternal) {
      borrow->setVisibility(GlobalValue::HiddenVisibility);
      borrow->setDSOLocal(true);
    }
    borrow->setUnnamedAddr(GlobalValue::UnnamedAddr::None);
    SmallVector<Instruction *, 8> accesses;
    for (Instruction *access : transfers.accesses.lookup(target))
      accesses.push_back(cast<Instruction>(mapping.lookup(access)));
    transfers.accesses.erase(target);
    transfers.accesses[borrow] = std::move(accesses);

    if (!isInternal) {
      // This hidden alias identifies the actual definition in the linked image
      auto *alias = GlobalAlias::create(target->getValueType(), target->getAddressSpace(),
        GlobalValue::ExternalLinkage, heapTargetName(target->getName()), target, &module);
      alias->setVisibility(GlobalValue::HiddenVisibility);
      alias->setDSOLocal(true);
    }
  }
}

template <typename SourceMatches>
HeapTransfers heapTransfers(Module &module, Module *peer, Module *runtime, SourceMatches sourceMatches, StringRef peerSource) {
  HeapTransfers result;
  if (!heapTransferModuleSafe(module)) return result;
  if (peer) {
    if (!heapTransferModuleSafe(*peer)) return result;
    if (llvm::any_of(peer->global_values(), [](const GlobalValue &value) { return value.getName().starts_with("__wl_"); }))
      return result;
  }
  auto peerMatches = [&](const DIFile *file) {
    if (!file || peerSource.empty()) return false;
    std::string name = file->getFilename().str();
    if (!name.empty() && name.front() != '/') name = (file->getDirectory() + "/" + name).str();
    return name == peerSource;
  };
  unsigned work = 0;
  DenseMap<std::pair<Function *, unsigned>, std::optional<uint64_t>> peerUses;
  DenseMap<std::pair<Function *, unsigned>, std::optional<HeapBorrowProof>> localUses;
  // Direct calls to verified definitions in the peer or the same authored unit are eligible
  for (Function &function : module) {
    if (function.isDeclaration()) continue;
    auto *subprogram = function.getSubprogram();
    if (!subprogram || !sourceMatches(subprogram->getFile())) continue;
    for (BasicBlock &block : function) for (Instruction &instruction : block) {
      if (++work > siteLimit * 64) return HeapTransfers();
      auto *call = dyn_cast<CallBase>(&instruction);
      Function *callee = call ? call->getCalledFunction() : nullptr;
      auto *location = instruction.getDebugLoc().get();
      if (!callee || !location || !sourceMatches(location->getFile())) continue;
      if (peer && callee->isDeclaration() && isa<CallInst>(call)) {
        Function *target = peer->getFunction(callee->getName());
        auto *origin = target ? target->getSubprogram() : nullptr;
        auto ptrArg = target ? heapTransferPointerArg(*call, *target, false) : std::nullopt;
        if (!target || !origin || !peerMatches(origin->getFile()) || !ptrArg) continue;
        auto [proof, fresh] = peerUses.try_emplace({target, *ptrArg}, std::nullopt);
        if (fresh) if (auto uses = heapTransferUses(*target, runtime, module, false, nullptr, nullptr, *ptrArg))
          proof->second = uses->alignmentMask;
        if (!proof->second.has_value()) continue;
        result.calls[call] = {*proof->second, *ptrArg, false};
      } else if (!callee->isDeclaration() && callee != &function &&
                 callee->getName() != "main" && !callee->getName().starts_with("__wl_")) {
        auto *origin = callee->getSubprogram();
        auto ptrArg = heapTransferPointerArg(*call, *callee, true);
        if (!origin || !sourceMatches(origin->getFile()) || !ptrArg) continue;
        auto [proof, fresh] = localUses.try_emplace({callee, *ptrArg}, std::nullopt);
        if (fresh) proof->second = heapTransferUses(*callee, runtime, peer ? *peer : module, false, nullptr, nullptr, *ptrArg);
        if (!proof->second.has_value()) continue;
        const bool isInternal = callee->hasLocalLinkage();
        if (!isInternal && !isa<CallInst>(call)) continue;
        result.calls[call] = {proof->second->alignmentMask, *ptrArg, isInternal};
        if (!result.accesses.contains(callee)) {
          result.accesses[callee] = proof->second->accesses;
          if (isInternal) result.internalTargets.insert(callee);
        }
      }
    }
  }
  if (!peer) return result;
  // A cross-unit receiver is instrumented only when the peer contains a matching direct call
  for (Function &function : module) {
    if (function.isDeclaration() || function.arg_size() == 0 || function.arg_size() > 4) continue;
    auto *subprogram = function.getSubprogram();
    Function *declaration = peer->getFunction(function.getName());
    if (!subprogram || !sourceMatches(subprogram->getFile()) || !declaration || !declaration->isDeclaration()) continue;
    std::optional<unsigned> matchedArg;
    for (User *user : declaration->users()) {
      auto *call = dyn_cast<CallInst>(user);
      if (call && call->getCalledFunction() == declaration) {
        if (auto ptrArg = heapTransferPointerArg(*call, function, false)) { matchedArg = *ptrArg; break; }
      }
    }
    if (!matchedArg) continue;
    if (auto uses = heapTransferUses(function, runtime, *peer, false, nullptr, nullptr, *matchedArg)) {
      result.accesses[&function] = std::move(uses->accesses);
      result.internalTargets.erase(&function);
    }
  }
  return result;
}
