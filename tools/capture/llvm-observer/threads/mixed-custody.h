std::optional<uint64_t> mixedOffset(const Value *address, const Value *base, const DataLayout &layout) {
  if (!address || !address->getType()->isPointerTy() || address->getType()->getPointerAddressSpace() != 0) return std::nullopt;
  const unsigned bits = layout.getIndexTypeSizeInBits(address->getType());
  if (!bits || bits > 64) return std::nullopt;
  APInt offset(bits, 0);
  if (address->stripAndAccumulateConstantOffsets(layout, offset, true) != base || offset.isNegative()) return std::nullopt;
  return offset.getZExtValue();
}

// Preprocessor macros can alter a real header, so inspect every helper effect
bool mixedCHelperBody(Function &function) {
  const StringRef name = function.getName();
  const bool thread = name == "witness_generic_thread" || name == "witness_generic_thread_end";
  const bool begin = name == "witness_generic_thread" || name == "witness_generic_scope";
  if (!nativeScopeHelper(function) || !function.hasLocalLinkage() || function.isVarArg() ||
      function.arg_size() != (thread && begin ? 2U : 1U) || function.getInstructionCount() > 128 ||
      !function.getArg(0)->getType()->isPointerTy() ||
      (thread && begin && !function.getArg(1)->getType()->isIntegerTy(32))) return false;
  const auto *returned = begin ? dyn_cast<StructType>(function.getReturnType()) : nullptr;
  if (begin ? (!returned || returned->getNumElements() != 2 || !returned->getElementType(0)->isPointerTy() ||
               !returned->getElementType(1)->isIntegerTy(32)) : !function.getReturnType()->isVoidTy()) return false;
  Function *copy = promotedHelper(function);
  const DataLayout &layout = copy->getParent()->getDataLayout();
  AllocaInst *slot = nullptr;
  bool valid = true;
  unsigned stores[2] = {0, 0}, fills = 0, events = 0, returns = 0;
  const StoreInst *guardStores[2] = {nullptr, nullptr};
  const MemSetInst *padding = nullptr;
  const LoadInst *resultLoad = nullptr;
  const CallInst *status = nullptr, *end = nullptr;
  const LoadInst *role = nullptr;
  for (BasicBlock &block : *copy) for (Instruction &instruction : block) {
    if (isa<DbgInfoIntrinsic>(instruction)) continue;
    if (auto *allocation = dyn_cast<AllocaInst>(&instruction)) {
      const auto *count = dyn_cast<ConstantInt>(allocation->getArraySize());
      if (!begin || slot || !allocation->isStaticAlloca() || !count || !count->equalsInt(1) ||
          !allocation->getAllocatedType()->isSized() || layout.getTypeAllocSize(allocation->getAllocatedType()).isScalable() ||
          layout.getTypeAllocSize(allocation->getAllocatedType()).getFixedValue() != 16) valid = false;
      else slot = allocation;
      continue;
    }
    if (auto *gep = dyn_cast<GetElementPtrInst>(&instruction)) {
      const Value *base = begin ? static_cast<Value *>(slot) : copy->getArg(0);
      auto offset = mixedOffset(gep, base, layout);
      if (!offset || (*offset != 0 && *offset != 8 && (!begin || *offset != 12))) valid = false;
      continue;
    }
    if (auto *store = dyn_cast<StoreInst>(&instruction)) {
      auto offset = mixedOffset(store->getPointerOperand(), slot, layout);
      if (!begin || !store->isSimple() || !offset || (*offset != 0 && *offset != 8) ||
          !boundedStackAccess(store->getPointerOperand(), store->getValueOperand()->getType(), layout)) { valid = false; continue; }
      if (*offset == 0 && store->getValueOperand() == copy->getArg(0)) { ++stores[0]; guardStores[0] = store; }
      else if (*offset == 8 && ((thread && store->getValueOperand() == copy->getArg(1)) ||
          (!thread && isa<ConstantInt>(store->getValueOperand()) && cast<ConstantInt>(store->getValueOperand())->isZero()))) {
        ++stores[1]; guardStores[1] = store;
      }
      else valid = false;
      continue;
    }
    if (auto *load = dyn_cast<LoadInst>(&instruction)) {
      const Value *base = begin ? static_cast<Value *>(slot) : copy->getArg(0);
      auto offset = mixedOffset(load->getPointerOperand(), base, layout);
      if (!load->isSimple() || !offset || (begin && (*offset != 0 || !boundedStackAccess(load->getPointerOperand(), load->getType(), layout))) ||
          (!begin && !((*offset == 0 && load->getType()->isPointerTy()) || (*offset == 8 && load->getType()->isIntegerTy(32))))) valid = false;
      if (begin) { if (resultLoad || load->getType() != copy->getReturnType()) valid = false; resultLoad = load; }
      if (!begin && offset && *offset == 8 && load->getType()->isIntegerTy(32)) { if (role) valid = false; role = load; }
      continue;
    }
    if (auto *fill = dyn_cast<MemSetInst>(&instruction)) {
      auto offset = mixedOffset(fill->getRawDest(), slot, layout);
      const auto *value = dyn_cast<ConstantInt>(fill->getValue());
      const auto *length = dyn_cast<ConstantInt>(fill->getLength());
      if (!begin || fill->isVolatile() || !offset || *offset != 12 || !value || !value->isZero() ||
          !length || !length->equalsInt(4)) valid = false;
      ++fills;
      padding = fill;
      continue;
    }
    if (auto *call = dyn_cast<CallInst>(&instruction)) {
      const auto *kind = call->arg_size() == 4 ? dyn_cast<ConstantInt>(call->getArgOperand(0)) : nullptr;
      const auto *value = call->arg_size() == 4 ? dyn_cast<ConstantInt>(call->getArgOperand(2)) : nullptr;
      const auto *extra = call->arg_size() == 4 ? dyn_cast<ConstantInt>(call->getArgOperand(3)) : nullptr;
      const auto *site = call->arg_size() == 4 ? dyn_cast<LoadInst>(call->getArgOperand(1)) : nullptr;
      auto siteOffset = site ? mixedOffset(site->getPointerOperand(), copy->getArg(0), layout) : std::nullopt;
      if (!observerEventDeclaration(call->getCalledFunction()) || call->hasOperandBundles() || call->isMustTailCall() ||
          call->getFunctionType() != call->getCalledFunction()->getFunctionType() ||
          call->getCallingConv() != call->getCalledFunction()->getCallingConv() || !kind || !value || !value->isZero() ||
          !extra || !extra->isZero() || (begin ? call->getArgOperand(1) != copy->getArg(0) : !siteOffset || *siteOffset != 0)) {
        valid = false; continue;
      }
      if (begin && kind->equalsInt(thread ? 1 : 3)) ++events;
      else if (!begin && !thread && kind->equalsInt(4)) { ++events; end = call; }
      else if (!begin && thread && kind->equalsInt(12) && !status) { ++events; status = call; }
      else if (!begin && thread && kind->equalsInt(2) && !end) { ++events; end = call; }
      else valid = false;
      continue;
    }
    if (auto *ret = dyn_cast<ReturnInst>(&instruction)) {
      const auto *load = ret->getReturnValue() ? dyn_cast<LoadInst>(ret->getReturnValue()) : nullptr;
      if (begin ? (!load || load->getPointerOperand() != slot) : ret->getReturnValue() != nullptr) valid = false;
      ++returns;
      continue;
    }
    if (thread && !begin && (isa<ICmpInst>(instruction) || isa<CondBrInst>(instruction) || isa<UncondBrInst>(instruction))) continue;
    valid = false;
  }
  if (begin) valid &= copy->size() == 1 && slot && stores[0] == 1 && stores[1] == 1 && fills == 1 && events == 1 && returns == 1 &&
    guardStores[0] && guardStores[1] && padding && resultLoad && guardStores[0]->comesBefore(resultLoad) &&
    guardStores[1]->comesBefore(resultLoad) && padding->comesBefore(resultLoad);
  else if (!thread) valid &= copy->size() == 1 && end && events == 1 && returns == 1;
  else {
    const auto *branch = dyn_cast<CondBrInst>(copy->getEntryBlock().getTerminator());
    const auto *comparison = branch ? dyn_cast<ICmpInst>(branch->getCondition()) : nullptr;
    const auto *zero = comparison ? dyn_cast<ConstantInt>(comparison->getOperand(1)) : nullptr;
    const auto *forward = status ? dyn_cast<UncondBrInst>(status->getParent()->getTerminator()) : nullptr;
    valid &= copy->size() == 3 && status && end && role && branch && comparison && zero && zero->isZero() &&
      comparison->getPredicate() == ICmpInst::ICMP_NE && comparison->getOperand(0) == role &&
      branch->getSuccessor(0) == status->getParent() && branch->getSuccessor(1) == end->getParent() &&
      forward && forward->getSuccessor(0) == end->getParent() && events == 2 && returns == 1;
  }
  copy->eraseFromParent();
  return valid;
}

// Bind every generated thread and scope guard to its own saved entry result
bool mixedCGuards(Module &module, const Function &main, ArrayRef<CThreadHandoff> handoffs,
                  DenseSet<const CallBase *> &allowed) {
  DenseSet<const Function *> workers;
  for (const CThreadHandoff &handoff : handoffs) if (handoff.operation == "create") {
    const auto *worker = dyn_cast<Function>(handoff.call->getArgOperand(2));
    if (!worker) return false;
    workers.insert(worker);
  }
  DenseMap<const Function *, bool> checked;
  const DataLayout &layout = module.getDataLayout();
  for (Function &function : module) {
    if (function.isDeclaration() || nativeScopeHelper(function)) continue;
    const CallBase *threadBegin = nullptr, *threadEnd = nullptr, *scopeBegin = nullptr, *scopeEnd = nullptr;
    for (BasicBlock &block : function) for (Instruction &instruction : block) {
      auto *call = dyn_cast<CallInst>(&instruction);
      Function *target = call ? call->getCalledFunction() : nullptr;
      if (!target || !nativeScopeHelper(*target)) continue;
      auto [entry, fresh] = checked.try_emplace(target, false);
      if (fresh) entry->second = mixedCHelperBody(*target);
      if (!entry->second || call->hasOperandBundles() || call->isTailCall() ||
          call->getFunctionType() != target->getFunctionType() || call->getCallingConv() != target->getCallingConv()) return false;
      const StringRef name = target->getName();
      const bool begin = name == "witness_generic_thread" || name == "witness_generic_scope";
      if (begin) {
        StringRef site;
        const auto *literal = dyn_cast<GlobalVariable>(getUnderlyingObject(call->getArgOperand(0)));
        if (!literal || !literal->isConstant() || !getConstantStringInfo(call->getArgOperand(0), site) ||
            site.empty() || site.size() > 63) return false;
      }
      if (name == "witness_generic_thread") {
        const auto *role = dyn_cast<ConstantInt>(call->getArgOperand(1));
        if (threadBegin || !role || !role->equalsInt(&function == &main ? 1 : 0)) return false;
        threadBegin = call;
      } else if (name == "witness_generic_thread_end") {
        if (threadEnd) return false;
        threadEnd = call;
      } else if (name == "witness_generic_scope") {
        if (scopeBegin) return false;
        scopeBegin = call;
      } else if (name == "witness_generic_scope_end") {
        if (scopeEnd) return false;
        scopeEnd = call;
      } else return false;
      allowed.insert(call);
    }
    if ((&function == &main || workers.contains(&function)) && (!threadBegin || !threadEnd || !scopeBegin || !scopeEnd)) return false;
    if (threadBegin || threadEnd || scopeBegin || scopeEnd) {
      DominatorTree dominators(function);
      if ((threadBegin || threadEnd) && (!threadBegin || !threadEnd || !mixedGuard(*threadBegin, *threadEnd, function, layout) ||
          !dominators.dominates(threadBegin, threadEnd))) return false;
      if ((scopeBegin || scopeEnd) && (!scopeBegin || !scopeEnd || !mixedGuard(*scopeBegin, *scopeEnd, function, layout) ||
          !dominators.dominates(scopeBegin, scopeEnd))) return false;
    }
  }
  return true;
}

// Admit a no-argument C leaf only when every call comes directly from main or a worker
// The closed profile still checks every instruction and rejects any unlisted effect
template <typename SourceMatches>
void mixedCLocalLeaves(Module &module, Function &main, ArrayRef<CThreadHandoff> handoffs,
                       DenseSet<const CallBase *> &allowed, SourceMatches sourceMatches) {
  DenseSet<const Function *> callers{&main};
  for (const CThreadHandoff &handoff : handoffs) {
    if (handoff.operation != "create") continue;
    if (const auto *worker = dyn_cast<Function>(handoff.call->getArgOperand(2))) callers.insert(worker);
  }
  for (Function &function : module) {
    const auto *description = function.getSubprogram();
    if (function.isDeclaration() || &function == &main || nativeScopeHelper(function) ||
        !function.hasLocalLinkage() || function.hasComdat() || function.isVarArg() ||
        !function.arg_empty() || !function.getReturnType()->isVoidTy() ||
        function.getCallingConv() != CallingConv::C || !function.doesNotThrow() ||
        !description || !sourceMatches(description->getFile()) || function.use_empty()) continue;
    SmallVector<const CallBase *, 8> calls;
    bool qualified = true;
    for (const User *user : function.users()) {
      const auto *call = dyn_cast<CallInst>(user);
      if (!call || call->getCalledFunction() != &function || !callers.contains(call->getFunction()) ||
          call->hasOperandBundles() || call->isTailCall() ||
          call->getFunctionType() != function.getFunctionType() ||
          call->getCallingConv() != function.getCallingConv()) {
        qualified = false;
        break;
      }
      calls.push_back(call);
    }
    if (qualified) for (const CallBase *call : calls) allowed.insert(call);
  }
}

bool mixedScopeSite(const CallBase &call, const Function &enter) {
  const Function *declaration = call.getCalledFunction();
  if (!declaration || !declaration->isDeclaration() || declaration->getName() != enter.getName() ||
      call.getFunctionType() != enter.getFunctionType() || call.getCallingConv() != enter.getCallingConv() ||
      call.arg_size() != 2 || call.hasOperandBundles()) return false;
  const auto *length = dyn_cast<ConstantInt>(call.getArgOperand(1));
  const auto *literal = dyn_cast<GlobalVariable>(getUnderlyingObject(call.getArgOperand(0)));
  StringRef text;
  return length && length->getType()->isIntegerTy(64) && literal && literal->isConstant() &&
    getConstantStringInfo(call.getArgOperand(0), text) && !text.empty() && text.size() <= 63 &&
    length->equalsInt(text.size() + 1);
}

// Each cross-language entry has no pointer arguments or unproved effects
bool mixedRustLeaf(Function &function, Function &glue, const MixedScope &scope, StringRef source) {
  if (function.isDeclaration() || !function.hasExternalLinkage() || function.hasComdat() || function.isVarArg() ||
      !function.arg_empty() || function.getCallingConv() != CallingConv::C || !function.doesNotThrow() ||
      !(function.getReturnType()->isVoidTy() || function.getReturnType()->isIntegerTy(32) || function.getReturnType()->isIntegerTy(64)) ||
      !function.getSubprogram() || !mixedSourceMatches(function.getSubprogram()->getFile(), source)) return false;
  const CallBase *enter = nullptr, *drop = nullptr;
  SmallVector<const InvokeInst *, 2> scopes;
  unsigned scanned = 0;
  for (BasicBlock &block : function) for (Instruction &instruction : block) {
    if (++scanned > siteLimit * 16) return false;
    auto *call = dyn_cast<CallBase>(&instruction);
    if (!call) continue;
    if (mixedScopeSite(*call, *scope.enter)) {
      if (enter) return false;
      enter = call;
      if (auto *invoke = dyn_cast<InvokeInst>(call)) scopes.push_back(invoke);
    } else if (call->getCalledFunction() == &glue) {
      if (drop || call->hasOperandBundles() || call->getFunctionType() != glue.getFunctionType() ||
          call->getCallingConv() != glue.getCallingConv()) return false;
      drop = call;
      if (auto *invoke = dyn_cast<InvokeInst>(call)) scopes.push_back(invoke);
    }
  }
  if (!enter || !drop || !mixedGuard(*enter, *drop, function, function.getParent()->getDataLayout())) return false;
  DominatorTree dominators(function);
  const DataLayout &layout = function.getParent()->getDataLayout();
  unsigned work = siteLimit * 16;
  for (BasicBlock &block : function) {
    const bool dead = mixedDeadBlock(block, dominators, scopes, work);
    if (!work) return false;
    if (dead) continue;
    for (Instruction &instruction : block) {
      if (!work) return false;
      --work;
      if (isa<FenceInst>(instruction) || isa<AtomicRMWInst>(instruction) ||
          isa<AtomicCmpXchgInst>(instruction) || isa<PtrToIntInst>(instruction) || isa<IntToPtrInst>(instruction) ||
          isa<AddrSpaceCastInst>(instruction) || isa<IndirectBrInst>(instruction) || isa<CallBrInst>(instruction)) return false;
      if (auto *call = dyn_cast<CallBase>(&instruction)) {
        if (call != enter && call != drop && !isa<DbgInfoIntrinsic>(call)) return false;
        continue;
      }
      for (const Use &operand : instruction.operands()) {
        if (const auto *constant = dyn_cast<ConstantExpr>(operand.get()); constant && constant->getOpcode() == Instruction::PtrToInt &&
            (!isa<ICmpInst>(instruction) || !mixedKnownBool(&instruction, function))) return false;
      }
      Value *address = nullptr;
      Type *type = nullptr;
      if (auto *load = dyn_cast<LoadInst>(&instruction)) {
        if (!load->isSimple()) return false;
        address = load->getPointerOperand(); type = load->getType();
      } else if (auto *store = dyn_cast<StoreInst>(&instruction)) {
        if (!store->isSimple()) return false;
        address = store->getPointerOperand(); type = store->getValueOperand()->getType();
      } else if (instruction.mayReadOrWriteMemory()) return false;
      if (!address) continue;
      if (isa<AllocaInst>(getUnderlyingObject(address))) {
        if (!boundedStackAccess(address, type, layout)) return false;
      } else if (!(type->isIntegerTy(8) || type->isIntegerTy(16) || type->isIntegerTy(32) || type->isIntegerTy(64)) ||
                 !staticStorage(address, type->getIntegerBitWidth() / 8, layout)) return false;
    }
  }
  return true;
}

// Recorder and platform symbols cannot be replaced by an application export
bool mixedReservedName(StringRef name) {
  if (name.starts_with("__") || name.starts_with("witness_") ||
      name.starts_with("pthread_") || name.starts_with("dl") || name.starts_with("sig") ||
      name.starts_with("_Unwind")) return true;
  return name == "abort" || name == "calloc" || name == "clock_gettime" || name == "fcntl" || name == "free" ||
    name == "getenv" || name == "getpid" || name == "malloc" || name == "memcpy" || name == "memset" ||
    name == "posix_memalign" || name == "puts" || name == "qsort_r" || name == "realloc" ||
    name == "snprintf" || name == "strcmp" || name == "syscall" || name == "write";
}

bool mixedNoOverride(Module &module) {
  for (const GlobalValue &value : module.global_values()) {
    if (!mixedReservedName(value.getName())) continue;
    const auto *function = dyn_cast<Function>(&value);
    if (function && nativeScopeHelper(*function)) continue;
    if (!function || !function->isDeclaration()) return false;
  }
  return true;
}

// Check the actual Rust definitions reached by the C unit
bool mixedRust(Module &c, Module &rust, Module &runtime, StringRef rustSource, StringRef runtimeSource,
               DenseSet<const CallBase *> &allowed) {
  const auto scope = mixedScope(c, rust, runtime, runtimeSource);
  if (!scope || containsInlineAssembly(rust) || !threadProviderModuleSafe(rust)) return false;
  if (!llvm::all_of(rust.globals(), [](const GlobalVariable &global) {
        return global.hasLocalLinkage() && global.hasInitializer() && !global.isThreadLocal();
      })) return false;
  Function *glue = nullptr;
  for (Function &function : rust) {
    if (!mixedDropGlue(function, *scope->drop)) continue;
    if (glue) return false;
    glue = &function;
  }
  if (!glue) return false;
  DenseSet<Function *> reached;
  DenseMap<Function *, bool> checked;
  for (Function &function : c) for (BasicBlock &block : function) for (Instruction &instruction : block) {
    auto *call = dyn_cast<CallInst>(&instruction);
    Function *declaration = call ? call->getCalledFunction() : nullptr;
    Function *target = declaration && declaration->isDeclaration() ? rust.getFunction(declaration->getName()) : nullptr;
    if (!target || target->isDeclaration()) continue;
    if (mixedReservedName(target->getName()) || target->getName().starts_with("_R") || call->hasOperandBundles() || call->isTailCall() ||
        call->getCallingConv() != CallingConv::C || call->getFunctionType() != target->getFunctionType()) return false;
    auto [proof, fresh] = checked.try_emplace(target, false);
    if (fresh) proof->second = mixedRustLeaf(*target, *glue, *scope, rustSource);
    if (!proof->second) return false;
    reached.insert(target); allowed.insert(call);
  }
  if (reached.empty()) return false;
  for (Function &function : rust) {
    if (function.isDeclaration() || &function == glue) continue;
    if (!reached.contains(&function)) return false;
  }
  for (User *user : glue->users()) {
    const auto *call = dyn_cast<CallBase>(user);
    if (!call || call->getCalledFunction() != glue || !reached.contains(call->getFunction())) return false;
  }
  return true;
}

template <typename SourceMatches>
std::optional<MixedThreadProof> cThreadCustody(Module &module, Module *peer, Module *runtime,
    ArrayRef<CThreadHandoff> handoffs, SourceMatches sourceMatches, StringRef cSource) {
  Function *main = module.getFunction("main");
  if (!main || main->isDeclaration() || !main->hasExternalLinkage() || !main->use_empty() ||
      !threadProviderModuleSafe(module) || containsInlineAssembly(module) || !mixedNoOverride(module) ||
      !mixedHandles(*main, handoffs)) return std::nullopt;
  if (!mixedTrustedHeader(module, cSource)) return std::nullopt;
  const auto cHash = mixedSourceHash(cSource);
  if (!cHash) return std::nullopt;
  DenseSet<const CallBase *> allowed;
  for (const CThreadHandoff &handoff : handoffs) allowed.insert(handoff.call);
  std::optional<std::string> rustHash;
  if (peer) {
    if (!runtime || !mixedNoOverride(*peer)) return std::nullopt;
    SmallString<256> rustSource(sys::path::parent_path(cSource));
    SmallString<256> runtimeSource(sys::path::parent_path(cSource));
    sys::path::append(rustSource, "source.rs");
    sys::path::append(runtimeSource, "witness.rs");
    rustHash = mixedSourceHash(rustSource);
    const auto runtimeHash = mixedSourceHash(runtimeSource);
    if (!rustHash || !runtimeHash || *runtimeHash != witnessRuntimeSha256 ||
        !mixedRust(module, *peer, *runtime, rustSource, runtimeSource, allowed)) return std::nullopt;
  }
  if (!mixedCGuards(module, *main, handoffs, allowed)) return std::nullopt;
  mixedCLocalLeaves(module, *main, handoffs, allowed, sourceMatches);
  if (!mixedMutexLifecycles(module, *main, allowed)) return std::nullopt;
  DenseSet<const Value *> syncObjects;
  for (Function &function : module) for (BasicBlock &block : function) for (Instruction &instruction : block) {
    auto *call = dyn_cast<CallInst>(&instruction);
    if (!call || allowed.contains(call) || nativeScopeHelper(function)) continue;
    const Function *target = call->getCalledFunction();
    if (target && mixedSyncCall(*call, module.getDataLayout())) {
      syncObjects.insert(call->getArgOperand(0)); allowed.insert(call);
    } else if (target && target->getName() == "abort" && target->isDeclaration() && call->arg_empty() &&
               call->getType()->isVoidTy() && call->doesNotReturn()) allowed.insert(call);
  }
  // No authored memory access may forge the state consumed by a sync wrapper
  for (Function &function : module) for (BasicBlock &block : function) for (Instruction &instruction : block) {
    const Value *address = nullptr;
    if (const auto *load = dyn_cast<LoadInst>(&instruction)) address = load->getPointerOperand();
    else if (const auto *store = dyn_cast<StoreInst>(&instruction)) address = store->getPointerOperand();
    if (address && syncObjects.contains(getUnderlyingObject(address))) return std::nullopt;
  }
  bool libc = true;
  if (!closedCThreadProfile(module, sourceMatches, libc, &allowed)) return std::nullopt;
  return MixedThreadProof{*cHash, rustHash.value_or("")};
}
