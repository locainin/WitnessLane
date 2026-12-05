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

// A source-located call to the pinned Rust core wrapper preserves its operand or result
bool rustVolatileCall(CallBase &call, Value *&address, Value *&value, unsigned &kind) {
  Function *target = call.getCalledFunction();
  DISubprogram *subprogram = target ? target->getSubprogram() : nullptr;
  const auto *scope = subprogram ? dyn_cast_or_null<DINamespace>(subprogram->getScope()) : nullptr;
  const auto *parent = scope ? dyn_cast_or_null<DINamespace>(scope->getScope()) : nullptr;
  const DIFile *file = subprogram ? subprogram->getFile() : nullptr;
  if (!scope || scope->getName() != "ptr" || !parent || parent->getName() != "core" || !file) return false;
  std::string filename = file->getFilename().str();
  if (!filename.empty() && filename.front() != '/') filename = (file->getDirectory() + "/" + filename).str();
  if (!StringRef(filename).ends_with("/library/core/src/ptr/mod.rs")) return false;
  StringRef name = subprogram->getName();
  if (name.starts_with("read_volatile<") && name.ends_with(">") && call.arg_size() >= 1 &&
      call.getType()->isIntegerTy()) {
    address = call.getArgOperand(0);
    value = &call;
    kind = 4;
  } else if (name.starts_with("write_volatile<") && name.ends_with(">") && call.arg_size() >= 2 &&
             call.getType()->isVoidTy() && call.getArgOperand(1)->getType()->isIntegerTy()) {
    address = call.getArgOperand(0);
    value = call.getArgOperand(1);
    kind = 5;
  } else return false;
  return address->getType()->isPointerTy();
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
    bool closed = false, bool rustCustodyInit = false) {
  IRBuilder<> builder(&call);
  SmallVector<Value *, 3> arguments(call.args());
  if (closed) arguments.pop_back();
  arguments.push_back(builder.CreateGlobalString(site));
  SmallVector<Type *, 3> types;
  for (Value *arg : arguments) types.push_back(arg->getType());
  auto *signature = FunctionType::get(call.getType(), types, false);
  const StringRef suffix = closed ? "_closed" : rustCustodyInit ? "_rust_custody" : "";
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

// Custody requires every use of the exact storage to be an observed operation
StringRef closedMutexOperation(CallBase &call, DenseMap<const Value *, bool> &custody, unsigned &work) {
  const Function *target = call.getCalledFunction();
  if (!target) return "";
  const StringRef name = target->getName();
  const bool init = name == "witness_mutex_init";
  const bool dynamic = name == "witness_mutex_lock" || name == "witness_mutex_trylock" || name == "witness_mutex_unlock";
  if ((!init && !dynamic && name != "witness_mutex_lock_default" && name != "witness_mutex_trylock_default" &&
      name != "witness_mutex_unlock_default" && name != "witness_mutex_destroy") || call.arg_size() != (init ? 3U : 2U) ||
      call.hasOperandBundles() || (!isa<CallInst>(call) && !isa<InvokeInst>(call))) return "";
  const Value *storage = call.getArgOperand(0);
  const auto *global = dyn_cast<GlobalVariable>(storage);
  if (global) {
    if (!global->hasLocalLinkage() || global->isThreadLocal() ||
        !global->hasDefinitiveInitializer() || !global->getInitializer()->isNullValue()) return "";
  } else if (!init || !isa<AllocaInst>(storage)) return "";
  auto [qualified, fresh] = custody.try_emplace(storage, false);
  if (fresh) {
    for (const User *user : storage->users()) {
      if (!work) return "";
      --work;
      const auto *operation = dyn_cast<CallBase>(user);
      if (!operation || operation->hasOperandBundles() || operation->arg_empty() || operation->getArgOperand(0) != storage) return "";
      for (unsigned index = 1; index < operation->arg_size(); ++index)
        if (operation->getArgOperand(index) == storage) return "";
      const Function *callee = operation->getCalledFunction();
      if (!callee) return "";
      const StringRef use = callee->getName();
      const bool initUse = use == "witness_mutex_init" || use == "__witnesslane_compiled_pthread_mutex_init_closed";
      if (operation->arg_size() != (initUse ? 3U : 2U)) return "";
      if (!initUse && use != "witness_mutex_lock" && use != "witness_mutex_trylock" &&
          use != "witness_mutex_unlock" && use != "witness_mutex_destroy" &&
          use != "witness_mutex_lock_default" && use != "witness_mutex_trylock_default" &&
          use != "witness_mutex_unlock_default" && use != "__witnesslane_compiled_pthread_mutex_lock_closed" &&
          use != "__witnesslane_compiled_pthread_mutex_trylock_closed" && use != "__witnesslane_compiled_pthread_mutex_unlock_closed" &&
          use != "__witnesslane_compiled_pthread_mutex_destroy_closed") return "";
    }
    qualified->second = true;
  }
  if (!qualified->second) return "";
  const CallBase *initialization = nullptr;
  for (const User *user : storage->users()) {
    if (!work) return "";
    --work;
    const auto *operation = dyn_cast<CallBase>(user);
    const Function *callee = operation ? operation->getCalledFunction() : nullptr;
    if (!callee || (callee->getName() != "witness_mutex_init" &&
                    callee->getName() != "__witnesslane_compiled_pthread_mutex_init_closed")) continue;
    if (initialization) return "";
    initialization = operation;
  }
  if (dynamic && !initialization) return "";
  const bool nullAttrGlobalReinit = global != nullptr && !dynamic && initialization != nullptr &&
      isa<ConstantPointerNull>(initialization->getArgOperand(1));
  if (!init && initialization && !nullAttrGlobalReinit) {
    if (initialization->getFunction() != call.getFunction()) return "";
    DominatorTree dominators(*call.getFunction());
    if (!checkedZeroBefore(*initialization, call, dominators, work)) return "";
  }
  StringRef site;
  const bool unlock = name == "witness_mutex_unlock_default" || name == "witness_mutex_unlock";
  const bool destroy = name == "witness_mutex_destroy";
  return getConstantStringInfo(call.getArgOperand(init ? 2 : 1), site) &&
    site.starts_with(init ? "c-lock-init-" : unlock ? "c-lock-release-" : destroy ? "c-lock-destroy-" : "c-lock-request-") ? site : "";
}
