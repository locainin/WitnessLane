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

// Pointer bits are observations only and do not carry allocation provenance
unsigned atomicValueBits(const DataLayout &layout, Type *type, bool boolean = false) {
  if (type->isPointerTy()) return layout.isNonIntegralPointerType(type) ? 0 : layout.getPointerTypeSizeInBits(type);
  if (!type->isIntegerTy()) return 0;
  unsigned bits = type->getIntegerBitWidth();
  return boolean && bits == 1 ? 8 : bits;
}

Value *atomicValue(IRBuilder<> &builder, Value *value, Type *wide) {
  auto *stable = builder.CreateFreeze(value);
  return stable->getType()->isPointerTy() ? builder.CreatePtrToInt(stable, wide) : builder.CreateZExtOrTrunc(stable, wide);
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

bool supportedPthreadCall(const CallBase &call, const Function &target, StringRef name) {
  if ((!isa<CallInst>(call) && !isa<InvokeInst>(call)) || call.hasOperandBundles() ||
      call.getCallingConv() != CallingConv::C || target.getCallingConv() != CallingConv::C ||
      call.getFunctionType()->isVarArg() || call.getFunctionType() != target.getFunctionType() ||
      !call.getType()->isIntegerTy(32) || call.arg_size() != (name == "pthread_mutex_init" ? 2U : 1U)) return false;
  for (unsigned index = 0; index < call.arg_size(); ++index) {
    auto *pointer = dyn_cast<PointerType>(call.getArgOperand(index)->getType());
    if (!pointer || pointer->getAddressSpace() != 0 || call.paramHasAttr(index, Attribute::ByVal) ||
        call.paramHasAttr(index, Attribute::ByRef) || call.paramHasAttr(index, Attribute::InAlloca) ||
        call.paramHasAttr(index, Attribute::StructRet) || call.paramHasAttr(index, Attribute::Preallocated) ||
        call.paramHasAttr(index, Attribute::SwiftError) || call.paramHasAttr(index, Attribute::InReg) ||
        call.paramHasAttr(index, Attribute::Nest)) return false;
  }
  return true;
}

bool supportedPthreadBarrierCall(const CallBase &call, const Function &target, StringRef name) {
  unsigned pointerArguments = name == "pthread_barrier_init" ? 2U : 1U;
  if (const auto *direct = dyn_cast<CallInst>(&call); direct && direct->isMustTailCall()) return false;
  if ((!isa<CallInst>(call) && !isa<InvokeInst>(call)) || call.hasOperandBundles() ||
      call.getCallingConv() != CallingConv::C || target.getCallingConv() != CallingConv::C ||
      call.getFunctionType()->isVarArg() || call.getFunctionType() != target.getFunctionType() ||
      !call.getType()->isIntegerTy(32) || call.arg_size() != (pointerArguments == 2 ? 3U : 1U) ||
      (pointerArguments == 2 && !call.getArgOperand(2)->getType()->isIntegerTy(32))) return false;
  for (unsigned index = 0; index < pointerArguments; ++index) {
    auto *pointer = dyn_cast<PointerType>(call.getArgOperand(index)->getType());
    if (!pointer || pointer->getAddressSpace() != 0 || call.paramHasAttr(index, Attribute::ByVal) ||
        call.paramHasAttr(index, Attribute::ByRef) || call.paramHasAttr(index, Attribute::InAlloca) ||
        call.paramHasAttr(index, Attribute::StructRet) || call.paramHasAttr(index, Attribute::Preallocated) ||
        call.paramHasAttr(index, Attribute::SwiftError) || call.paramHasAttr(index, Attribute::InReg) ||
        call.paramHasAttr(index, Attribute::Nest)) return false;
  }
  return true;
}

void observePthreadCall(CallBase &call, Module &module, StringRef operation, StringRef site,
    bool closed = false, bool rustCustodyInit = false, bool closedDynamic = false) {
  IRBuilder<> builder(&call);
  SmallVector<Value *, 3> arguments(call.args());
  if (closed) arguments.pop_back();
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

bool closedMutexElementGep(const Value *candidate, const GlobalVariable *arrayGlobal, const DataLayout &layout) {
  const auto *gep = dyn_cast<GEPOperator>(candidate);
  auto *arrayTy = dyn_cast<ArrayType>(arrayGlobal->getValueType());
  if (!gep || !arrayTy || gep->getPointerOperand() != arrayGlobal) return false;
  if (gep->getNumIndices() == 2 && gep->getSourceElementType() == arrayTy) {
    const auto *zero = dyn_cast<ConstantInt>(gep->getOperand(1));
    return zero && zero->isZero();
  }
  if (gep->getNumIndices() == 1 && gep->getSourceElementType() == arrayTy->getElementType()) {
    return true;
  }
  if (gep->getNumIndices() == 1 && gep->getSourceElementType()->isIntegerTy(8)) {
    const auto *offset = dyn_cast<ConstantInt>(gep->getOperand(1));
    const TypeSize elemSize = layout.getTypeAllocSize(arrayTy->getElementType());
    const TypeSize totalSize = layout.getTypeAllocSize(arrayTy);
    if (!offset || offset->isNegative() || elemSize.isScalable() || totalSize.isScalable()) return false;
    const uint64_t off = offset->getZExtValue();
    const uint64_t step = elemSize.getFixedValue();
    return step > 0 && off < totalSize.getFixedValue() && (off % step) == 0;
  }
  return false;
}

bool closedMutexObservedCall(const User *user, const Value *operand) {
  const auto *operation = dyn_cast<CallBase>(user);
  if (!operation || operation->hasOperandBundles() || operation->arg_empty() || operation->getArgOperand(0) != operand) return false;
  for (unsigned index = 1; index < operation->arg_size(); ++index)
    if (operation->getArgOperand(index) == operand) return false;
  const Function *callee = operation->getCalledFunction();
  if (!callee) return false;
  const StringRef use = callee->getName();
  const bool initUse = use == "witness_mutex_init" || use == "__witnesslane_compiled_pthread_mutex_init_closed";
  if (operation->arg_size() != (initUse ? 3U : 2U)) return false;
  return initUse || use == "witness_mutex_lock" || use == "witness_mutex_trylock" ||
         use == "witness_mutex_unlock" || use == "witness_mutex_destroy" ||
         use == "witness_mutex_lock_default" || use == "witness_mutex_trylock_default" ||
         use == "witness_mutex_unlock_default" || use == "__witnesslane_compiled_pthread_mutex_lock_closed" ||
         use == "__witnesslane_compiled_pthread_mutex_lock_closed_dynamic" ||
         use == "__witnesslane_compiled_pthread_mutex_trylock_closed" ||
         use == "__witnesslane_compiled_pthread_mutex_trylock_closed_dynamic" ||
         use == "__witnesslane_compiled_pthread_mutex_unlock_closed" ||
         use == "__witnesslane_compiled_pthread_mutex_unlock_closed_dynamic" ||
         use == "__witnesslane_compiled_pthread_mutex_destroy_closed";
}

// Verify a read-only private global pointer array whose elements are private static mutexes
bool closedMutexPointerTable(const Value *storage, const DataLayout &layout, unsigned &work,
                             const GlobalVariable *&tableOut, SmallVectorImpl<const GlobalVariable *> &targetsOut) {
  const auto *load = dyn_cast<LoadInst>(storage);
  if (!load || !load->isSimple() || !load->getType()->isPointerTy()) return false;
  const Value *slotPtr = load->getPointerOperand();
  const GlobalVariable *table = dyn_cast<GlobalVariable>(slotPtr);
  if (!table) {
    const auto *gep = dyn_cast<GEPOperator>(slotPtr);
    table = gep ? dyn_cast<GlobalVariable>(gep->getPointerOperand()) : nullptr;
    if (!table || !closedMutexElementGep(gep, table, layout)) return false;
  }
  const auto *arrayTy = dyn_cast<ArrayType>(table->getValueType());
  if (!arrayTy || !arrayTy->getElementType()->isPointerTy() || !table->hasLocalLinkage() ||
      table->isThreadLocal() || !table->hasDefinitiveInitializer()) return false;
  const auto *initArray = dyn_cast<ConstantArray>(table->getInitializer());
  if (!initArray || initArray->getNumOperands() == 0 || initArray->getNumOperands() > 64) return false;
  for (const User *user : table->users()) {
    if (!work) return false;
    --work;
    if (closedMutexElementGep(user, table, layout)) {
      for (const User *elemUser : user->users()) {
        if (!work) return false;
        --work;
        const auto *elemLoad = dyn_cast<LoadInst>(elemUser);
        if (!elemLoad || !elemLoad->isSimple() || elemLoad->getPointerOperand() != user) return false;
        for (const User *loadUser : elemLoad->users()) {
          if (!work) return false;
          --work;
          if (!closedMutexObservedCall(loadUser, elemLoad)) return false;
        }
      }
      continue;
    }
    const auto *directLoad = dyn_cast<LoadInst>(user);
    if (!directLoad || !directLoad->isSimple() || directLoad->getPointerOperand() != table) return false;
    for (const User *loadUser : directLoad->users()) {
      if (!work) return false;
      --work;
      if (!closedMutexObservedCall(loadUser, directLoad)) return false;
    }
  }
  SmallPtrSet<const GlobalVariable *, 16> seen;
  for (unsigned idx = 0; idx < initArray->getNumOperands(); ++idx) {
    const auto *target = dyn_cast<GlobalVariable>(initArray->getOperand(idx)->stripPointerCasts());
    if (!target || !target->hasLocalLinkage() || target->isThreadLocal() ||
        !target->hasDefinitiveInitializer() || !target->getInitializer()->isNullValue()) return false;
    if (!seen.insert(target).second) continue;
    for (const User *targetUser : target->users()) {
      if (!work) return false;
      --work;
      if (targetUser == initArray) continue;
      if (!closedMutexObservedCall(targetUser, target)) return false;
    }
    targetsOut.push_back(target);
  }
  tableOut = table;
  return !targetsOut.empty();
}

// Verify that every use of a private zero-initialized global struct either observes the mutex field
// or accesses only disjoint byte ranges of the struct
bool closedStructMutexUsers(const Value *ptr, uint64_t baseOffset, uint64_t fieldOffset, uint64_t fieldEnd,
                            const DataLayout &layout, unsigned &work, SmallVectorImpl<const CallBase *> &ops) {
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
    if (baseOffset == fieldOffset && closedMutexObservedCall(user, ptr)) {
      ops.push_back(cast<CallBase>(user));
      continue;
    }
    if (const auto *gep = dyn_cast<GEPOperator>(user); gep && gep->getPointerOperand() == ptr) {
      APInt delta(64, 0);
      if (!gep->accumulateConstantOffset(layout, delta) || delta.isNegative()) return false;
      if (!closedStructMutexUsers(gep, baseOffset + delta.getZExtValue(), fieldOffset, fieldEnd, layout, work, ops))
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
      if (!closedStructMutexUsers(freeze, baseOffset, fieldOffset, fieldEnd, layout, work, ops)) return false;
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
                            const GlobalVariable *&structGlobalOut, SmallVectorImpl<const CallBase *> &opsOut) {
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
  if (!structTy || !global->hasLocalLinkage() || global->isThreadLocal() ||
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
  if (!closedStructMutexUsers(global, 0, fieldOffset, fieldOffset + fieldSize, layout, work, opsOut)) return false;
  structGlobalOut = global;
  return !opsOut.empty();
}

// Custody requires every use of the exact storage to be an observed operation
StringRef closedMutexOperation(CallBase &call, DenseMap<const Value *, bool> &custody, unsigned &work,
                               bool *closedDynamicOut = nullptr) {
  if (closedDynamicOut) *closedDynamicOut = false;
  const Function *target = call.getCalledFunction();
  if (!target) return "";
  const StringRef name = target->getName();
  const bool init = name == "witness_mutex_init";
  const bool dynamic = name == "witness_mutex_lock" || name == "witness_mutex_trylock" || name == "witness_mutex_unlock";
  if ((!init && !dynamic && name != "witness_mutex_lock_default" && name != "witness_mutex_trylock_default" &&
      name != "witness_mutex_unlock_default" && name != "witness_mutex_destroy") || call.arg_size() != (init ? 3U : 2U) ||
      call.hasOperandBundles() || (!isa<CallInst>(call) && !isa<InvokeInst>(call))) return "";
  const DataLayout &layout = call.getModule()->getDataLayout();
  const Value *storage = call.getArgOperand(0);
  const GlobalVariable *global = dyn_cast<GlobalVariable>(storage);
  bool arrayGlobal = false;
  bool pointerTable = false;
  bool structField = false;
  SmallVector<const GlobalVariable *, 8> tableTargets;
  SmallVector<const CallBase *, 16> structOps;
  if (!global) {
    if (const auto *gep = dyn_cast<GEPOperator>(storage)) {
      if (const auto *candidate = dyn_cast<GlobalVariable>(gep->getPointerOperand());
          candidate && isa<ArrayType>(candidate->getValueType()) && closedMutexElementGep(gep, candidate, layout)) {
        global = candidate;
        storage = candidate;
        arrayGlobal = true;
      }
    }
    if (!global && closedMutexPointerTable(storage, layout, work, global, tableTargets)) {
      storage = global;
      pointerTable = true;
    }
    if (!global && closedStructMutexField(storage, layout, work, global, structOps)) {
      structField = true;
    }
  } else if (isa<ArrayType>(global->getValueType())) {
    arrayGlobal = true;
  } else if (isa<StructType>(global->getValueType())) {
    // Check direct offset-0 mutex inside a private static struct if plain global custody fails
    const bool plainGlobal = llvm::all_of(global->users(),
      [global](const User *user) { return closedMutexObservedCall(user, global); });
    if (!plainGlobal) {
      const GlobalVariable *structGlobal = nullptr;
      if (closedStructMutexField(storage, layout, work, structGlobal, structOps)) {
        global = structGlobal;
        structField = true;
      }
    }
  }
  if (!pointerTable && !structField) {
    if (global) {
      if (!global->hasLocalLinkage() || global->isThreadLocal() ||
          !global->hasDefinitiveInitializer() || !global->getInitializer()->isNullValue()) return "";
    } else if (!init || !isa<AllocaInst>(storage)) return "";
    auto [qualified, fresh] = custody.try_emplace(storage, false);
    if (fresh) {
      for (const User *user : storage->users()) {
        if (!work) return "";
        --work;
        if (arrayGlobal && closedMutexElementGep(user, global, layout)) {
          for (const User *elemUser : user->users()) {
            if (!work) return "";
            --work;
            if (!closedMutexObservedCall(elemUser, user)) return "";
          }
          continue;
        }
        if (!closedMutexObservedCall(user, storage)) return "";
      }
      qualified->second = true;
    }
    if (!qualified->second) return "";
  }
  const CallBase *initialization = nullptr;
  bool allNullAttrInits = true;
  unsigned initCount = 0;
  auto scanInit = [&](const User *user) -> bool {
    if (!work) return false;
    --work;
    const auto *operation = dyn_cast<CallBase>(user);
    const Function *callee = operation ? operation->getCalledFunction() : nullptr;
    if (!callee || (callee->getName() != "witness_mutex_init" &&
                    callee->getName() != "__witnesslane_compiled_pthread_mutex_init_closed")) return true;
    ++initCount;
    if (!isa<ConstantPointerNull>(operation->getArgOperand(1))) allNullAttrInits = false;
    if (!arrayGlobal && !pointerTable && initialization) return false;
    initialization = operation;
    return true;
  };
  if (pointerTable) {
    for (const GlobalVariable *elem : tableTargets) {
      for (const User *user : elem->users())
        if (!scanInit(user)) return "";
    }
  } else if (structField) {
    for (const CallBase *op : structOps)
      if (!scanInit(op)) return "";
  } else {
    for (const User *user : storage->users()) {
      if (arrayGlobal && closedMutexElementGep(user, global, layout)) {
        for (const User *elemUser : user->users())
          if (!scanInit(elemUser)) return "";
      } else if (!scanInit(user)) return "";
    }
  }
  if (arrayGlobal && (dynamic || !allNullAttrInits)) return "";
  if (pointerTable && !allNullAttrInits) return "";
  if (dynamic && !initialization && !pointerTable && !structField) return "";
  const bool nullAttrGlobalReinit = global != nullptr && (!dynamic || pointerTable || structField) &&
    (initCount > 0 ? allNullAttrInits : (pointerTable || structField));
  const bool destroy = name == "witness_mutex_destroy";
  if (!init && initialization && !nullAttrGlobalReinit) {
    bool verifiedSameFn = false;
    if (initialization->getFunction() == call.getFunction()) {
      DominatorTree dominators(*call.getFunction());
      verifiedSameFn = checkedZeroBefore(*initialization, call, dominators, work);
    }
    if (!verifiedSameFn) {
      // A private global mutex initialized via pthread_mutex_init in another function
      // keeps closed custody without assuming PTHREAD_MUTEX_INITIALIZER before init succeeds
      if (!global || arrayGlobal || pointerTable) return "";
      if (!destroy && closedDynamicOut) *closedDynamicOut = true;
    }
  }
  StringRef site;
  const bool unlock = name == "witness_mutex_unlock_default" || name == "witness_mutex_unlock";
  return getConstantStringInfo(call.getArgOperand(init ? 2 : 1), site) &&
    site.starts_with(init ? "c-lock-init-" : unlock ? "c-lock-release-" : destroy ? "c-lock-destroy-" : "c-lock-request-") ? site : "";
}
