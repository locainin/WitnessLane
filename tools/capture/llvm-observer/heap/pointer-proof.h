bool nullComparison(const ICmpInst &comparison, const Value *pointer) {
  if (comparison.getPredicate() != ICmpInst::ICMP_EQ && comparison.getPredicate() != ICmpInst::ICMP_NE) return false;
  for (unsigned side = 0; side < 2; ++side) {
    if (comparison.getOperand(side) != pointer) continue;
    auto *other = dyn_cast<Constant>(comparison.getOperand(1 - side));
    if (other && other->isNullValue()) return true;
  }
  return false;
}

bool nullAddressOnly(const PtrToIntInst &address) {
  for (const User *user : address.users()) {
    const auto *comparison = dyn_cast<ICmpInst>(user);
    if (!comparison || !nullComparison(*comparison, &address)) return false;
  }
  return true;
}

// Raw address bits can escape only on the failed side of this alignment check
std::optional<uint64_t> guardedAlignmentMask(PtrToIntInst &address) {
  const DataLayout &layout = address.getModule()->getDataLayout();
  Type *pointer = address.getPointerOperand()->getType();
  if (layout.isNonIntegralPointerType(pointer) || layout.getPointerTypeSizeInBits(pointer) != 64 ||
      !address.getType()->isIntegerTy(64)) return std::nullopt;
  BinaryOperator *masked = nullptr;
  uint64_t mask = 0;
  unsigned work = 0;
  for (User *user : address.users()) {
    if (++work > siteLimit) return std::nullopt;
    auto *operation = dyn_cast<BinaryOperator>(user);
    if (!operation || operation->getOpcode() != Instruction::And || masked) continue;
    Value *other = operation->getOperand(0) == &address ? operation->getOperand(1) : operation->getOperand(0);
    auto *constant = dyn_cast<ConstantInt>(other);
    if (!constant || !constant->getValue().isMask() || constant->isZero() ||
        constant->getValue().getActiveBits() >= 64) continue;
    masked = operation;
    mask = constant->getZExtValue();
  }
  if (!masked || !masked->hasOneUse()) return std::nullopt;
  auto *comparison = dyn_cast<ICmpInst>(*masked->user_begin());
  if (!comparison || !comparison->hasOneUse() || !nullComparison(*comparison, masked)) return std::nullopt;
  auto *branch = dyn_cast<CondBrInst>(*comparison->user_begin());
  if (!branch || branch->getCondition() != comparison) return std::nullopt;
  BasicBlock *failure = branch->getSuccessor(comparison->getPredicate() == ICmpInst::ICMP_EQ ? 1 : 0);
  if (failure == branch->getSuccessor(comparison->getPredicate() == ICmpInst::ICMP_EQ ? 0 : 1) ||
      failure->getSinglePredecessor() != branch->getParent()) return std::nullopt;
  for (User *user : address.users()) {
    if (user == masked) continue;
    auto *instruction = dyn_cast<Instruction>(user);
    if (!instruction || instruction->getParent() != failure || isa<PHINode>(instruction)) return std::nullopt;
  }
  return mask;
}

Function *promotedHelper(Function &target) {
  ValueToValueMapTy mapping;
  Function *copy = CloneFunction(&target, mapping);
  DominatorTree dominators(*copy);
  SmallVector<AllocaInst *, 8> allocas;
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (auto *allocation = dyn_cast<AllocaInst>(&instruction); allocation && isAllocaPromotable(allocation))
      allocas.push_back(allocation);
  }
  PromoteMemToReg(allocas, dominators);
  return copy;
}

// Scope helpers may only touch local guard storage and emit their fixed event
bool nonCapturingScope(CallBase &call) {
  Function *target = call.getCalledFunction();
  if (!target || !isa<CallInst>(call) || call.hasOperandBundles() || !target->hasLocalLinkage() ||
      !nativeScopeHelper(*target) || target->arg_size() != 1 || target->size() != 1 ||
      target->getInstructionCount() > 64 || call.arg_size() != 1) return false;
  const bool enter = target->getName() == "witness_generic_scope";
  if (!enter && target->getName() != "witness_generic_scope_end") return false;
  // The recorder sees a constant site or a private guard, never the heap pointer
  Value *argument = getUnderlyingObject(call.getArgOperand(0));
  if (enter) {
    const auto *site = dyn_cast<GlobalVariable>(argument);
    if (!site || !site->isConstant()) return false;
  } else if (!isa<AllocaInst>(argument)) return false;

  Function *copy = promotedHelper(*target);
  bool valid = true;
  unsigned emitted = 0;
  // Reject any helper body that can write outside its own stack storage
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (isa<DbgInfoIntrinsic>(instruction) || isa<AllocaInst>(instruction) || isa<ReturnInst>(instruction)) continue;
    if (auto *gep = dyn_cast<GetElementPtrInst>(&instruction)) {
      Value *base = getUnderlyingObject(gep->getPointerOperand());
      if (isa<AllocaInst>(base) || base == copy->getArg(0)) continue;
    } else if (auto *load = dyn_cast<LoadInst>(&instruction)) {
      Value *base = getUnderlyingObject(load->getPointerOperand());
      if (!load->isVolatile() && !load->isAtomic() && (isa<AllocaInst>(base) || base == copy->getArg(0))) continue;
    } else if (auto *store = dyn_cast<StoreInst>(&instruction)) {
      if (!store->isVolatile() && !store->isAtomic() && isa<AllocaInst>(getUnderlyingObject(store->getPointerOperand()))) continue;
    } else if (auto *fill = dyn_cast<MemSetInst>(&instruction)) {
      if (!fill->isVolatile() && isa<AllocaInst>(getUnderlyingObject(fill->getRawDest()))) continue;
    } else if (auto *emission = dyn_cast<CallInst>(&instruction)) {
      Function *callee = emission->getCalledFunction();
      auto *kind = emission->arg_size() == 4 ? dyn_cast<ConstantInt>(emission->getArgOperand(0)) : nullptr;
      auto *value = emission->arg_size() == 4 ? dyn_cast<ConstantInt>(emission->getArgOperand(2)) : nullptr;
      auto *extra = emission->arg_size() == 4 ? dyn_cast<ConstantInt>(emission->getArgOperand(3)) : nullptr;
      // The recorder ABI uses 3 for scope entry and 4 for scope exit
      if (callee && callee->isDeclaration() && callee->getName() == "witness_event" && !emission->hasOperandBundles() &&
          kind && kind->equalsInt(enter ? 3U : 4U) && value && value->isZero() && extra && extra->isZero()) {
        ++emitted;
        continue;
      }
    }
    valid = false;
  }
  copy->eraseFromParent();
  return valid && emitted == 1;
}

bool scopeExtraction(Value *value) {
  auto *extraction = dyn_cast<ExtractValueInst>(value);
  auto *scope = extraction ? dyn_cast<CallBase>(extraction->getAggregateOperand()) : nullptr;
  return scope && scope->getCalledFunction() && scope->getCalledFunction()->getName() == "witness_generic_scope" &&
    nonCapturingScope(*scope);
}

bool scopeScaffolding(Instruction &instruction) {
  if (isa<DbgInfoIntrinsic>(instruction)) return true;
  if (auto *allocation = dyn_cast<AllocaInst>(&instruction); allocation && allocation->isStaticAlloca()) return true;
  if (auto *gep = dyn_cast<GetElementPtrInst>(&instruction);
      gep && isa<AllocaInst>(getUnderlyingObject(gep->getPointerOperand()))) return true;
  // A guard slot cannot hide pointer bits or other values from the helper argument
  if (auto *store = dyn_cast<StoreInst>(&instruction); store && !store->isVolatile() && !store->isAtomic() &&
      (isa<Constant>(store->getValueOperand()) || scopeExtraction(store->getValueOperand())) &&
      isa<AllocaInst>(getUnderlyingObject(store->getPointerOperand()))) return true;
  if (scopeExtraction(&instruction)) return true;
  auto *scope = dyn_cast<CallBase>(&instruction);
  return scope && nonCapturingScope(*scope);
}

// Accept a local helper only when its complete body compares its argument to null
bool pureNullCheck(CallBase *call, const Value *pointer) {
  Function *target = call ? call->getCalledFunction() : nullptr;
  if (!target || (!isa<CallInst>(call) && !isa<InvokeInst>(call)) || call->hasOperandBundles() ||
      target->isDeclaration() || !target->hasLocalLinkage() ||
      call->arg_size() != 1 || call->getArgOperand(0) != pointer || !call->getType()->isIntegerTy(1) ||
      target->arg_size() != 1 || !target->getArg(0)->getType()->isPointerTy() ||
      target->size() != 1 || target->getInstructionCount() > 64) return false;
  Function *copy = promotedHelper(*target);
  bool valid = copy->size() == 1;
  const Value *argument = copy->getArg(0);
  const Value *address = argument;
  const ICmpInst *comparison = nullptr;
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (scopeScaffolding(instruction)) continue;
    if (auto *cast = dyn_cast<PtrToIntInst>(&instruction); cast && address == argument &&
        cast->getPointerOperand() == argument &&
        cast->getType()->getIntegerBitWidth() >= copy->getDataLayout().getPointerSizeInBits()) {
      address = cast;
    } else if (auto *cmp = dyn_cast<ICmpInst>(&instruction); cmp && !comparison && nullComparison(*cmp, address)) {
      comparison = cmp;
    } else if (auto *ret = dyn_cast<ReturnInst>(&instruction); ret && comparison && ret->getReturnValue() == comparison) {
      continue;
    } else valid = false;
  }
  valid = valid && comparison && isa<ReturnInst>(copy->getEntryBlock().getTerminator());
  copy->eraseFromParent();
  return valid;
}

// A write-only non-escaping local alloca (e.g. rustc debug spill slot) never reads or leaks the stored pointer
bool isDeadStackSpill(const StoreInst &store) {
  if (store.isVolatile() || store.isAtomic()) return false;
  const auto *slot = dyn_cast<AllocaInst>(store.getPointerOperand());
  if (!slot || slot->getFunction() != store.getFunction()) return false;
  unsigned work = 0;
  for (const User *user : slot->users()) {
    if (++work > siteLimit) return false;
    if (const auto *write = dyn_cast<StoreInst>(user)) {
      if (write->isVolatile() || write->isAtomic() || write->getPointerOperand() != slot ||
          write->getValueOperand() == slot)
        return false;
      continue;
    }
    if (isa<DbgInfoIntrinsic>(user)) continue;
    if (const auto *call = dyn_cast<CallBase>(user)) {
      const Function *callee = call->getCalledFunction();
      if (callee && callee->isIntrinsic() &&
          (callee->getIntrinsicID() == Intrinsic::lifetime_start ||
           callee->getIntrinsicID() == Intrinsic::lifetime_end))
        continue;
    }
    return false;
  }
  return true;
}

// An unchanged pointer returned by a local helper (or bounded chain of identity helpers) retains its allocation origin
bool pureIdentityReturn(CallBase *call, const Value *pointer, unsigned depth = 0) {
  if (depth >= 4) return false;
  Function *target = call ? call->getCalledFunction() : nullptr;
  const bool trustedLinkage = target && (target->hasLocalLinkage() ||
    (target->isDefinitionExact() && !target->hasComdat() && target->getName().starts_with("_R")));
  if (!target || (!isa<CallInst>(call) && !isa<InvokeInst>(call)) || call->hasOperandBundles() || target->isDeclaration() ||
      !trustedLinkage || call->arg_size() != 1 || call->getArgOperand(0) != pointer ||
      !call->getType()->isPointerTy() || target->arg_size() != 1 ||
      !target->getArg(0)->getType()->isPointerTy() || target->size() != 1 ||
      target->getInstructionCount() > 64) return false;
  Function *copy = promotedHelper(*target);
  bool valid = true;
  const Value *carried = copy->getArg(0);
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (scopeScaffolding(instruction)) continue;
    if (auto *store = dyn_cast<StoreInst>(&instruction); store && isDeadStackSpill(*store)) continue;
    if (auto *nested = dyn_cast<CallBase>(&instruction); nested && carried == copy->getArg(0) &&
        nested->getCalledFunction() != target && pureIdentityReturn(nested, carried, depth + 1)) {
      carried = nested;
      continue;
    }
    if (auto *ret = dyn_cast<ReturnInst>(&instruction); ret && ret->getReturnValue() == carried) continue;
    valid = false;
  }
  copy->eraseFromParent();
  return valid;
}

bool sameHeapBase(Value *value, const Value *base) {
  for (unsigned depth = 0; depth < 16 && value; ++depth) {
    value = value->stripPointerCasts();
    if (value == base) return true;
    auto *call = dyn_cast<CallBase>(value);
    if (!call || call->arg_empty() || !pureIdentityReturn(call, call->getArgOperand(0))) return false;
    value = call->getArgOperand(0);
  }
  return value && value->stripPointerCasts() == base;
}

// A GEP whose byte delta is a multiple of (mask + 1) preserves the base allocation's alignment modulo (mask + 1)
bool sameAlignedHeapBase(Value *value, const Value *base, uint64_t mask, const DataLayout &layout) {
  if (!mask) return sameHeapBase(value, base);
  for (unsigned depth = 0; depth < 16 && value; ++depth) {
    value = value->stripPointerCasts();
    if (value == base) return true;
    if (auto *call = dyn_cast<CallBase>(value); call && !call->arg_empty() && pureIdentityReturn(call, call->getArgOperand(0))) {
      value = call->getArgOperand(0);
      continue;
    }
    if (auto *gep = dyn_cast<GetElementPtrInst>(value)) {
      APInt constOffset(64, 0);
      if (gep->accumulateConstantOffset(layout, constOffset)) {
        if ((constOffset.getZExtValue() & mask) != 0) return false;
        value = gep->getPointerOperand();
        continue;
      }
      if (gep->getNumIndices() == 1) {
        TypeSize step = layout.getTypeAllocSize(gep->getSourceElementType());
        if (step.isScalable() || (step.getFixedValue() & mask) != 0) return false;
        value = gep->getPointerOperand();
        continue;
      }
      return false;
    }
    return false;
  }
  return value && value->stripPointerCasts() == base;
}

// Check stack-only debug spills before accepting an observer helper
static bool observerScratch(Instruction &instruction, const DataLayout &layout) {
  if (isa<DbgInfoIntrinsic>(instruction)) return true;
  if (auto *allocation = dyn_cast<AllocaInst>(&instruction)) {
    auto *count = dyn_cast<ConstantInt>(allocation->getArraySize());
    return allocation->isStaticAlloca() && count && count->equalsInt(1) &&
      allocation->getAllocatedType()->isSized() &&
      !layout.getTypeAllocSize(allocation->getAllocatedType()).isScalable() &&
      layout.getTypeAllocSize(allocation->getAllocatedType()).getFixedValue() <= 1024;
  }
  Value *address = nullptr;
  uint64_t width = 0;
  if (auto *gep = dyn_cast<GetElementPtrInst>(&instruction)) {
    if (!gep->hasAllConstantIndices()) return false;
    address = gep;
  } else if (auto *store = dyn_cast<StoreInst>(&instruction)) {
    if (!store->isSimple() || !store->getValueOperand()->getType()->isSized()) return false;
    TypeSize size = layout.getTypeStoreSize(store->getValueOperand()->getType());
    if (size.isScalable()) return false;
    width = size.getFixedValue();
    address = store->getPointerOperand();
  } else return false;
  if (!address->getType()->isPointerTy() || address->getType()->getPointerAddressSpace() != 0) return false;
  unsigned bits = layout.getIndexTypeSizeInBits(address->getType());
  if (!bits || bits > 64) return false;
  APInt offset(bits, 0);
  auto *allocation = dyn_cast<AllocaInst>(address->stripAndAccumulateConstantOffsets(layout, offset, false));
  if (!allocation || allocation->getFunction() != instruction.getFunction() || !allocation->isStaticAlloca() || offset.isNegative() ||
      !allocation->getAllocatedType()->isSized()) return false;
  auto *count = dyn_cast<ConstantInt>(allocation->getArraySize());
  TypeSize size = layout.getTypeAllocSize(allocation->getAllocatedType());
  if (!count || !count->equalsInt(1) || size.isScalable() || size.getFixedValue() > 1024) return false;
  uint64_t start = offset.getZExtValue(), length = size.getFixedValue();
  return start <= length && width <= length - start;
}

// A second definition or alias could change the resolved helper at link time
static bool observerConflict(Module &module, StringRef name, const FunctionType *type, CallingConv::ID cc) {
  GlobalValue *value = module.getNamedValue(name);
  if (!value) return false;
  auto *function = dyn_cast<Function>(value);
  return !function || !function->isDeclaration() || function->getFunctionType() != type || function->getCallingConv() != cc;
}

static bool observerEventDeclaration(Function *function) {
  if (!function || !function->isDeclaration() || function->getName() != "witness_event" ||
      function->getCallingConv() != CallingConv::C || function->isVarArg() || function->arg_size() != 4 ||
      !function->getReturnType()->isVoidTy()) return false;
  auto *pointer = dyn_cast<PointerType>(function->getArg(1)->getType());
  return pointer && pointer->getAddressSpace() == 0 && function->getArg(0)->getType()->isIntegerTy(32) &&
    function->getArg(2)->getType()->isIntegerTy(64) && function->getArg(3)->getType()->isIntegerTy(64);
}

// CStr pointer extraction may only return its first argument
static bool observerSiteAddress(CallInst &call) {
  Function *target = call.getCalledFunction();
  if (!target || target->isDeclaration() || !target->hasLocalLinkage() || call.hasOperandBundles() ||
      call.getFunctionType() != target->getFunctionType() || call.getCallingConv() != target->getCallingConv() ||
      target->isVarArg() || target->arg_size() != 2 || call.arg_size() != 2 || target->size() != 1 ||
      target->getInstructionCount() > 64 || !target->getReturnType()->isPointerTy() ||
      !target->getArg(0)->getType()->isPointerTy() || !target->getArg(1)->getType()->isIntegerTy(64)) return false;
  Function *copy = promotedHelper(*target);
  bool valid = copy->size() == 1;
  unsigned returns = 0;
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (observerScratch(instruction, copy->getParent()->getDataLayout())) continue;
    if (auto *result = dyn_cast<ReturnInst>(&instruction); result && result->getReturnValue() == copy->getArg(0)) {
      ++returns;
      continue;
    }
    valid = false;
  }
  valid = valid && returns == 1;
  copy->eraseFromParent();
  return valid;
}

// The linked runtime may pass the numeric address only to the recorder
static bool observerRuntimeEmit(Function &definition, Module &caller, Module &peer) {
  if (!definition.hasExternalLinkage() || definition.hasComdat() || definition.isDeclaration() || definition.isVarArg() || definition.arg_size() != 5 ||
      definition.size() != 1 || definition.getInstructionCount() > 96 ||
      !definition.getReturnType()->isVoidTy() || !definition.getArg(0)->getType()->isIntegerTy(32) ||
      !definition.getArg(1)->getType()->isPointerTy() || !definition.getArg(2)->getType()->isIntegerTy(64) ||
      !definition.getArg(3)->getType()->isIntegerTy(64) || !definition.getArg(4)->getType()->isIntegerTy(64) ||
      observerConflict(caller, definition.getName(), definition.getFunctionType(), definition.getCallingConv()) ||
      observerConflict(peer, definition.getName(), definition.getFunctionType(), definition.getCallingConv())) return false;
  Function *copy = promotedHelper(definition);
  bool valid = copy->size() == 1;
  const CallInst *site = nullptr;
  unsigned emitted = 0, returns = 0;
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (observerScratch(instruction, copy->getParent()->getDataLayout())) continue;
    if (auto *result = dyn_cast<ReturnInst>(&instruction); result && !result->getReturnValue()) {
      ++returns;
      continue;
    }
    auto *call = dyn_cast<CallInst>(&instruction);
    if (!call || call->hasOperandBundles() || call->isMustTailCall()) { valid = false; continue; }
    Function *target = call->getCalledFunction();
    if (!site && target && !target->isDeclaration() && call->arg_size() == 2 &&
        call->getArgOperand(0) == copy->getArg(1) && call->getArgOperand(1) == copy->getArg(2) &&
        observerSiteAddress(*call)) { site = call; continue; }
    if (observerEventDeclaration(target) && call->arg_size() == 4 && call->getFunctionType() == target->getFunctionType() &&
        call->getCallingConv() == target->getCallingConv() && call->getArgOperand(0) == copy->getArg(0) &&
        call->getArgOperand(1) == site && call->getArgOperand(2) == copy->getArg(3) &&
        call->getArgOperand(3) == copy->getArg(4) &&
        !observerConflict(caller, target->getName(), target->getFunctionType(), target->getCallingConv()) &&
        !observerConflict(peer, target->getName(), target->getFunctionType(), target->getCallingConv())) {
      ++emitted;
      continue;
    }
    valid = false;
  }
  valid = valid && site && emitted == 1 && returns == 1;
  copy->eraseFromParent();
  return valid;
}

// A pointer observation emits its two arguments and never changes thread state
static bool pointerObservationBody(Function &target, bool c, Module *runtime, Module &peer) {
  if (target.isDeclaration() || target.size() != 1 || target.getInstructionCount() > 96 ||
      target.isVarArg() || !target.getReturnType()->isVoidTy() || target.arg_size() != (c ? 2U : 3U)) return false;
  unsigned addressIndex = c ? 0 : 2, siteIndex = c ? 1 : 0;
  Function *copy = promotedHelper(target);
  bool valid = copy->size() == 1;
  const PtrToIntInst *bits = nullptr;
  unsigned emitted = 0, returns = 0;
  const DataLayout &layout = copy->getParent()->getDataLayout();
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (observerScratch(instruction, layout)) continue;
    if (auto *cast = dyn_cast<PtrToIntInst>(&instruction); !bits && cast &&
        cast->getPointerOperand() == copy->getArg(addressIndex) && cast->getType()->isIntegerTy(64) &&
        layout.getPointerSizeInBits(0) == 64) { bits = cast; continue; }
    if (auto *result = dyn_cast<ReturnInst>(&instruction); result && !result->getReturnValue()) { ++returns; continue; }
    auto *emission = dyn_cast<CallInst>(&instruction);
    if (!emission || emission->hasOperandBundles() || emission->isMustTailCall() || !bits) { valid = false; continue; }
    Function *callee = emission->getCalledFunction();
    if (!callee || emission->getFunctionType() != callee->getFunctionType() ||
        emission->getCallingConv() != callee->getCallingConv()) { valid = false; continue; }
    auto zero = [&](unsigned index) { auto *value = dyn_cast<ConstantInt>(emission->getArgOperand(index)); return value && value->isZero(); };
    auto kind = [&](unsigned index) { auto *value = dyn_cast<ConstantInt>(emission->getArgOperand(index)); return value && value->equalsInt(13); };
    if (c && observerEventDeclaration(callee) && emission->arg_size() == 4 && kind(0) &&
        emission->getArgOperand(1) == copy->getArg(siteIndex) && emission->getArgOperand(2) == bits && zero(3) &&
        !observerConflict(peer, callee->getName(), callee->getFunctionType(), callee->getCallingConv()) &&
        (!runtime || !observerConflict(*runtime, callee->getName(), callee->getFunctionType(), callee->getCallingConv()))) {
      ++emitted;
      continue;
    }
    Function *definition = !c && runtime ? runtime->getFunction(callee->getName()) : nullptr;
    if (!c && callee->isDeclaration() && emission->arg_size() == 5 && definition &&
        definition->getFunctionType() == callee->getFunctionType() && definition->getCallingConv() == callee->getCallingConv() &&
        kind(0) && emission->getArgOperand(1) == copy->getArg(0) && emission->getArgOperand(2) == copy->getArg(1) &&
        emission->getArgOperand(3) == bits && zero(4) && observerRuntimeEmit(*definition, *target.getParent(), peer)) {
      ++emitted;
      continue;
    }
    valid = false;
  }
  valid = valid && bits && emitted == 1 && returns == 1;
  copy->eraseFromParent();
  return valid;
}

// Match the full helper body, not its name, before treating a pointer log as noncapturing
bool heapObserverPointer(CallBase &call, Value *pointer, Module *runtime, Module &peer) {
  Function *target = call.getCalledFunction();
  if (!target || target->isDeclaration() || call.hasOperandBundles() ||
      (!isa<CallInst>(call) && !isa<InvokeInst>(call)) ||
      (isa<CallInst>(call) && cast<CallInst>(call).isMustTailCall()) ||
      target->isVarArg() || call.getFunctionType() != target->getFunctionType() ||
      call.getCallingConv() != target->getCallingConv() || !target->getReturnType()->isVoidTy() ||
      !pointer->getType()->isPointerTy() ||
      pointer->getType()->getPointerAddressSpace() != 0) return false;
  bool c = target->hasLocalLinkage() && target->arg_size() == 2 && call.arg_size() == 2 && call.getArgOperand(0) == pointer;
  bool rust = runtime && target->arg_size() == 3 && call.arg_size() == 3 && call.getArgOperand(2) == pointer &&
    (target->hasLocalLinkage() || (target->hasExternalLinkage() && !target->hasComdat() &&
     !observerConflict(peer, target->getName(), target->getFunctionType(), target->getCallingConv()))) &&
    !observerConflict(*runtime, target->getName(), target->getFunctionType(), target->getCallingConv());
  if (!c && !rust) return false;
  unsigned addressIndex = c ? 0 : 2, siteIndex = c ? 1 : 0;
  for (unsigned index = 0; index < call.arg_size(); ++index) {
    if (index != addressIndex && call.getArgOperand(index) == pointer) return false;
    for (Attribute::AttrKind attribute : {Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
                                         Attribute::Preallocated, Attribute::StructRet})
      if (call.paramHasAttr(index, attribute) || target->hasParamAttribute(index, attribute)) return false;
  }
  auto *site = dyn_cast<GlobalVariable>(getUnderlyingObject(call.getArgOperand(siteIndex)));
  if (!site || !site->isConstant() || (rust && !isa<ConstantInt>(call.getArgOperand(1)))) return false;
  return pointerObservationBody(*target, c, runtime, peer);
}

bool heapTransferModuleSafe(const Module &module) {
  if (!module.alias_empty() || !module.ifunc_empty() || containsRustPthreadAssembly(module) ||
      module.getNamedMetadata("llvm.linker.options") || module.getNamedValue("llvm.global_ctors") ||
      module.getNamedValue("llvm.global_dtors")) return false;
  for (StringRef name : {"witness_event", "witness_function_provider", "witness_glibc_function_matches", "dlopen", "dlmopen", "dlsym", "dlvsym", "dlinfo", "dlclose", "dladdr"}) {
    if (const GlobalValue *value = module.getNamedValue(name)) {
      const auto *function = dyn_cast<Function>(value);
      if (!function || !function->isDeclaration() ||
          (name != "witness_event" && name != "witness_function_provider" && !function->use_empty())) return false;
    }
  }
  return true;
}

std::unique_ptr<Module> heapTransferIR(Module &current, StringRef path, StringRef source) {
  if (path.empty() || !sys::path::is_absolute(path) ||
      sys::path::parent_path(path) != sys::path::parent_path(source)) return nullptr;
  auto contents = MemoryBuffer::getFile(path, /*IsText=*/true);
  if (!contents || (*contents)->getBufferSize() > 8 * 1024 * 1024) return nullptr;
  SMDiagnostic error;
  auto peer = parseIR((*contents)->getMemBufferRef(), error, current.getContext());
  if (!peer || peer->getDataLayoutStr() != current.getDataLayoutStr()) return nullptr;
  const Triple first(current.getTargetTriple()), second(peer->getTargetTriple());
  if (first.getArch() != Triple::x86_64 || second.getArch() != Triple::x86_64 ||
      first.getOS() != Triple::Linux || second.getOS() != Triple::Linux ||
      first.getEnvironment() != Triple::GNU || second.getEnvironment() != Triple::GNU) return nullptr;
  return peer;
}

// Prove unambiguous stack (1) or global (2) non-heap origin without guessing across PHIs or loads
unsigned knownNonHeapOrigin(const Value *pointer) {
  const Value *current = pointer;
  for (unsigned depth = 0; depth < 64 && current; ++depth) {
    if (isa<AllocaInst>(current)) return 1;
    if (isa<GlobalVariable>(current)) return 2;
    if (const auto *gep = dyn_cast<GEPOperator>(current)) {
      current = gep->getPointerOperand();
    } else if (const auto *bitcast = dyn_cast<BitCastOperator>(current)) {
      current = bitcast->getOperand(0);
    } else if (const auto *addrCast = dyn_cast<AddrSpaceCastOperator>(current)) {
      current = addrCast->getPointerOperand();
    } else {
      break;
    }
  }
  return 0;
}

// Track local pointer uses and explicitly proved transfers without guessing from addresses
struct RustHeapWrapper {
  unsigned width;
  unsigned mode;
  unsigned order;
  bool atomic;
  bool isVolatile;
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
    case AtomicOrdering::AcquireRelease: return expected == 3;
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
    if (auto *rmw = dyn_cast<AtomicRMWInst>(instruction); rmw && rmw->getPointerOperand() == pointer &&
        rmw->getValOperand() != pointer) continue;
    if (auto *spill = dyn_cast<StoreInst>(instruction); spill && spill->getValueOperand() == pointer &&
        isDeadStackSpill(*spill)) continue;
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
        if (access.mode != 0 || load->getPointerOperand() != pointer || load->isVolatile() != access.isVolatile ||
            load->isAtomic() != access.atomic || !load->getType()->isIntegerTy(access.width * 8)) valid = false;
      } else if (auto *store = dyn_cast<StoreInst>(&instruction)) {
        if (isa<AllocaInst>(getUnderlyingObject(store->getPointerOperand())) && !store->isVolatile() && !store->isAtomic()) continue;
        if (access.mode != 1 || store->getPointerOperand() != pointer || store->isVolatile() != access.isVolatile ||
            store->isAtomic() != access.atomic || !store->getValueOperand()->getType()->isIntegerTy(access.width * 8)) valid = false;
      } else if (auto *rmw = dyn_cast<AtomicRMWInst>(&instruction)) {
        if (access.mode != 2 || rmw->getPointerOperand() != pointer || rmw->isVolatile() != access.isVolatile ||
            !access.atomic || !rmw->getValOperand()->getType()->isIntegerTy(access.width * 8)) valid = false;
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
  const Instruction *operation = nullptr;
  ReturnInst *returned = nullptr;
  if (copy->size() != 1) valid = false;
  for (BasicBlock &block : *copy) for (Instruction &instruction : block) {
    if (isa<DbgInfoIntrinsic>(instruction)) continue;
    if (auto *load = dyn_cast<LoadInst>(&instruction)) {
      if (operation || access.mode != 0 || load->getPointerOperand() != copy->getArg(0) ||
          load->isVolatile() != access.isVolatile || load->isAtomic() != access.atomic ||
          !load->getType()->isIntegerTy(access.width * 8) || load->getAlign().value() > access.width ||
          (access.atomic && !wrapperOrdering(load->getOrdering(), access.order))) valid = false;
      operation = load;
    } else if (auto *store = dyn_cast<StoreInst>(&instruction)) {
      if (operation || access.mode != 1 || store->getPointerOperand() != copy->getArg(0) ||
          store->isVolatile() != access.isVolatile || store->isAtomic() != access.atomic ||
          store->getValueOperand() != copy->getArg(1) || store->getAlign().value() > access.width ||
          (access.atomic && !wrapperOrdering(store->getOrdering(), access.order))) valid = false;
      operation = store;
    } else if (auto *rmw = dyn_cast<AtomicRMWInst>(&instruction)) {
      if (operation || access.mode != 2 || rmw->getPointerOperand() != copy->getArg(0) ||
          rmw->isVolatile() != access.isVolatile || !access.atomic ||
          rmw->getValOperand() != copy->getArg(1) || !rmw->getValOperand()->getType()->isIntegerTy(access.width * 8) ||
          rmw->getAlign().value() > access.width ||
          !wrapperOrdering(rmw->getOrdering(), access.order)) valid = false;
      operation = rmw;
    } else if (auto *ret = dyn_cast<ReturnInst>(&instruction)) {
      if (returned) valid = false;
      returned = ret;
    } else valid = false;
  }
  valid = valid && operation && returned && (access.mode == 1 ? returned->getReturnValue() == nullptr :
                                                returned->getReturnValue() == operation);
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
  bool isVolatile = false;
  RustHeapWrapper access{};
  if (rustPtrAccessCall(call, address, value, kind, isVolatile)) {
    access.mode = kind == 4 ? 0 : 1;
    access.isVolatile = isVolatile;
  } else {
    StringRef method;
    bool boolean = false, pointer = false, supported = false;
    if (!rustAtomicMethod(call, method, boolean, pointer, supported) || !supported || boolean || pointer) return std::nullopt;
    const bool isRmw = method == "swap" || method == "fetch_add" || method == "fetch_sub" ||
        method == "fetch_and" || method == "fetch_or" || method == "fetch_xor" ||
        method == "fetch_nand" || method == "fetch_max" || method == "fetch_min";
    if (method != "load" && method != "store" && !isRmw) return std::nullopt;
    access.mode = method == "load" ? 0 : method == "store" ? 1 : 2;
    if (call.arg_size() != (access.mode == 0 ? 2U : 3U)) return std::nullopt;
    address = call.getArgOperand(0);
    value = access.mode == 0 ? static_cast<Value *>(&call) : call.getArgOperand(1);
    const int order = rustOrder(call.getArgOperand(call.arg_size() - 1));
    if (order < 0 || (access.mode == 0 && (order == 2 || order == 3)) ||
        (access.mode == 1 && (order == 1 || order == 3))) return std::nullopt;
    access.order = static_cast<unsigned>(order);
    access.atomic = true;
    access.isVolatile = false;
  }
  if (!address || !address->getType()->isPointerTy() || address->getType()->getPointerAddressSpace() != 0 ||
      call.arg_empty() || call.getArgOperand(0) != address || !value || !value->getType()->isIntegerTy()) return std::nullopt;
  const unsigned bits = value->getType()->getIntegerBitWidth();
  if (bits != 8 && bits != 16 && bits != 32 && bits != 64) return std::nullopt;
  access.width = bits / 8;
  const unsigned key = bits | (access.mode << 8) | (static_cast<unsigned>(access.atomic) << 10) |
    (static_cast<unsigned>(access.isVolatile) << 11) | (access.order << 12);
  const auto id = std::make_pair(target, key);
  auto found = cache.proofs.find(id);
  if (found == cache.proofs.end()) {
    if (cache.proofs.size() >= 128 || cache.work >= siteLimit * 16) return std::nullopt;
    found = cache.proofs.insert({id, rustWrapperLowering(call, access, cache.work)}).first;
  }
  return found->second ? std::optional<RustHeapWrapper>(access) : std::nullopt;
}

// Verify a Rust UB precondition helper (e.g. read_volatile::precondition_check) only inspects
// the pointer address (null/alignment) and never reads, writes, or escapes the pointer
bool rustPreconditionBody(Function &target, SmallPtrSetImpl<Function *> &active, unsigned &work, unsigned depth = 0) {
  const bool trustedLinkage = target.hasLocalLinkage() ||
    (target.isDefinitionExact() && !target.hasComdat() && target.getName().starts_with("_R"));
  if (depth > 4 || !active.insert(&target).second || !trustedLinkage || target.isDeclaration() ||
      target.isVarArg() || target.arg_empty() || !target.getArg(0)->getType()->isPointerTy() ||
      target.hasFnAttribute(Attribute::ReturnsTwice) || target.size() > 32 || target.getInstructionCount() > 512)
    return false;
  Function *copy = promotedHelper(target);
  bool valid = true;
  Value *pointer = copy->getArg(0);
  for (User *user : pointer->users()) {
    auto *instruction = dyn_cast<Instruction>(user);
    if (!instruction) { valid = false; break; }
    if (auto *cast = dyn_cast<PtrToIntInst>(instruction); cast && wrapperAddressTest(*cast)) continue;
    if (auto *comparison = dyn_cast<ICmpInst>(instruction); comparison && nullComparison(*comparison, pointer)) continue;
    if (auto *call = dyn_cast<CallBase>(instruction); call && !call->arg_empty() && call->getArgOperand(0) == pointer &&
        llvm::count(call->args(), pointer) == 1) continue;
    if (auto *store = dyn_cast<StoreInst>(instruction); store && store->getValueOperand() == pointer &&
        isa<AllocaInst>(getUnderlyingObject(store->getPointerOperand())) && !store->isVolatile() && !store->isAtomic()) continue;
    if (!isa<DbgInfoIntrinsic>(instruction)) { valid = false; break; }
  }
  for (BasicBlock &block : *copy) {
    if (block.hasAddressTaken()) valid = false;
    for (Instruction &instruction : block) {
      if (++work > siteLimit * 16) { valid = false; break; }
      if (auto *load = dyn_cast<LoadInst>(&instruction)) {
        if (!isa<AllocaInst>(getUnderlyingObject(load->getPointerOperand())) || load->isVolatile() || load->isAtomic())
          valid = false;
      } else if (auto *store = dyn_cast<StoreInst>(&instruction)) {
        if (!isa<AllocaInst>(getUnderlyingObject(store->getPointerOperand())) || store->isVolatile() || store->isAtomic())
          valid = false;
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
              !rustPreconditionBody(*callee, active, work, depth + 1)) valid = false;
        } else if (!call->doesNotReturn()) {
          valid = false;
        }
      } else if (instruction.mayReadOrWriteMemory() || isa<IndirectBrInst>(instruction)) {
        valid = false;
      }
    }
    if (!valid) break;
  }
  copy->eraseFromParent();
  active.erase(&target);
  return valid;
}

bool rustPreconditionCheck(CallBase &call, Value *pointer, unsigned &work) {
  Function *target = call.getCalledFunction();
  if (!target || !call.getType()->isVoidTy() || call.arg_empty() || call.getArgOperand(0) != pointer ||
      llvm::count(call.args(), pointer) != 1 || call.hasOperandBundles() ||
      call.getFunctionType() != target->getFunctionType() || call.getCallingConv() != target->getCallingConv() ||
      call.hasFnAttr(Attribute::ReturnsTwice) || (isa<CallInst>(call) && cast<CallInst>(call).isMustTailCall()))
    return false;
  // Restrict to Rust standard library precondition helpers so C user functions are never skipped
  const DISubprogram *subprogram = target->getSubprogram();
  const DIFile *file = subprogram ? subprogram->getFile() : nullptr;
  if (!file) return false;
  std::string filename = file->getFilename().str();
  if (!filename.empty() && filename.front() != '/') filename = (file->getDirectory() + "/" + filename).str();
  if (!StringRef(filename).contains("/library/core/src/")) return false;
  SmallPtrSet<Function *, 8> active;
  return rustPreconditionBody(*target, active, work);
}
