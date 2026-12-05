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
bool pureNullCheck(CallBase *call, Value *pointer) {
  Function *target = call ? call->getCalledFunction() : nullptr;
  if (!target || (!isa<CallInst>(call) && !isa<InvokeInst>(call)) || call->hasOperandBundles() ||
      target->isDeclaration() || !target->hasLocalLinkage() ||
      call->arg_size() != 1 || call->getArgOperand(0) != pointer || !call->getType()->isIntegerTy(1) ||
      target->arg_size() != 1 || !target->getArg(0)->getType()->isPointerTy() ||
      target->size() != 1 || target->getInstructionCount() > 64) return false;
  Function *copy = promotedHelper(*target);
  bool valid = copy->size() == 1;
  Value *argument = copy->getArg(0);
  Value *address = argument;
  ICmpInst *comparison = nullptr;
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

// An unchanged pointer returned by a local helper retains its allocation origin
bool pureIdentityReturn(CallBase *call, Value *pointer) {
  Function *target = call ? call->getCalledFunction() : nullptr;
  if (!target || !isa<CallInst>(call) || call->hasOperandBundles() || target->isDeclaration() ||
      !target->hasLocalLinkage() || call->arg_size() != 1 || call->getArgOperand(0) != pointer ||
      !call->getType()->isPointerTy() || target->arg_size() != 1 ||
      !target->getArg(0)->getType()->isPointerTy() || target->size() != 1 ||
      target->getInstructionCount() > 64) return false;
  Function *copy = promotedHelper(*target);
  bool valid = true;
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (scopeScaffolding(instruction)) continue;
    if (auto *ret = dyn_cast<ReturnInst>(&instruction); ret && ret->getReturnValue() == copy->getArg(0)) continue;
    valid = false;
  }
  copy->eraseFromParent();
  return valid;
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
static bool observerConflict(Module &module, StringRef name, FunctionType *type, CallingConv::ID cc) {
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
  CallInst *site = nullptr;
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
  PtrToIntInst *bits = nullptr;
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
