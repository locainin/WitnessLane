unsigned orderCode(AtomicOrdering order) {
  switch (order) {
    case AtomicOrdering::Monotonic: return 0;
    case AtomicOrdering::Acquire: return 1;
    case AtomicOrdering::Release: return 2;
    case AtomicOrdering::AcquireRelease: return 3;
    case AtomicOrdering::SequentiallyConsistent: return 4;
    default: llvm_unreachable("Unsupported atomic ordering");
  }
}

StringRef orderName(unsigned order) {
  switch (order) {
    case 0: return "monotonic";
    case 1: return "acquire";
    case 2: return "release";
    case 3: return "acq_rel";
    case 4: return "seq_cst";
    default: llvm_unreachable("Unsupported atomic ordering");
  }
}

// Keep the recorder codes aligned with LLVM's scalar integer predicates
unsigned comparisonCode(ICmpInst::Predicate predicate) {
  switch (predicate) {
    case ICmpInst::ICMP_EQ: return 0;
    case ICmpInst::ICMP_NE: return 1;
    case ICmpInst::ICMP_ULT: return 2;
    case ICmpInst::ICMP_ULE: return 3;
    case ICmpInst::ICMP_UGT: return 4;
    case ICmpInst::ICMP_UGE: return 5;
    case ICmpInst::ICMP_SLT: return 6;
    case ICmpInst::ICMP_SLE: return 7;
    case ICmpInst::ICMP_SGT: return 8;
    case ICmpInst::ICMP_SGE: return 9;
    default: llvm_unreachable("Unsupported integer comparison");
  }
}

// A stored comparison has a visible scalar result in the authored program
bool storedComparison(ICmpInst &comparison) {
  for (User *user : comparison.users()) {
    if (isa<StoreInst>(user)) return true;
    auto *extension = dyn_cast<ZExtInst>(user);
    if (!extension) continue;
    for (User *consumer : extension->users()) if (isa<StoreInst>(consumer)) return true;
  }
  return false;
}

bool rustAtomicSource(const DIFile *file) {
  if (!file) return false;
  std::string filename = file->getFilename().str();
  if (!filename.empty() && filename.front() != '/') filename = (file->getDirectory() + "/" + filename).str();
  return StringRef(filename).ends_with("/library/core/src/sync/atomic.rs");
}

// Recognize the pinned standard-library atomic methods by debug origin and type
bool rustAtomicMethod(CallBase &call, StringRef &method, bool &boolean, bool &pointer, bool &supported) {
  Function *target = call.getCalledFunction();
  DISubprogram *subprogram = target ? target->getSubprogram() : nullptr;
  const auto *scope = subprogram ? dyn_cast_or_null<DICompositeType>(subprogram->getScope()) : nullptr;
  const DIFile *file = subprogram ? subprogram->getFile() : nullptr;
  if (!scope || !file) return false;
  StringRef name = scope->getName();
  if (!name.starts_with("Atomic<") || !name.ends_with(">")) return false;
  boolean = name == "Atomic<bool>";
  pointer = name.starts_with("Atomic<*mut ") && name.ends_with(">");
  supported = boolean || pointer || name == "Atomic<u8>" || name == "Atomic<u16>" ||
      name == "Atomic<u32>" || name == "Atomic<u64>" || name == "Atomic<usize>" ||
      name == "Atomic<i8>" || name == "Atomic<i16>" || name == "Atomic<i32>" ||
      name == "Atomic<i64>" || name == "Atomic<isize>";
  if (!rustAtomicSource(file)) return false;
  method = subprogram->getName().split('<').first;
  return true;
}

// A resolved fence needs ordering support even when its body stays in core
bool rustFenceCall(CallBase &call) {
  Function *target = call.getCalledFunction();
  const DISubprogram *subprogram = target ? target->getSubprogram() : nullptr;
  const auto *atomic = subprogram ? dyn_cast_or_null<DINamespace>(subprogram->getScope()) : nullptr;
  const auto *sync = atomic ? dyn_cast_or_null<DINamespace>(atomic->getScope()) : nullptr;
  const auto *core = sync ? dyn_cast_or_null<DINamespace>(sync->getScope()) : nullptr;
  return subprogram && atomic && sync && core && atomic->getName() == "atomic" && sync->getName() == "sync" &&
    core->getName() == "core" && rustAtomicSource(subprogram->getFile()) &&
    (subprogram->getName() == "fence" || subprogram->getName() == "compiler_fence");
}

// Pointer and float bits are observations only and do not carry allocation provenance
unsigned atomicValueBits(const DataLayout &layout, Type *type, bool boolean = false) {
  if (type->isPointerTy()) return layout.isNonIntegralPointerType(type) ? 0 : layout.getPointerTypeSizeInBits(type);
  if (type->isFloatTy()) return 32;
  if (type->isDoubleTy()) return 64;
  if (!type->isIntegerTy()) return 0;
  unsigned bits = type->getIntegerBitWidth();
  return boolean && bits == 1 ? 8 : bits;
}

Value *atomicValue(IRBuilder<> &builder, Value *value, Type *wide) {
  auto *stable = builder.CreateFreeze(value);
  if (stable->getType()->isPointerTy()) return builder.CreatePtrToInt(stable, wide);
  if (stable->getType()->isFloatTy()) {
    return builder.CreateZExt(builder.CreateBitCast(stable, Type::getInt32Ty(builder.getContext())), wide);
  }
  if (stable->getType()->isDoubleTy()) {
    return builder.CreateBitCast(stable, wide);
  }
  return builder.CreateZExtOrTrunc(stable, wide);
}

int rustOrder(Value *value) {
  auto *constant = dyn_cast<ConstantInt>(value);
  if (!constant) return -1;
  switch (constant->getZExtValue()) {
    case 0: return 0;
    case 1: return 2;
    case 2: return 1;
    case 3: return 3;
    case 4: return 4;
    default: return -1;
  }
}

// A source-located call to a pinned Rust core::ptr wrapper preserves its operand or result
bool rustPtrAccessCall(CallBase &call, Value *&address, Value *&value, unsigned &kind, bool &isVolatile) {
  Function *target = call.getCalledFunction();
  DISubprogram *subprogram = target ? target->getSubprogram() : nullptr;
  const DIFile *file = subprogram ? subprogram->getFile() : nullptr;
  if (!subprogram || !file) return false;
  const auto *scope = dyn_cast_or_null<DINamespace>(subprogram->getScope());
  const auto *parent = scope ? dyn_cast_or_null<DINamespace>(scope->getScope()) : nullptr;
  bool validScope = scope && scope->getName() == "ptr" && parent && parent->getName() == "core";
  if (!validScope && parent && (parent->getName() == "const_ptr" || parent->getName() == "mut_ptr")) {
    const auto *grandparent = dyn_cast_or_null<DINamespace>(parent->getScope());
    const auto *great = grandparent ? dyn_cast_or_null<DINamespace>(grandparent->getScope()) : nullptr;
    validScope = grandparent && grandparent->getName() == "ptr" && great && great->getName() == "core";
  }
  if (!validScope) return false;
  std::string filename = file->getFilename().str();
  if (!filename.empty() && filename.front() != '/') filename = (file->getDirectory() + "/" + filename).str();
  const StringRef path(filename);
  if (!path.ends_with("/library/core/src/ptr/mod.rs") &&
      !path.ends_with("/library/core/src/ptr/const_ptr.rs") &&
      !path.ends_with("/library/core/src/ptr/mut_ptr.rs")) return false;
  StringRef name = subprogram->getName();
  const bool volRead = name.starts_with("read_volatile<") && name.ends_with(">");
  const bool volWrite = name.starts_with("write_volatile<") && name.ends_with(">");
  const bool plainRead = name.starts_with("read<") && name.ends_with(">");
  const bool plainWrite = name.starts_with("write<") && name.ends_with(">");
  if ((volRead || plainRead) && call.arg_size() >= 1 && call.getType()->isIntegerTy()) {
    address = call.getArgOperand(0);
    value = &call;
    kind = 4;
    isVolatile = volRead;
  } else if ((volWrite || plainWrite) && call.arg_size() >= 2 &&
             call.getType()->isVoidTy() && call.getArgOperand(1)->getType()->isIntegerTy()) {
    address = call.getArgOperand(0);
    value = call.getArgOperand(1);
    kind = 5;
    isVolatile = volWrite;
  } else return false;
  return address->getType()->isPointerTy();
}

bool rustVolatileCall(CallBase &call, Value *&address, Value *&value, unsigned &kind) {
  bool isVolatile = false;
  return rustPtrAccessCall(call, address, value, kind, isVolatile) && isVolatile;
}

// Only a defined, local global with a constant in-range offset has a stable lifetime

StringRef pthreadMutexOperation(const Function *target) {
  if (!target || !target->isDeclaration()) return "";
  StringRef name = target->getName();
  return name == "pthread_mutex_init" || name == "pthread_mutex_lock" || name == "pthread_mutex_trylock" ||
         name == "pthread_mutex_unlock" || name == "pthread_mutex_destroy" ? name : "";
}

StringRef pthreadBarrierOperation(const Function *target) {
  if (!target || !target->isDeclaration()) return "";
  StringRef name = target->getName();
  return name == "pthread_barrier_init" || name == "pthread_barrier_wait" ||
         name == "pthread_barrier_destroy" ? name : "";
}

struct PthreadTarget {
  Function *function;
  bool resolved;
};

PthreadTarget pthreadTarget(CallBase &call, std::unique_ptr<DominatorTree> &dominators, unsigned &work) {
  Value *callee = call.getCalledOperand()->stripPointerCastsAndAliases();
  if (auto *direct = dyn_cast<Function>(callee)) return {direct, true};
  auto *load = dyn_cast<LoadInst>(callee);
  auto *slot = load ? dyn_cast<AllocaInst>(load->getPointerOperand()) : nullptr;
  if (!slot || !load->getType()->isPointerTy()) return {nullptr, false};
  const auto &layout = call.getModule()->getDataLayout();
  auto size = slot->getAllocationSize(layout);
  if (!size || size->isScalable() || size->getFixedValue() != layout.getPointerTypeSize(load->getType())) return {nullptr, false};
  Function *candidate = nullptr;
  StoreInst *binding = nullptr;
  bool local = load->isSimple();
  // A private pointer slot is exact only when one direct binding dominates the load
  for (User *user : slot->users()) {
    if (!work) return {candidate, false};
    --work;
    if (auto *store = dyn_cast<StoreInst>(user); store && store->getPointerOperand() == slot) {
      auto *target = dyn_cast<Function>(store->getValueOperand()->stripPointerCastsAndAliases());
      if (!pthreadMutexOperation(target).empty() || !pthreadBarrierOperation(target).empty()) candidate = target;
      local &= !binding && store->isSimple();
      binding = store;
    } else if (auto *read = dyn_cast<LoadInst>(user); !read || read->getPointerOperand() != slot) local = false;
  }
  if (!candidate || !local) return {candidate, false};
  if (!dominators) dominators = std::make_unique<DominatorTree>(*call.getFunction());
  return {candidate, dominators->dominates(binding, load)};
}

bool pthreadPointerArgClean(const CallBase &call, unsigned index) {
  auto *pointer = dyn_cast<PointerType>(call.getArgOperand(index)->getType());
  if (!pointer || pointer->getAddressSpace() != 0) return false;
  for (Attribute::AttrKind attr : {Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
      Attribute::StructRet, Attribute::Preallocated, Attribute::SwiftError, Attribute::InReg, Attribute::Nest}) {
    if (call.paramHasAttr(index, attr)) return false;
  }
  return true;
}

bool supportedPthreadCall(const CallBase &call, const Function &target, StringRef name) {
  if (const auto *direct = dyn_cast<CallInst>(&call); direct && direct->isMustTailCall()) return false;
  if ((!isa<CallInst>(call) && !isa<InvokeInst>(call)) || call.hasOperandBundles() ||
      call.getCallingConv() != CallingConv::C || target.getCallingConv() != CallingConv::C ||
      call.getFunctionType()->isVarArg() || call.getFunctionType() != target.getFunctionType() ||
      !call.getType()->isIntegerTy(32) ||
      call.arg_size() != (name == "pthread_mutex_init" || name == "pthread_once" ? 2U : 1U)) return false;
  for (unsigned index = 0; index < call.arg_size(); ++index)
    if (!pthreadPointerArgClean(call, index)) return false;
  return true;
}

bool supportedPthreadBarrierCall(const CallBase &call, const Function &target, StringRef name) {
  const unsigned pointerArguments = name == "pthread_barrier_init" ? 2U : 1U;
  if (const auto *direct = dyn_cast<CallInst>(&call); direct && direct->isMustTailCall()) return false;
  if ((!isa<CallInst>(call) && !isa<InvokeInst>(call)) || call.hasOperandBundles() ||
      call.getCallingConv() != CallingConv::C || target.getCallingConv() != CallingConv::C ||
      call.getFunctionType()->isVarArg() || call.getFunctionType() != target.getFunctionType() ||
      !call.getType()->isIntegerTy(32) || call.arg_size() != (pointerArguments == 2 ? 3U : 1U) ||
      (pointerArguments == 2 && !call.getArgOperand(2)->getType()->isIntegerTy(32))) return false;
  for (unsigned index = 0; index < pointerArguments; ++index)
    if (!pthreadPointerArgClean(call, index)) return false;
  return true;
}

void observePthreadCall(CallBase &call, Module &module, StringRef operation, StringRef site,
    bool closed = false, bool rustCustodyInit = false, bool closedDynamic = false, bool popSiteArg = true) {
  IRBuilder<> builder(&call);
  SmallVector<Value *, 3> arguments(call.args());
  if (closed && popSiteArg) arguments.pop_back();
  arguments.push_back(builder.CreateGlobalString(site));
  SmallVector<Type *, 3> types;
  for (Value *arg : arguments) types.push_back(arg->getType());
  auto *signature = FunctionType::get(call.getType(), types, false);
  const StringRef suffix = closedDynamic ? "_closed_dynamic" : closed ? "_closed" : rustCustodyInit ? "_rust_custody" : "";
  auto wrapper = module.getOrInsertFunction(("__witnesslane_compiled_" + operation + suffix).str(), signature);
  // Reuse the computed operands and keep the original unwind destinations
  CallBase *replacement;
  if (auto *invoke = dyn_cast<InvokeInst>(&call)) {
    replacement = builder.CreateInvoke(wrapper, invoke->getNormalDest(), invoke->getUnwindDest(), arguments);
  } else replacement = builder.CreateCall(wrapper, arguments);
  replacement->setDebugLoc(call.getDebugLoc());
  replacement->takeName(&call);
  call.replaceAllUsesWith(replacement);
  call.eraseFromParent();
}

bool checkedZeroBefore(const CallBase &call, const Instruction &target,
                       const DominatorTree &dominators, unsigned &work);

// Single canonical mapping from C witness_mutex_* source wrapper names (or macro-expanded pthread_mutex_*) to pthread operations
StringRef closedMutexWrapperOp(StringRef name, bool *isDynamicOut = nullptr, bool *isRawOut = nullptr) {
  if (isDynamicOut) *isDynamicOut = false;
  if (isRawOut) *isRawOut = false;
  if (name == "witness_mutex_init") return "pthread_mutex_init";
  if (name == "witness_mutex_destroy") return "pthread_mutex_destroy";
  if (name == "witness_mutex_lock_default") return "pthread_mutex_lock";
  if (name == "witness_mutex_trylock_default") return "pthread_mutex_trylock";
  if (name == "witness_mutex_unlock_default") return "pthread_mutex_unlock";
  if (name == "witness_mutex_lock") { if (isDynamicOut) *isDynamicOut = true; return "pthread_mutex_lock"; }
  if (name == "witness_mutex_trylock") { if (isDynamicOut) *isDynamicOut = true; return "pthread_mutex_trylock"; }
  if (name == "witness_mutex_unlock") { if (isDynamicOut) *isDynamicOut = true; return "pthread_mutex_unlock"; }
  if (name == "pthread_mutex_init" || name == "pthread_mutex_destroy" ||
      name == "pthread_mutex_lock" || name == "pthread_mutex_trylock" || name == "pthread_mutex_unlock") {
    if (isRawOut) *isRawOut = true;
    return name;
  }
  return "";
}

bool closedGlobalLinkage(const GlobalVariable *global, const Module *peer) {
  if (!global || global->isDeclaration()) return false;
  if (global->hasLocalLinkage()) return true;
  return global->hasExternalLinkage() && (!peer || !peer->getNamedValue(global->getName()));
}

bool closedMutexElementGep(const Value *candidate, const GlobalVariable *arrayGlobal,
                           const DataLayout &layout, uint64_t minElementSize = 40) {
  const auto *gep = dyn_cast<GEPOperator>(candidate);
  auto *arrayTy = dyn_cast<ArrayType>(arrayGlobal->getValueType());
  if (!gep || !arrayTy || gep->getPointerOperand() != arrayGlobal) return false;
  const TypeSize elemSize = layout.getTypeAllocSize(arrayTy->getElementType());
  if (elemSize.isScalable() || elemSize.getFixedValue() < minElementSize) return false;
  if (gep->getNumIndices() == 2 && gep->getSourceElementType() == arrayTy) {
    const auto *zero = dyn_cast<ConstantInt>(gep->getOperand(1));
    return zero && zero->isZero();
  }
  if (gep->getNumIndices() == 1 && gep->getSourceElementType() == arrayTy->getElementType()) {
    return true;
  }
  if (gep->getNumIndices() == 1 && gep->getSourceElementType()->isIntegerTy(8)) {
    const auto *offset = dyn_cast<ConstantInt>(gep->getOperand(1));
    const TypeSize totalSize = layout.getTypeAllocSize(arrayTy);
    if (!offset || offset->isNegative() || totalSize.isScalable()) return false;
    const uint64_t off = offset->getZExtValue();
    const uint64_t step = elemSize.getFixedValue();
    return step >= minElementSize && off < totalSize.getFixedValue() && (off % step) == 0;
  }
  return false;
}

// Verify that a peer function uses its parameter only in declared lock/trylock/unlock calls (or nested local helpers)
bool closedMutexPeerUseOnly(const Function &callee, unsigned argIndex, unsigned &work,
                            SmallVectorImpl<const CallBase *> *callsOut = nullptr, unsigned depth = 0) {
  if (depth >= 4 || callee.isDeclaration() || argIndex >= callee.arg_size() || callee.hasFnAttribute(Attribute::Naked)) return false;
  const Argument *param = callee.getArg(argIndex);
  if (!param->getType()->isPointerTy()) return false;
  SmallVector<const Value *, 16> pending{param};
  SmallPtrSet<const Value *, 32> seen;
  while (!pending.empty()) {
    const Value *val = pending.pop_back_val();
    if (!seen.insert(val).second) continue;
    if (seen.size() > 256) return false;
    for (const User *u : val->users()) {
      if (!work) return false;
      --work;
      if (isa<DbgInfoIntrinsic>(u)) continue;
      if (const auto *bc = dyn_cast<BitCastInst>(u); bc && bc->getOperand(0) == val) { pending.push_back(bc); continue; }
      if (const auto *fr = dyn_cast<FreezeInst>(u); fr && fr->getOperand(0) == val) { pending.push_back(fr); continue; }
      if (const auto *st = dyn_cast<StoreInst>(u); st && st->isSimple() && st->getValueOperand() == val) {
        // Track a simple private stack slot that stores only this parameter
        const auto *slot = dyn_cast<AllocaInst>(st->getPointerOperand());
        if (!slot || slot->getFunction() != &callee) return false;
        for (const User *su : slot->users()) {
          if (!work) return false;
          --work;
          if (su == st || isa<DbgInfoIntrinsic>(su)) continue;
          if (const auto *ld = dyn_cast<LoadInst>(su); ld && ld->isSimple() && ld->getPointerOperand() == slot) {
            pending.push_back(ld);
            continue;
          }
          if (const auto *lt = dyn_cast<CallBase>(su)) {
            const Function *lf = lt->getCalledFunction();
            if (lf && lf->isIntrinsic() &&
                (lf->getIntrinsicID() == Intrinsic::lifetime_start || lf->getIntrinsicID() == Intrinsic::lifetime_end))
              continue;
          }
          return false;
        }
        continue;
      }
      if (const auto *call = dyn_cast<CallBase>(u); call && !call->hasOperandBundles()) {
        const Function *target = call->getCalledFunction();
        const StringRef targetName = target ? target->getName() : "";
        if (call->arg_size() == 1 && call->getArgOperand(0) == val && target && target->isDeclaration() &&
            (targetName == "pthread_mutex_lock" || targetName == "pthread_mutex_trylock" ||
             targetName == "pthread_mutex_unlock") &&
            supportedPthreadCall(*call, *target, targetName)) {
          if (callsOut) callsOut->push_back(call);
          continue;
        }
        if (target && !target->isDeclaration() && target != &callee &&
            (target->hasLocalLinkage() || targetName.starts_with("_R"))) {
          bool matched = false;
          bool ok = true;
          for (unsigned i = 0; i < call->arg_size(); ++i) {
            if (call->getArgOperand(i) != val) continue;
            matched = true;
            if (!closedMutexPeerUseOnly(*target, i, work, callsOut, depth + 1)) { ok = false; break; }
          }
          if (matched && ok) continue;
        }
      }
      return false;
    }
  }
  return true;
}

// Verify that a local C helper uses its parameter only in observed mutex calls (or nested verified local helpers)
bool closedMutexLocalHelperUseOnly(const Function &callee, unsigned argIndex, unsigned &work,
                                   SmallVectorImpl<const CallBase *> *callsOut = nullptr,
                                   const Module *peer = nullptr, unsigned depth = 0) {
  if (depth >= 4 || callee.isDeclaration() || !callee.hasLocalLinkage() ||
      argIndex >= callee.arg_size() || callee.hasFnAttribute(Attribute::Naked)) return false;
  const Argument *param = callee.getArg(argIndex);
  if (!param->getType()->isPointerTy()) return false;
  SmallVector<const Value *, 16> pending{param};
  SmallPtrSet<const Value *, 32> seen;
  while (!pending.empty()) {
    const Value *val = pending.pop_back_val();
    if (!seen.insert(val).second) continue;
    if (seen.size() > 256) return false;
    for (const User *u : val->users()) {
      if (!work) return false;
      --work;
      if (isa<DbgInfoIntrinsic>(u)) continue;
      if (const auto *bc = dyn_cast<BitCastInst>(u); bc && bc->getOperand(0) == val) { pending.push_back(bc); continue; }
      if (const auto *fr = dyn_cast<FreezeInst>(u); fr && fr->getOperand(0) == val) { pending.push_back(fr); continue; }
      if (const auto *st = dyn_cast<StoreInst>(u); st && st->isSimple() && st->getValueOperand() == val) {
        const auto *slot = dyn_cast<AllocaInst>(st->getPointerOperand());
        if (!slot || slot->getFunction() != &callee) return false;
        for (const User *su : slot->users()) {
          if (!work) return false;
          --work;
          if (su == st || isa<DbgInfoIntrinsic>(su)) continue;
          if (const auto *ld = dyn_cast<LoadInst>(su); ld && ld->isSimple() && ld->getPointerOperand() == slot) {
            pending.push_back(ld);
            continue;
          }
          if (const auto *lt = dyn_cast<CallBase>(su)) {
            const Function *lf = lt->getCalledFunction();
            if (lf && lf->isIntrinsic() &&
                (lf->getIntrinsicID() == Intrinsic::lifetime_start || lf->getIntrinsicID() == Intrinsic::lifetime_end))
              continue;
          }
          return false;
        }
        continue;
      }
      if (const auto *call = dyn_cast<CallBase>(u); call && !call->hasOperandBundles() && !call->arg_empty()) {
        const Function *target = call->getCalledFunction();
        if (!target) return false;
        bool isRaw = false;
        const StringRef op = closedMutexWrapperOp(target->getName(), nullptr, &isRaw);
        const bool initUse = op == "pthread_mutex_init";
        const unsigned expectedArgs = isRaw ? (initUse ? 2U : 1U) : (initUse ? 3U : 2U);
        if (!op.empty() && call->getArgOperand(0) == val && call->arg_size() == expectedArgs) {
          bool duplicate = false;
          for (unsigned i = 1; i < call->arg_size(); ++i)
            if (call->getArgOperand(i) == val) duplicate = true;
          if (!duplicate && (!isRaw || supportedPthreadCall(*call, *target, op))) {
            if (callsOut) callsOut->push_back(call);
            continue;
          }
        }
        if (!target->isDeclaration() && target->hasLocalLinkage() && target != &callee) {
          bool matched = false;
          bool ok = true;
          for (unsigned i = 0; i < call->arg_size(); ++i) {
            if (call->getArgOperand(i) != val) continue;
            matched = true;
            if (!closedMutexLocalHelperUseOnly(*target, i, work, callsOut, peer, depth + 1)) { ok = false; break; }
          }
          if (matched && ok) continue;
        }
      }
      return false;
    }
  }
  return true;
}

bool closedMutexObservedCall(const User *user, const Value *operand, const Module *peer = nullptr, unsigned *work = nullptr) {
  const auto *operation = dyn_cast<CallBase>(user);
  if (!operation || operation->hasOperandBundles() || operation->arg_empty()) return false;
  const Function *callee = operation->getCalledFunction();
  if (!callee) return false;
  if (operation->getArgOperand(0) == operand) {
    bool duplicate = false;
    for (unsigned index = 1; index < operation->arg_size(); ++index)
      if (operation->getArgOperand(index) == operand) duplicate = true;
    if (!duplicate) {
      bool isRaw = false;
      const StringRef op = closedMutexWrapperOp(callee->getName(), nullptr, &isRaw);
      const bool initUse = op == "pthread_mutex_init";
      const unsigned expectedArgs = isRaw ? (initUse ? 2U : 1U) : (initUse ? 3U : 2U);
      if (!op.empty() && operation->arg_size() == expectedArgs &&
          (!isRaw || supportedPthreadCall(*operation, *callee, op)))
        return true;
    }
  }
  // Allow passing a closed C mutex pointer to a verified local C helper function
  if (work && !callee->isDeclaration() && callee->hasLocalLinkage()) {
    bool matchedAny = false;
    for (unsigned index = 0; index < operation->arg_size(); ++index) {
      if (operation->getArgOperand(index) != operand) continue;
      matchedAny = true;
      if (!closedMutexLocalHelperUseOnly(*callee, index, *work, nullptr, peer)) return false;
    }
    return matchedAny;
  }
  // Allow passing a C mutex pointer to a verified peer function that only locks/trylocks/unlocks it
  if (peer && work && callee->isDeclaration()) {
    const Function *peerFn = peer->getFunction(callee->getName());
    if (!peerFn || peerFn->isDeclaration() || !peerFn->hasExternalLinkage() ||
        peerFn->getFunctionType() != operation->getFunctionType() ||
        !sameLinuxCallConv(operation->getCallingConv(), peerFn->getCallingConv()))
      return false;
    bool matchedAny = false;
    for (unsigned index = 0; index < operation->arg_size(); ++index) {
      if (operation->getArgOperand(index) != operand) continue;
      matchedAny = true;
      if (!closedMutexPeerUseOnly(*peerFn, index, *work)) return false;
    }
    return matchedAny;
  }
  return false;
}

bool closedStructMutexField(const Value *storage, const DataLayout &layout, unsigned &work,
                            const GlobalVariable *&structGlobalOut, SmallVectorImpl<const CallBase *> &opsOut,
                            const Module *peer = nullptr, const Constant *ignoredTable = nullptr);

// Verify a read-only private global pointer array whose elements are private static mutexes or struct mutex fields
bool closedMutexPointerTable(const Value *storage, const DataLayout &layout, unsigned &work,
                             const GlobalVariable *&tableOut, SmallVectorImpl<const GlobalVariable *> &targetsOut,
                             SmallVectorImpl<const CallBase *> &structOpsOut, const Module *peer = nullptr) {
  const auto *load = dyn_cast<LoadInst>(storage);
  if (!load || !load->isSimple() || !load->getType()->isPointerTy()) return false;
  const uint64_t ptrSize = layout.getPointerSize();
  const Value *slotPtr = load->getPointerOperand();
  const GlobalVariable *table = dyn_cast<GlobalVariable>(slotPtr);
  if (!table) {
    const auto *gep = dyn_cast<GEPOperator>(slotPtr);
    table = gep ? dyn_cast<GlobalVariable>(gep->getPointerOperand()) : nullptr;
    if (!table || !closedMutexElementGep(gep, table, layout, ptrSize)) return false;
  }
  const auto *arrayTy = dyn_cast<ArrayType>(table->getValueType());
  if (!arrayTy || !arrayTy->getElementType()->isPointerTy() || !closedGlobalLinkage(table, peer) ||
      table->isThreadLocal() || !table->hasDefinitiveInitializer()) return false;
  const auto *initArray = dyn_cast<ConstantArray>(table->getInitializer());
  if (!initArray || initArray->getNumOperands() == 0 || initArray->getNumOperands() > 64) return false;
  for (const User *user : table->users()) {
    if (!work) return false;
    --work;
    if (closedMutexElementGep(user, table, layout, ptrSize)) {
      for (const User *elemUser : user->users()) {
        if (!work) return false;
        --work;
        const auto *elemLoad = dyn_cast<LoadInst>(elemUser);
        if (!elemLoad || !elemLoad->isSimple() || elemLoad->getPointerOperand() != user) return false;
        for (const User *loadUser : elemLoad->users()) {
          if (!work) return false;
          --work;
          if (!closedMutexObservedCall(loadUser, elemLoad, peer, &work)) return false;
          structOpsOut.push_back(cast<CallBase>(loadUser));
        }
      }
      continue;
    }
    const auto *directLoad = dyn_cast<LoadInst>(user);
    if (!directLoad || !directLoad->isSimple() || directLoad->getPointerOperand() != table) return false;
    for (const User *loadUser : directLoad->users()) {
      if (!work) return false;
      --work;
      if (!closedMutexObservedCall(loadUser, directLoad, peer, &work)) return false;
      structOpsOut.push_back(cast<CallBase>(loadUser));
    }
  }
  SmallPtrSet<const Value *, 16> seen;
  for (unsigned idx = 0; idx < initArray->getNumOperands(); ++idx) {
    const Value *entry = initArray->getOperand(idx)->stripPointerCasts();
    if (!seen.insert(entry).second) continue;
    if (const auto *target = dyn_cast<GlobalVariable>(entry)) {
      if (!closedGlobalLinkage(target, peer) || target->isThreadLocal() ||
          !target->hasDefinitiveInitializer() || !target->getInitializer()->isNullValue()) return false;
      for (const User *targetUser : target->users()) {
        if (!work) return false;
        --work;
        if (targetUser == initArray) continue;
        if (!closedMutexObservedCall(targetUser, target, peer, &work)) return false;
      }
      targetsOut.push_back(target);
      continue;
    }
    const GlobalVariable *structGlobal = nullptr;
    if (!closedStructMutexField(entry, layout, work, structGlobal, structOpsOut, peer, initArray)) return false;
  }
  tableOut = table;
  return !seen.empty();
}

// Verify that every use of a private zero-initialized global struct either observes the mutex field
// or accesses only disjoint byte ranges of the struct
bool closedStructMutexUsers(const Value *ptr, uint64_t baseOffset, uint64_t fieldOffset, uint64_t fieldEnd,
                            const DataLayout &layout, unsigned &work, SmallVectorImpl<const CallBase *> &ops,
                            const Module *peer = nullptr, const Constant *ignoredTable = nullptr) {
  auto disjoint = [&](uint64_t accessOffset, Type *ty) -> bool {
    if (!ty->isSized()) return false;
    const TypeSize sz = layout.getTypeStoreSize(ty);
    if (sz.isScalable()) return false;
    const uint64_t end = accessOffset + sz.getFixedValue();
    return end <= fieldOffset || accessOffset >= fieldEnd;
  };
  for (const User *user : ptr->users()) {
    if (!work) return false;
    --work;
    if (ignoredTable && user == ignoredTable) continue;
    if (baseOffset == fieldOffset && closedMutexObservedCall(user, ptr, peer, &work)) {
      ops.push_back(cast<CallBase>(user));
      continue;
    }
    // Allow disjoint sibling mutex fields inside the same static struct
    if (baseOffset != fieldOffset && (baseOffset + 40 <= fieldOffset || baseOffset >= fieldEnd) &&
        closedMutexObservedCall(user, ptr, peer, &work)) {
      continue;
    }
    if (const auto *gep = dyn_cast<GEPOperator>(user); gep && gep->getPointerOperand() == ptr) {
      APInt delta(64, 0);
      if (!gep->accumulateConstantOffset(layout, delta) || delta.isNegative()) return false;
      if (!closedStructMutexUsers(gep, baseOffset + delta.getZExtValue(), fieldOffset, fieldEnd, layout, work, ops, peer, ignoredTable))
        return false;
      continue;
    }
    if (const auto *load = dyn_cast<LoadInst>(user); load && load->getPointerOperand() == ptr) {
      if (!disjoint(baseOffset, load->getType())) return false;
      continue;
    }
    if (const auto *store = dyn_cast<StoreInst>(user); store && store->getPointerOperand() == ptr &&
        store->getValueOperand() != ptr) {
      if (!disjoint(baseOffset, store->getValueOperand()->getType())) return false;
      continue;
    }
    if (const auto *rmw = dyn_cast<AtomicRMWInst>(user); rmw && rmw->getPointerOperand() == ptr &&
        rmw->getValOperand() != ptr) {
      if (!disjoint(baseOffset, rmw->getValOperand()->getType())) return false;
      continue;
    }
    if (const auto *cas = dyn_cast<AtomicCmpXchgInst>(user); cas && cas->getPointerOperand() == ptr &&
        cas->getNewValOperand() != ptr && cas->getCompareOperand() != ptr) {
      if (!disjoint(baseOffset, cas->getCompareOperand()->getType())) return false;
      continue;
    }
    if (const auto *freeze = dyn_cast<FreezeInst>(user); freeze && freeze->getOperand(0) == ptr) {
      if (!closedStructMutexUsers(freeze, baseOffset, fieldOffset, fieldEnd, layout, work, ops, peer, ignoredTable)) return false;
      continue;
    }
    if (const auto *p2i = dyn_cast<PtrToIntInst>(user); p2i && p2i->getPointerOperand() == ptr &&
        (baseOffset < fieldOffset || baseOffset >= fieldEnd)) {
      bool observerOnly = !p2i->use_empty();
      for (const User *p2iUser : p2i->users()) {
        const auto *obsCall = dyn_cast<CallInst>(p2iUser);
        const Function *callee = obsCall ? obsCall->getCalledFunction() : nullptr;
        if (!callee || (callee->getName() != "__wl_record_memory" &&
                        callee->getName() != "__wl_record_atomic_rmw" &&
                        callee->getName() != "__wl_record_compare_exchange")) {
          observerOnly = false;
          break;
        }
      }
      if (observerOnly) continue;
    }
    return false;
  }
  return true;
}

bool closedStructMutexField(const Value *storage, const DataLayout &layout, unsigned &work,
                            const GlobalVariable *&structGlobalOut, SmallVectorImpl<const CallBase *> &opsOut,
                            const Module *peer, const Constant *ignoredTable) {
  const GlobalVariable *global = dyn_cast<GlobalVariable>(storage);
  uint64_t fieldOffset = 0;
  if (!global) {
    const auto *gep = dyn_cast<GEPOperator>(storage);
    if (!gep) return false;
    global = dyn_cast<GlobalVariable>(gep->getPointerOperand());
    if (!global) return false;
    APInt offset(64, 0);
    if (!gep->accumulateConstantOffset(layout, offset) || offset.isNegative()) return false;
    fieldOffset = offset.getZExtValue();
  }
  auto *structTy = dyn_cast<StructType>(global->getValueType());
  if (!structTy || !closedGlobalLinkage(global, peer) || global->isThreadLocal() ||
      !global->hasDefinitiveInitializer()) return false;
  const StructLayout *structLayout = layout.getStructLayout(structTy);
  uint64_t fieldSize = 0;
  std::optional<unsigned> fieldIdx;
  for (unsigned idx = 0; idx < structTy->getNumElements(); ++idx) {
    if (structLayout->getElementOffset(idx) == fieldOffset) {
      const TypeSize sz = layout.getTypeAllocSize(structTy->getElementType(idx));
      if (!sz.isScalable() && sz.getFixedValue() >= 40) {
        fieldSize = sz.getFixedValue();
        fieldIdx = idx;
      }
      break;
    }
  }
  if (!fieldSize || !fieldIdx) return false;
  const Constant *initializer = global->getInitializer();
  bool fieldZeroInit = initializer->isNullValue();
  if (!fieldZeroInit) {
    if (const auto *structInit = dyn_cast<ConstantStruct>(initializer);
        structInit && *fieldIdx < structInit->getNumOperands()) {
      fieldZeroInit = structInit->getOperand(*fieldIdx)->isNullValue();
    }
  }
  if (!fieldZeroInit) return false;
  if (!closedStructMutexUsers(global, 0, fieldOffset, fieldOffset + fieldSize, layout, work, opsOut, peer, ignoredTable)) return false;
  structGlobalOut = global;
  return ignoredTable != nullptr || !opsOut.empty();
}

struct ClosedMutexStorage {
  const Value *storage = nullptr;
  const GlobalVariable *global = nullptr;
  bool arrayGlobal = false;
  bool pointerTable = false;
  bool structField = false;
  bool allNullAttrInits = true;
  unsigned initCount = 0;
  const CallBase *initialization = nullptr;
};

// Pure classifier over unrewritten C storage: verifies closed custody and gathers init/destroy facts
std::optional<ClosedMutexStorage> classifyClosedMutexStorage(const Value *rawStorage, const DataLayout &layout,
                                                             bool allowAllocaInit, DenseMap<const Value *, bool> &custody,
                                                             unsigned &work, const Module *peer) {
  ClosedMutexStorage info;
  info.storage = rawStorage;
  info.global = dyn_cast<GlobalVariable>(rawStorage);
  SmallVector<const GlobalVariable *, 8> tableTargets;
  SmallVector<const CallBase *, 16> structOps;
  if (!info.global) {
    if (const auto *gep = dyn_cast<GEPOperator>(rawStorage)) {
      if (const auto *candidate = dyn_cast<GlobalVariable>(gep->getPointerOperand());
          candidate && isa<ArrayType>(candidate->getValueType()) && closedMutexElementGep(gep, candidate, layout)) {
        info.global = candidate;
        info.storage = candidate;
        info.arrayGlobal = true;
      }
    }
    if (!info.global && closedMutexPointerTable(rawStorage, layout, work, info.global, tableTargets, structOps, peer)) {
      info.storage = info.global;
      info.pointerTable = true;
    }
    if (!info.global && closedStructMutexField(rawStorage, layout, work, info.global, structOps, peer)) {
      info.structField = true;
    }
  } else if (isa<ArrayType>(info.global->getValueType())) {
    info.arrayGlobal = true;
  } else if (isa<StructType>(info.global->getValueType())) {
    const bool plainGlobal = llvm::all_of(info.global->users(),
      [global = info.global, peer, &work](const User *user) { return closedMutexObservedCall(user, global, peer, &work); });
    if (!plainGlobal) {
      const GlobalVariable *structGlobal = nullptr;
      if (closedStructMutexField(rawStorage, layout, work, structGlobal, structOps, peer)) {
        info.global = structGlobal;
        info.structField = true;
      }
    }
  }
  if (!info.pointerTable && !info.structField) {
    if (info.global) {
      if (!closedGlobalLinkage(info.global, peer) || info.global->isThreadLocal() ||
          !info.global->hasDefinitiveInitializer() || !info.global->getInitializer()->isNullValue())
        return std::nullopt;
    } else if (!allowAllocaInit || !isa<AllocaInst>(info.storage)) {
      return std::nullopt;
    }
    auto [qualified, fresh] = custody.try_emplace(info.storage, false);
    if (fresh) {
      for (const User *user : info.storage->users()) {
        if (!work) return std::nullopt;
        --work;
        if (info.arrayGlobal && closedMutexElementGep(user, info.global, layout)) {
          for (const User *elemUser : user->users()) {
            if (!work) return std::nullopt;
            --work;
            if (!closedMutexObservedCall(elemUser, user, peer, &work)) return std::nullopt;
          }
          continue;
        }
        if (!closedMutexObservedCall(user, info.storage, peer, &work)) return std::nullopt;
      }
      qualified->second = true;
    }
    if (!qualified->second) return std::nullopt;
  }
  auto scanOp = [&](const User *user) -> bool {
    if (!work) return false;
    --work;
    const auto *operation = dyn_cast<CallBase>(user);
    const Function *callee = operation ? operation->getCalledFunction() : nullptr;
    if (!callee) return true;
    const StringRef op = closedMutexWrapperOp(callee->getName());
    if (op != "pthread_mutex_init") return true;
    ++info.initCount;
    if (!isa<ConstantPointerNull>(operation->getArgOperand(1))) info.allNullAttrInits = false;
    if (!info.arrayGlobal && !info.pointerTable && info.initialization) return false;
    info.initialization = operation;
    return true;
  };
  if (info.pointerTable) {
    for (const GlobalVariable *elem : tableTargets) {
      for (const User *user : elem->users())
        if (!scanOp(user)) return std::nullopt;
    }
    for (const CallBase *op : structOps)
      if (!scanOp(op)) return std::nullopt;
  } else if (info.structField) {
    for (const CallBase *op : structOps)
      if (!scanOp(op)) return std::nullopt;
  } else {
    for (const User *user : info.storage->users()) {
      if (info.arrayGlobal && closedMutexElementGep(user, info.global, layout)) {
        for (const User *elemUser : user->users())
          if (!scanOp(elemUser)) return std::nullopt;
      } else if (!scanOp(user)) return std::nullopt;
    }
  }
  return info;
}

struct ClosedMutexDecision {
  StringRef operation;
  std::string closedSite;
  bool closedDynamic = false;
  bool peerClosed = false;
  bool popSiteArg = true;
};

// Whole-module closed C custody proof: if a C-only module has zero indirect calls, zero inline asm,
// zero dynamic loader hooks, and only calls verified side-effect-safe externals, no unobserved code
// can lock or unlock any pthread_mutex_t in the process (including heap/stack/struct mutexes).
bool cModuleClosedMutexSafe(const Module &module, const Module *peer) {
  if (peer || !module.getModuleInlineAsm().empty()) return false;
  for (const GlobalVariable &global : module.globals()) {
    if (!global.hasSection()) continue;
    const StringRef sec = global.getSection();
    if (sec.starts_with(".init_array") || sec.starts_with(".preinit_array") ||
        sec.starts_with(".fini_array") || sec.starts_with(".ctors") || sec.starts_with(".dtors"))
      return false;
  }
  for (const Function &fn : module) {
    if (fn.isDeclaration()) {
      const StringRef name = fn.getName();
      if (!closedMutexWrapperOp(name).empty() && fn.hasAddressTaken()) return false;
      continue;
    }
    for (const BasicBlock &block : fn) for (const Instruction &inst : block) {
      const auto *call = dyn_cast<CallBase>(&inst);
      if (!call) continue;
      if (call->isInlineAsm() || isa<CallBrInst>(call)) return false;
      const Function *callee = call->getCalledFunction();
      if (!callee) return false;
      if (!callee->isDeclaration() || callee->isIntrinsic()) continue;
      const StringRef name = callee->getName();
      if (!closedMutexWrapperOp(name).empty()) continue;
      if (name.starts_with("witness_") || name.starts_with("__witnesslane_") || name.starts_with("__wl_") ||
          name.starts_with("pthread_mutexattr_") || name.starts_with("pthread_barrier_") ||
          name.starts_with("pthread_barrierattr_")) continue;
      if (name == "pthread_create" || name == "pthread_join" || name == "pthread_detach" ||
          name == "malloc" || name == "calloc" || name == "realloc" || name == "free" ||
          name == "abort" || name == "exit" || name == "_exit" ||
          name == "printf" || name == "fprintf" || name == "puts" || name == "fputs" || name == "snprintf" ||
          name == "memset" || name == "memcpy" || name == "memmove" || name == "memcmp" ||
          name == "nanosleep" || name == "usleep" || name == "sleep" || name == "sched_yield" ||
          name == "__assert_fail" || name == "__errno_location" || name == "getenv") continue;
      return false;
    }
  }
  return true;
}

std::string rawClosedSiteName(StringRef operation, unsigned counter) {
  const StringRef prefix = operation == "pthread_mutex_init" ? "c-lock-init-" :
    operation == "pthread_mutex_unlock" ? "c-lock-release-" :
    operation == "pthread_mutex_destroy" ? "c-lock-destroy-" : "c-lock-request-";
  return (prefix + std::to_string(900000U + counter)).str();
}

// Decide closed-custody status for one unrewritten C witness_mutex_* (or macro-expanded pthread_mutex_*) call
std::optional<ClosedMutexDecision> closedMutexCallDecision(const CallBase &call, DenseMap<const Value *, bool> &custody,
                                                           unsigned &work, const Module *peer, unsigned *rawCounter = nullptr) {
  const Function *target = call.getCalledFunction();
  if (!target) return std::nullopt;
  bool dynamic = false;
  bool isRaw = false;
  const StringRef operation = closedMutexWrapperOp(target->getName(), &dynamic, &isRaw);
  if (isRaw && !rawCounter) return std::nullopt;
  const bool init = operation == "pthread_mutex_init";
  const unsigned expectedArgs = isRaw ? (init ? 2U : 1U) : (init ? 3U : 2U);
  if (operation.empty() || call.arg_size() != expectedArgs ||
      call.hasOperandBundles() || (!isa<CallInst>(call) && !isa<InvokeInst>(call)))
    return std::nullopt;
  if (isRaw && !supportedPthreadCall(call, *target, operation)) return std::nullopt;
  const auto info = classifyClosedMutexStorage(call.getArgOperand(0), call.getModule()->getDataLayout(), init, custody, work, peer);
  if (!info) return std::nullopt;
  if (info->arrayGlobal && (dynamic || !info->allNullAttrInits)) return std::nullopt;
  if (info->pointerTable && !info->allNullAttrInits) return std::nullopt;
  if (dynamic && !info->initialization && !info->pointerTable && !info->structField) return std::nullopt;
  const bool nullAttrGlobalReinit = info->global != nullptr && (!dynamic || info->pointerTable || info->structField) &&
    (info->initCount > 0 ? info->allNullAttrInits : (info->pointerTable || info->structField));
  const bool destroy = operation == "pthread_mutex_destroy";
  bool closedDynamic = false;
  if (!init && info->initialization && !nullAttrGlobalReinit) {
    bool verifiedSameFn = false;
    if (info->initialization->getFunction() == call.getFunction()) {
      DominatorTree dominators(*const_cast<Function *>(call.getFunction()));
      verifiedSameFn = checkedZeroBefore(*info->initialization, call, dominators, work);
    }
    if (!verifiedSameFn) {
      if (!info->global || info->arrayGlobal || info->pointerTable) return std::nullopt;
      if (!destroy) closedDynamic = true;
    }
  }
  const bool unlock = operation == "pthread_mutex_unlock";
  std::string closedSite;
  if (isRaw) {
    closedSite = rawClosedSiteName(operation, ++(*rawCounter));
  } else {
    StringRef site;
    if (!getConstantStringInfo(call.getArgOperand(init ? 2 : 1), site) ||
        !site.starts_with(init ? "c-lock-init-" : unlock ? "c-lock-release-" : destroy ? "c-lock-destroy-" : "c-lock-request-"))
      return std::nullopt;
    closedSite = site.str();
  }
  return ClosedMutexDecision{operation, std::move(closedSite), closedDynamic, false, !isRaw};
}

// Pre-pass computing closed mutex decisions across an unmutated module (both C custody and Rust peer custody)
template <typename SourceMatches>
DenseMap<const CallBase *, ClosedMutexDecision> computeClosedMutexDecisions(
    const Module &module, bool isC, bool isRust, bool cEligible, bool rustPeerEligible,
    const Module *peer, SourceMatches sourceMatches, unsigned &work) {
  DenseMap<const CallBase *, ClosedMutexDecision> decisions;
  DenseMap<const Value *, bool> custody;
  unsigned rawCounter = 0;
  if (isC && cEligible) {
    const bool moduleClosed = cModuleClosedMutexSafe(module, peer);
    bool moduleHasAttrInit = false;
    if (moduleClosed) {
      for (const Function &fn : module) for (const BasicBlock &bb : fn) for (const Instruction &inst : bb) {
        const auto *c = dyn_cast<CallBase>(&inst);
        const Function *t = c ? c->getCalledFunction() : nullptr;
        if (!t) continue;
        const StringRef op = closedMutexWrapperOp(t->getName());
        if (op == "pthread_mutex_init" && c->arg_size() >= 2 && !isa<ConstantPointerNull>(c->getArgOperand(1))) {
          moduleHasAttrInit = true;
        }
      }
    }
    for (const Function &function : module) {
      if (function.isDeclaration() || function.getName().starts_with("__witnesslane_check_eq_")) continue;
      const auto *subprogram = function.getSubprogram();
      if (!subprogram || !sourceMatches(subprogram->getFile())) continue;
      for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
        const auto *call = dyn_cast<CallBase>(&instruction);
        if (!call) continue;
        const DILocation *location = instruction.getDebugLoc().get();
        if (!location || !sourceMatches(location->getFile())) continue;
        if (auto decision = closedMutexCallDecision(*call, custody, work, peer, &rawCounter)) {
          decisions[call] = std::move(*decision);
        }
      }
    }
    // Promote verified local C helper calls when all callers pass closed-custody mutexes
    {
      const DataLayout &cLayout = module.getDataLayout();
      for (const Function &function : module) {
        if (function.isDeclaration() || !function.hasLocalLinkage() || function.use_empty()) continue;
        const auto *subprogram = function.getSubprogram();
        if (!subprogram || !sourceMatches(subprogram->getFile())) continue;
        SmallVector<const CallBase *, 8> callers;
        bool directOnly = true;
        for (const User *u : function.users()) {
          const auto *cCall = dyn_cast<CallBase>(u);
          if (!cCall || cCall->getCalledFunction() != &function || cCall->hasOperandBundles()) {
            directOnly = false;
            break;
          }
          callers.push_back(cCall);
        }
        if (!directOnly || callers.empty()) continue;
        for (unsigned argIdx = 0; argIdx < function.arg_size(); ++argIdx) {
          if (!function.getArg(argIdx)->getType()->isPointerTy()) continue;
          SmallVector<const CallBase *, 8> helperOps;
          if (!closedMutexLocalHelperUseOnly(function, argIdx, work, &helperOps, peer) || helperOps.empty()) continue;
          bool allClosed = true;
          bool anyDynamic = false;
          for (const CallBase *cCall : callers) {
            auto info = classifyClosedMutexStorage(cCall->getArgOperand(argIdx), cLayout, false, custody, work, peer);
            if (!info || !info->global) { allClosed = false; break; }
            if (!info->allNullAttrInits) anyDynamic = true;
          }
          if (!allClosed) continue;
          for (const CallBase *opCall : helperOps) {
            if (decisions.contains(opCall)) continue;
            const Function *callee = opCall->getCalledFunction();
            bool dynamic = false, isRaw = false;
            const StringRef op = callee ? closedMutexWrapperOp(callee->getName(), &dynamic, &isRaw) : "";
            if (op.empty() || op == "pthread_mutex_destroy") continue;
            const bool init = op == "pthread_mutex_init";
            const bool unlock = op == "pthread_mutex_unlock";
            std::string closedSite;
            if (isRaw) closedSite = rawClosedSiteName(op, ++rawCounter);
            else {
              StringRef site;
              if (!getConstantStringInfo(opCall->getArgOperand(init ? 2 : 1), site) ||
                  !site.starts_with(init ? "c-lock-init-" : unlock ? "c-lock-release-" : "c-lock-request-")) continue;
              closedSite = site.str();
            }
            decisions[opCall] = ClosedMutexDecision{op, std::move(closedSite), !init && anyDynamic, false, !isRaw};
          }
        }
      }
    }
    if (moduleClosed) {
      for (const Function &function : module) {
        if (function.isDeclaration() || function.getName().starts_with("__witnesslane_check_eq_")) continue;
        const auto *subprogram = function.getSubprogram();
        if (!subprogram || !sourceMatches(subprogram->getFile())) continue;
        for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
          const auto *call = dyn_cast<CallBase>(&instruction);
          if (!call || decisions.contains(call)) continue;
          const DILocation *location = instruction.getDebugLoc().get();
          if (!location || !sourceMatches(location->getFile())) continue;
          // Whole-module closed C custody covers heap, stack, struct, array-attr, helper, and macro mutexes
          const Function *target = call->getCalledFunction();
          if (!target) continue;
          bool dynamic = false;
          bool isRaw = false;
          const StringRef operation = closedMutexWrapperOp(target->getName(), &dynamic, &isRaw);
          const bool init = operation == "pthread_mutex_init";
          const bool destroy = operation == "pthread_mutex_destroy";
          const unsigned expectedArgs = isRaw ? (init ? 2U : 1U) : (init ? 3U : 2U);
          // Never grant closedDestroySite to non-static storage via module fallback
          if (operation.empty() || destroy || call->arg_size() != expectedArgs ||
              call->hasOperandBundles() || (!isa<CallInst>(call) && !isa<InvokeInst>(call))) continue;
          if (isRaw && !supportedPthreadCall(*call, *target, operation)) continue;
          const bool unlock = operation == "pthread_mutex_unlock";
          std::string closedSite;
          if (isRaw) {
            closedSite = rawClosedSiteName(operation, ++rawCounter);
          } else {
            StringRef site;
            if (!getConstantStringInfo(call->getArgOperand(init ? 2 : 1), site) ||
                !site.starts_with(init ? "c-lock-init-" : unlock ? "c-lock-release-" : "c-lock-request-"))
              continue;
            closedSite = site.str();
          }
          const bool closedDynamic = !init && moduleHasAttrInit && (dynamic || isRaw);
          decisions[call] = ClosedMutexDecision{operation, std::move(closedSite), closedDynamic, false, !isRaw};
        }
      }
    }
    return decisions;
  }
  if (isRust && rustPeerEligible && peer) {
    DenseMap<const Value *, bool> cCustody;
    const DataLayout &cLayout = peer->getDataLayout();
    for (const Function &function : module) {
      if (function.isDeclaration() || !function.hasExternalLinkage() || !function.use_empty() ||
          function.isVarArg() || !isLinuxSysVCallConv(function.getCallingConv())) continue;
      const auto *subprogram = function.getSubprogram();
      if (!subprogram || !sourceMatches(subprogram->getFile())) continue;
      const Function *cDecl = peer->getFunction(function.getName());
      if (!cDecl || !cDecl->isDeclaration() || cDecl->use_empty()) continue;
      SmallVector<const CallBase *, 8> cCalls;
      bool directOnly = true;
      for (const User *u : cDecl->users()) {
        const auto *cCall = dyn_cast<CallBase>(u);
        if (!cCall || cCall->getCalledFunction() != cDecl || cCall->hasOperandBundles() ||
            cCall->getFunctionType() != function.getFunctionType() ||
            !sameLinuxCallConv(cCall->getCallingConv(), function.getCallingConv())) {
          directOnly = false;
          break;
        }
        cCalls.push_back(cCall);
      }
      if (!directOnly || cCalls.empty()) continue;
      for (unsigned argIdx = 0; argIdx < function.arg_size(); ++argIdx) {
        if (!function.getArg(argIdx)->getType()->isPointerTy()) continue;
        SmallVector<const CallBase *, 8> rustOps;
        if (!closedMutexPeerUseOnly(function, argIdx, work, &rustOps) || rustOps.empty()) continue;
        bool allClosedDefault = true;
        for (const CallBase *cCall : cCalls) {
          auto info = classifyClosedMutexStorage(cCall->getArgOperand(argIdx), cLayout, false, cCustody, work, &module);
          if (!info || !info->global || !info->allNullAttrInits) {
            allClosedDefault = false;
            break;
          }
        }
        if (!allClosedDefault) continue;
        for (const CallBase *rustOp : rustOps) {
          const Function *callee = rustOp->getCalledFunction();
          const StringRef op = callee ? callee->getName() : "";
          if (!op.empty()) decisions[rustOp] = {op, "", false, true};
        }
      }
    }
  }
  return decisions;
}
