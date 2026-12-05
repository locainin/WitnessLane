// Check all effects around a Rust null comparison, including generated guards
bool instrumentedRustNullCheck(CallBase *call, Value *pointer, Module *runtime, Module *peer, const MixedScope *scope) {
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
  Value *address = argument;
  ICmpInst *comparison = nullptr;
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

bool heapTransferABI(const CallInst &call, const Function &target) {
  if (call.isTailCall() || call.hasOperandBundles() || call.arg_size() != 1 ||
      call.getCallingConv() != CallingConv::C || target.getCallingConv() != CallingConv::C ||
      call.getFunctionType() != target.getFunctionType() || target.isVarArg() || !target.doesNotThrow() ||
      !target.hasExternalLinkage() || target.hasComdat() || target.isDeclaration() || target.hasFnAttribute(Attribute::Naked) ||
      !call.getArgOperand(0)->getType()->isPointerTy() ||
      call.getArgOperand(0)->getType()->getPointerAddressSpace() != 0 ||
      !(call.getType()->isVoidTy() || call.getType()->isIntegerTy(32) || call.getType()->isIntegerTy(64))) return false;
  for (Attribute::AttrKind attribute : {Attribute::ZExt, Attribute::SExt, Attribute::NoExt, Attribute::InReg,
      Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca, Attribute::StructRet, Attribute::Preallocated,
      Attribute::SwiftError, Attribute::SwiftSelf, Attribute::SwiftAsync, Attribute::Nest}) {
    if (call.getAttributes().hasParamAttr(0, attribute) || target.getAttributes().hasParamAttr(0, attribute)) return false;
    if (call.getAttributes().hasRetAttr(attribute) != target.getAttributes().hasRetAttr(attribute)) return false;
  }
  return true;
}

struct HeapBorrowProof {
  SmallVector<Instruction *, 8> accesses;
  uint64_t alignmentMask = 0;
};

// A borrowed argument can only reach local scalar accesses or the checked observer
std::optional<HeapBorrowProof> heapTransferUses(Function &function, Module *runtime, Module &other, bool thread = false,
                                                 const DenseMap<const Instruction *, uint64_t> *borrowedCalls = nullptr,
                                                 const Instruction *root = nullptr) {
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
  Value *base = copy->getArg(0);
  if (root) {
    auto found = mapping.find(root);
    base = found == mapping.end() ? nullptr : found->second;
  }
  if (!base) { copy->eraseFromParent(); return std::nullopt; }
  SmallVector<Value *, 16> pending{base};
  SmallPtrSet<Value *, 32> seen;
  SmallVector<Instruction *, 8> accesses;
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
      else if (auto *freeCall = dyn_cast<CallInst>(instruction); thread && cAllocatorCall(freeCall, "free") &&
               freeCall->getArgOperand(0) == value) accesses.push_back(freeCall);
      else if (auto *borrowedCall = dyn_cast<CallInst>(instruction); thread && borrowedCalls && borrowedCall && borrowedCall->arg_size() == 1 &&
               borrowedCall->getArgOperand(0) == value && borrowedCalls->contains(original.lookup(borrowedCall))) {
        uint64_t mask = borrowedCalls->lookup(original.lookup(borrowedCall));
        if (mask && value->stripPointerCasts() != base) { valid = false; break; }
        alignmentMask |= mask;
        accesses.push_back(borrowedCall);
      }
      else if (auto *address = dyn_cast<PtrToIntInst>(instruction)) {
        if (nullAddressOnly(*address)) continue;
        auto mask = guardedAlignmentMask(*address);
        if (!mask || address->getPointerOperand()->stripPointerCasts() != base) { valid = false; break; }
        alignmentMask |= *mask;
      }
      else if (auto *observerCall = dyn_cast<CallBase>(instruction); observerCall && heapObserverPointer(*observerCall, value, runtime, other)) continue;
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
  DenseMap<const Instruction *, uint64_t> calls;
  DenseMap<Function *, SmallVector<Instruction *, 8>> accesses;
};

struct HeapThreadTransfers {
  DenseSet<const Instruction *> creates;
  DenseMap<Function *, SmallVector<Instruction *, 8>> uses;
  DenseMap<const StoreInst *, const CallInst *> publications;
};

struct HeapPublication { const StoreInst *store; const LoadInst *load; };
struct HeapPublicationScope {
  Function *main;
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
  Function *main = scope.main;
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
    if (proof && !proof->alignmentMask) {
      result.uses[&worker] = std::move(proof->accesses);
      for (const Instruction *call : creates) result.creates.insert(call);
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
    result.creates.insert(create);
    result.publications[publication->store] = create;
  }
  return result;
}

std::string heapBorrowName(StringRef name) { return ("__wl_heap_borrow_" + name).str(); }
std::string heapTargetName(StringRef name) { return ("__wl_heap_target_" + name).str(); }

FunctionType *heapBorrowType(FunctionType *original) {
  return FunctionType::get(original->getReturnType(),
    {original->getParamType(0), Type::getInt64Ty(original->getContext()), Type::getInt64Ty(original->getContext())}, false);
}

void makeHeapBorrowEntries(Module &module, HeapTransfers &transfers) {
  SmallVector<Function *, 8> targets;
  for (const auto &entry : transfers.accesses) targets.push_back(entry.first);
  std::sort(targets.begin(), targets.end(), [](const Function *left, const Function *right) {
    return left->getName() < right->getName();
  });
  for (Function *target : targets) {
    Function *borrow = Function::Create(heapBorrowType(target->getFunctionType()),
      GlobalValue::ExternalLinkage, heapBorrowName(target->getName()), module);
    borrow->copyAttributesFrom(target);
    ValueToValueMapTy mapping;
    mapping[target->getArg(0)] = borrow->getArg(0);
    SmallVector<ReturnInst *, 8> returns;
    CloneFunctionInto(borrow, target, mapping, CloneFunctionChangeType::LocalChangesOnly, returns);
    borrow->setVisibility(GlobalValue::HiddenVisibility);
    borrow->setDSOLocal(true);
    borrow->setUnnamedAddr(GlobalValue::UnnamedAddr::None);
    SmallVector<Instruction *, 8> accesses;
    for (Instruction *access : transfers.accesses.lookup(target))
      accesses.push_back(cast<Instruction>(mapping.lookup(access)));
    transfers.accesses.erase(target);
    transfers.accesses[borrow] = std::move(accesses);

    // This hidden alias identifies the actual definition in the linked image
    auto *alias = GlobalAlias::create(target->getValueType(), target->getAddressSpace(),
      GlobalValue::ExternalLinkage, heapTargetName(target->getName()), target, &module);
    alias->setVisibility(GlobalValue::HiddenVisibility);
    alias->setDSOLocal(true);
  }
}

template <typename SourceMatches>
HeapTransfers heapTransfers(Module &module, Module &peer, Module *runtime, SourceMatches sourceMatches, StringRef peerSource) {
  HeapTransfers result;
  if (!heapTransferModuleSafe(module) || !heapTransferModuleSafe(peer)) return result;
  for (const GlobalValue &value : peer.global_values())
    if (value.getName().starts_with("__wl_")) return result;
  auto peerMatches = [&](const DIFile *file) {
    if (!file) return false;
    std::string name = file->getFilename().str();
    if (!name.empty() && name.front() != '/') name = (file->getDirectory() + "/" + name).str();
    return name == peerSource;
  };
  unsigned work = 0;
  DenseMap<Function *, std::optional<uint64_t>> peerUses;
  // Only direct calls to a definition in the other compiled unit are eligible
  for (Function &function : module) {
    if (function.isDeclaration()) continue;
    auto *subprogram = function.getSubprogram();
    if (!subprogram || !sourceMatches(subprogram->getFile())) continue;
    for (BasicBlock &block : function) for (Instruction &instruction : block) {
      if (++work > siteLimit * 64) return HeapTransfers();
      auto *call = dyn_cast<CallInst>(&instruction);
      Function *declaration = call ? call->getCalledFunction() : nullptr;
      Function *target = declaration && declaration->isDeclaration() ? peer.getFunction(declaration->getName()) : nullptr;
      auto *origin = target ? target->getSubprogram() : nullptr;
      auto *location = instruction.getDebugLoc().get();
      if (!target || !origin || !peerMatches(origin->getFile()) || !location || !sourceMatches(location->getFile()) ||
          !heapTransferABI(*call, *target)) continue;
      auto [proof, fresh] = peerUses.try_emplace(target, std::nullopt);
      if (fresh) if (auto uses = heapTransferUses(*target, runtime, module)) proof->second = uses->alignmentMask;
      if (!proof->second.has_value()) continue;
      result.calls[call] = *proof->second;
    }
  }
  // A receiver is instrumented only when the peer contains a matching direct call
  for (Function &function : module) {
    if (function.isDeclaration() || function.arg_size() != 1) continue;
    auto *subprogram = function.getSubprogram();
    Function *declaration = peer.getFunction(function.getName());
    if (!subprogram || !sourceMatches(subprogram->getFile()) || !declaration || !declaration->isDeclaration()) continue;
    bool matched = false;
    for (User *user : declaration->users()) {
      auto *call = dyn_cast<CallInst>(user);
      if (call && call->getCalledFunction() == declaration && heapTransferABI(*call, function)) { matched = true; break; }
    }
    if (!matched) continue;
    if (auto uses = heapTransferUses(function, runtime, peer)) result.accesses[&function] = std::move(uses->accesses);
  }
  return result;
}
