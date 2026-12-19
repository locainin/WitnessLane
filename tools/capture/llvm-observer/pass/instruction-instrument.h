// Per-instruction instrumentation: calls, pthread/barrier sync, comparisons, assertions, atomics, and memory ops

struct AtomicFieldOffset {
  uint64_t offset = 0;
  unsigned width = 0;
};

struct GlobalAtomicLocation {
  GlobalVariable *global = nullptr;
  uint64_t offset = 0;
  unsigned width = 0;
};

static bool isRustAtomicDIType(const DICompositeType *ct) {
  if (!ct) return false;
  const auto *nsAtomic = dyn_cast_or_null<DINamespace>(ct->getScope());
  if (!nsAtomic || nsAtomic->getName() != "atomic") return false;
  const auto *nsSync = dyn_cast_or_null<DINamespace>(nsAtomic->getScope());
  if (!nsSync || nsSync->getName() != "sync") return false;
  const auto *nsCore = dyn_cast_or_null<DINamespace>(nsSync->getScope());
  return nsCore && nsCore->getName() == "core";
}

static uint64_t diTypeSizeBits(const DIType *type, unsigned depth = 0) {
  if (!type || depth > 16) return 0;
  if (uint64_t bits = type->getSizeInBits()) return bits;
  if (const auto *derived = dyn_cast<DIDerivedType>(type)) {
    const unsigned tag = derived->getTag();
    if (tag == dwarf::DW_TAG_typedef || tag == dwarf::DW_TAG_const_type ||
        tag == dwarf::DW_TAG_volatile_type || tag == dwarf::DW_TAG_restrict_type ||
        tag == dwarf::DW_TAG_atomic_type) {
      return diTypeSizeBits(derived->getBaseType(), depth + 1);
    }
  }
  return 0;
}

static void collectAtomicFieldsImpl(const DIType *type, uint64_t baseOffset,
                                    SmallVectorImpl<AtomicFieldOffset> &out,
                                    SmallPtrSetImpl<const DIType *> &visiting, unsigned depth) {
  if (!type || depth > 16 || out.size() >= 64) return;
  if (!visiting.insert(type).second) return;
  scope_exit guard([&] { visiting.erase(type); });

  if (const auto *derived = dyn_cast<DIDerivedType>(type)) {
    const unsigned tag = derived->getTag();
    if (tag == dwarf::DW_TAG_atomic_type) {
      const uint64_t bits = diTypeSizeBits(derived);
      if (bits == 8 || bits == 16 || bits == 32 || bits == 64) {
        out.push_back({baseOffset, static_cast<unsigned>(bits / 8)});
      }
      return;
    }
    if (tag == dwarf::DW_TAG_typedef || tag == dwarf::DW_TAG_const_type ||
        tag == dwarf::DW_TAG_volatile_type || tag == dwarf::DW_TAG_restrict_type) {
      collectAtomicFieldsImpl(derived->getBaseType(), baseOffset, out, visiting, depth + 1);
    }
    return;
  }

  const auto *composite = dyn_cast<DICompositeType>(type);
  if (!composite) return;
  if (isRustAtomicDIType(composite)) {
    const uint64_t bits = composite->getSizeInBits();
    if (bits == 8 || bits == 16 || bits == 32 || bits == 64) {
      out.push_back({baseOffset, static_cast<unsigned>(bits / 8)});
    }
    return;
  }

  const unsigned tag = composite->getTag();
  if (tag == dwarf::DW_TAG_structure_type || tag == dwarf::DW_TAG_class_type) {
    for (const DINode *node : composite->getElements()) {
      if (out.size() >= 64) break;
      const auto *member = dyn_cast_or_null<DIDerivedType>(node);
      if (!member || member->getTag() != dwarf::DW_TAG_member ||
          member->isStaticMember() || member->isBitField()) continue;
      if ((member->getOffsetInBits() % 8) != 0) continue;
      collectAtomicFieldsImpl(member->getBaseType(), baseOffset + (member->getOffsetInBits() / 8),
        out, visiting, depth + 1);
    }
    return;
  }

  if (tag == dwarf::DW_TAG_array_type) {
    const uint64_t elemBits = diTypeSizeBits(composite->getBaseType());
    if (!elemBits || (elemBits % 8) != 0) return;
    const uint64_t elemBytes = elemBits / 8;
    uint64_t totalCount = 1;
    bool hasSubrange = false;
    for (const DINode *node : composite->getElements()) {
      const auto *sub = dyn_cast_or_null<DISubrange>(node);
      if (!sub) continue;
      auto *countCI = dyn_cast_if_present<ConstantInt *>(sub->getCount());
      if (!countCI || countCI->isNegative()) return;
      const uint64_t c = countCI->getZExtValue();
      if (c == 0 || c > 32 || totalCount > 32 / c) return;
      totalCount *= c;
      hasSubrange = true;
    }
    if (!hasSubrange) return;
    SmallVector<AtomicFieldOffset, 4> elemFields;
    collectAtomicFieldsImpl(composite->getBaseType(), 0, elemFields, visiting, depth + 1);
    if (elemFields.empty()) return;
    for (uint64_t i = 0; i < totalCount && out.size() < 64; ++i) {
      for (const AtomicFieldOffset &f : elemFields) {
        if (out.size() >= 64) break;
        out.push_back({baseOffset + i * elemBytes + f.offset, f.width});
      }
    }
  }
}

static void collectAtomicFields(const DIType *type, SmallVectorImpl<AtomicFieldOffset> &out) {
  SmallPtrSet<const DIType *, 16> visiting;
  collectAtomicFieldsImpl(type, 0, out, visiting, 0);
  std::sort(out.begin(), out.end(), [](const AtomicFieldOffset &a, const AtomicFieldOffset &b) {
    return a.offset != b.offset ? a.offset < b.offset : a.width < b.width;
  });
  out.erase(std::unique(out.begin(), out.end(), [](const AtomicFieldOffset &a, const AtomicFieldOffset &b) {
    return a.offset == b.offset && a.width == b.width;
  }), out.end());
}

// Structurally unwraps pointer types and single-pointer smart-pointer wrappers (Arc, Box, Rc, NonNull, Unique, Pin)
static const DIType *resolvePointeeDIType(const DIType *type, unsigned depth = 0) {
  if (!type || depth > 8) return nullptr;
  if (const auto *derived = dyn_cast<DIDerivedType>(type)) {
    const unsigned tag = derived->getTag();
    if (tag == dwarf::DW_TAG_typedef || tag == dwarf::DW_TAG_const_type ||
        tag == dwarf::DW_TAG_volatile_type || tag == dwarf::DW_TAG_restrict_type) {
      return resolvePointeeDIType(derived->getBaseType(), depth + 1);
    }
    if (tag == dwarf::DW_TAG_pointer_type || tag == dwarf::DW_TAG_reference_type ||
        tag == dwarf::DW_TAG_rvalue_reference_type) {
      return derived->getBaseType();
    }
    return nullptr;
  }
  const auto *composite = dyn_cast<DICompositeType>(type);
  if (!composite || composite->getTag() != dwarf::DW_TAG_structure_type) return nullptr;
  const DIDerivedType *singleField = nullptr;
  for (const DINode *node : composite->getElements()) {
    const auto *member = dyn_cast_or_null<DIDerivedType>(node);
    if (!member || member->getTag() != dwarf::DW_TAG_member || member->isStaticMember()) continue;
    const uint64_t memberBits = diTypeSizeBits(member->getBaseType());
    if (memberBits == 0) continue; // Ignore PhantomData / Global ZST markers
    if (singleField || member->getOffsetInBits() != 0 || memberBits != 64) return nullptr;
    singleField = member;
  }
  return singleField ? resolvePointeeDIType(singleField->getBaseType(), depth + 1) : nullptr;
}

static void collectLocalDITypes(Function &function, DenseMap<const Value *, const DIType *> &localTypes) {
  for (BasicBlock &bb : function) {
    for (Instruction &inst : bb) {
      for (const DbgVariableRecord &dvr : filterDbgVars(inst.getDbgRecordRange())) {
        if (!dvr.isDbgDeclare()) continue;
        const DILocalVariable *var = dvr.getVariable();
        const Value *addr = dvr.getAddress();
        if (var && addr && var->getType()) localTypes.try_emplace(addr, var->getType());
      }
      if (const auto *ddi = dyn_cast<DbgDeclareInst>(&inst)) {
        const DILocalVariable *var = ddi->getVariable();
        const Value *addr = ddi->getAddress();
        if (var && addr && var->getType()) localTypes.try_emplace(addr, var->getType());
      }
    }
  }
}

static bool isSafeSingleThreadedInitCallee(const Function &callee, const ObserverConfig &config,
                                           const HeapModuleState &heapState) {
  if (config.isC && callee.isDeclaration() && callee.getName() == "calloc") return true;
  if (!config.isRust || callee.isDeclaration()) return false;
  const auto *sub = callee.getSubprogram();
  if (sub && config.sourceMatches(sub->getFile())) return false;
  if (!heapState.rustAllocator.reachableAlloc.contains(&callee)) return false;

  SmallVector<const Function *, 16> worklist{&callee};
  SmallPtrSet<const Function *, 32> visited{&callee};
  while (!worklist.empty()) {
    const Function *cur = worklist.pop_back_val();
    for (const BasicBlock &bb : *cur) {
      for (const Instruction &inst : bb) {
        const auto *cb = dyn_cast<CallBase>(&inst);
        if (!cb || isa<IntrinsicInst>(cb)) continue;
        if (cb->isInlineAsm()) return false;
        const Function *target = cb->getCalledFunction();
        if (!target) return false;
        if (rustAllocatorOp(*target) != RustAllocatorOp::None) continue;
        if (target->isDeclaration()) {
          if (target->doesNotReturn() || target->getName() == "_Unwind_Resume" ||
              target->getName() == "rust_eh_personality" ||
              (target->getFunctionType()->getNumParams() == 0 && target->getReturnType()->isVoidTy() &&
               target->getName().contains("__rust_no_alloc_shim_is_unstable"))) continue;
          return false;
        }
        if (visited.size() >= 64) return false;
        if (visited.insert(target).second) worklist.push_back(target);
      }
    }
  }
  return true;
}

static void emitAtomicInitWrites(IRBuilder<> &builder, Value *basePtr,
                                 const SmallVectorImpl<AtomicFieldOffset> &fields,
                                 const Function &function, unsigned line, unsigned column,
                                 const ObserverHooks &hooks, ObserverEmitter &emitter,
                                 bool recordStorage) {
  LLVMContext &ctx = builder.getContext();
  Type *i8Ty = Type::getInt8Ty(ctx);
  for (const AtomicFieldOffset &field : fields) {
    Value *fieldPtr = field.offset
      ? builder.CreateInBoundsGEP(i8Ty, basePtr, ConstantInt::get(hooks.u64, field.offset))
      : basePtr;
    IntegerType *valTy = IntegerType::get(ctx, field.width * 8);
    LoadInst *loaded = builder.CreateLoad(valTy, fieldPtr);
    loaded->setAlignment(Align(1));
    unsigned id = emitter.site("valuewrite", function, line, column, -1, false, false,
      field.width, "", "", "", false, "", "", 0, recordStorage ? fieldPtr : nullptr);
    Value *val = builder.CreateZExtOrTrunc(builder.CreateFreeze(loaded), hooks.u64);
    Value *addr = builder.CreatePtrToInt(builder.CreateFreeze(fieldPtr), hooks.u64);
    builder.CreateCall(hooks.memory, {ConstantInt::get(hooks.u32, 5), ConstantInt::get(hooks.u32, id),
      ConstantInt::get(hooks.u32, field.width), val, addr});
  }
}

static void recordObservedGlobalAtomic(const Module &module, Value *ptr, unsigned widthBytes,
                                       SmallVectorImpl<GlobalAtomicLocation> &observedGlobals) {
  if (!ptr || (widthBytes != 1 && widthBytes != 2 && widthBytes != 4 && widthBytes != 8)) return;
  const DataLayout &dl = module.getDataLayout();
  APInt offset(dl.getIndexTypeSizeInBits(ptr->getType()), 0);
  Value *base = ptr->stripAndAccumulateConstantOffsets(dl, offset, true);
  auto *gv = dyn_cast<GlobalVariable>(base);
  if (!gv || !gv->hasInitializer() || gv->isConstant() || gv->isThreadLocal() || offset.isNegative()) return;
  const uint64_t byteOffset = offset.getZExtValue();
  const uint64_t totalSize = dl.getTypeAllocSize(gv->getValueType());
  if (byteOffset + widthBytes > totalSize) return;
  observedGlobals.push_back({gv, byteOffset, widthBytes});
}

static const DIType *lookupInitResultPointee(const CallBase *call,
                                             const DenseMap<const Value *, const DIType *> &localTypes) {
  if (const Function *callee = call->getCalledFunction()) {
    if (const DISubprogram *sub = callee->getSubprogram(); sub && sub->getType()) {
      const DITypeArray types = sub->getType()->getTypeArray();
      if (types.size() > 0) {
        if (const DIType *pointee = resolvePointeeDIType(types[0])) return pointee;
      }
    }
  }
  for (const User *user : call->users()) {
    if (const auto *st = dyn_cast<StoreInst>(user); st && st->getValueOperand() == call) {
      if (auto found = localTypes.find(st->getPointerOperand()); found != localTypes.end()) {
        if (const DIType *pointee = resolvePointeeDIType(found->second)) return pointee;
      }
    }
  }
  return nullptr;
}

static void instrumentCallResultAtomicInit(const Module &module, Function &function, CallBase *call,
                                           const DILocation *location,
                                           const DenseMap<const Value *, const DIType *> &localTypes,
                                           const ObserverHooks &hooks, ObserverEmitter &emitter) {
  if (module.getDataLayout().getPointerTypeSizeInBits(call->getType()) > 64) return;
  const DIType *pointee = lookupInitResultPointee(call, localTypes);
  if (!pointee) return;
  SmallVector<AtomicFieldOffset, 8> fields;
  collectAtomicFields(pointee, fields);
  if (fields.empty()) return;

  Instruction *insertion = nullptr;
  if (auto *invoke = dyn_cast<InvokeInst>(call)) {
    BasicBlock *normalDest = invoke->getNormalDest();
    if (normalDest->getSinglePredecessor()) insertion = normalDest->getTerminator();
  } else {
    insertion = call->getNextNode();
    while (insertion) {
      if (auto *c = dyn_cast<CallInst>(insertion); c && c->getCalledFunction() &&
          c->getCalledFunction()->getName().starts_with("__wl_")) {
        insertion = insertion->getNextNode();
        continue;
      }
      break;
    }
  }
  if (!insertion) return;

  IRBuilder<> check(insertion);
  Value *guard = check.CreateIsNotNull(check.CreateFreeze(call));
  if (const Function *callee = call->getCalledFunction(); callee && callee->getName() == "calloc" &&
      call->arg_size() == 2 && call->getArgOperand(0)->getType()->isIntegerTy() &&
      call->getArgOperand(1)->getType()->isIntegerTy()) {
    uint64_t maxEnd = 0;
    for (const AtomicFieldOffset &field : fields) {
      maxEnd = std::max(maxEnd, field.offset + field.width);
    }
    Value *nmemb = check.CreateZExtOrTrunc(check.CreateFreeze(call->getArgOperand(0)), hooks.u64);
    Value *elemSize = check.CreateZExtOrTrunc(check.CreateFreeze(call->getArgOperand(1)), hooks.u64);
    Value *mulRes = check.CreateIntrinsic(Intrinsic::umul_with_overflow, {hooks.u64}, {nmemb, elemSize});
    Value *totalBytes = check.CreateExtractValue(mulRes, 0);
    Value *overflow = check.CreateExtractValue(mulRes, 1);
    Value *noOverflow = check.CreateNot(overflow);
    Value *fits = check.CreateICmpUGE(totalBytes, ConstantInt::get(hooks.u64, maxEnd));
    guard = check.CreateAnd(guard, check.CreateAnd(noOverflow, fits));
  }
  Instruction *thenTerm = SplitBlockAndInsertIfThen(guard, insertion, false);
  IRBuilder<> body(thenTerm);
  emitAtomicInitWrites(body, call, fields, function, location->getLine(), location->getColumn(),
    hooks, emitter, false);
}

static void instrumentMemIntrinsicAtomicInit(const Module &module, const Function &function,
                                             const MemIntrinsic *mem, const DILocation *location,
                                             Instruction *insertion,
                                             const DenseMap<const Value *, const DIType *> &localTypes,
                                             const ObserverConfig &config, const ObserverHooks &hooks,
                                             ObserverEmitter &emitter) {
  if (config.atomicOnly || config.focusedLines) return;
  const auto *constLen = dyn_cast<ConstantInt>(mem->getLength());
  if (!constLen || constLen->isZero()) return;
  const uint64_t copyLen = constLen->getZExtValue();
  const DataLayout &dl = module.getDataLayout();

  auto resolveDITypeAtPtr = [&](const Value *ptr) -> const DIType * {
    if (!ptr) return nullptr;
    APInt offset(dl.getIndexTypeSizeInBits(ptr->getType()), 0);
    const Value *base = ptr->stripAndAccumulateConstantOffsets(dl, offset, true);
    if (!offset.isZero()) return nullptr;
    if (auto found = localTypes.find(base); found != localTypes.end()) return found->second;
    if (const auto *load = dyn_cast<LoadInst>(base)) {
      if (auto found = localTypes.find(load->getPointerOperand()); found != localTypes.end()) {
        return resolvePointeeDIType(found->second);
      }
    }
    return nullptr;
  };

  const DIType *ty = resolveDITypeAtPtr(mem->getRawDest());
  if (!ty) {
    if (const auto *transfer = dyn_cast<MemTransferInst>(mem)) ty = resolveDITypeAtPtr(transfer->getRawSource());
  }
  if (!ty) return;
  SmallVector<AtomicFieldOffset, 8> fields;
  collectAtomicFields(ty, fields);
  SmallVector<AtomicFieldOffset, 8> bounded;
  for (const AtomicFieldOffset &f : fields) {
    if (f.offset + f.width <= copyLen) bounded.push_back(f);
  }
  if (bounded.empty()) return;
  IRBuilder<> after(insertion);
  emitAtomicInitWrites(after, mem->getRawDest(), bounded, function, location->getLine(),
    location->getColumn(), hooks, emitter, false);
}

static void instrumentGlobalAtomicInitializers(Module &module, const ObserverConfig &config,
                                               const ObserverHooks &hooks, ObserverEmitter &emitter,
                                               const SmallVectorImpl<GlobalAtomicLocation> &observedGlobals) {
  if (config.atomicOnly || config.focusedLines) return;
  const DataLayout &dl = module.getDataLayout();
  SmallVector<GlobalAtomicLocation, 16> locations(observedGlobals.begin(), observedGlobals.end());
  for (GlobalVariable &gv : module.globals()) {
    if (!gv.hasInitializer() || gv.isConstant() || gv.isThreadLocal()) continue;
    SmallVector<DIGlobalVariableExpression *, 2> gves;
    gv.getDebugInfo(gves);
    const uint64_t totalSize = dl.getTypeAllocSize(gv.getValueType());
    for (const DIGlobalVariableExpression *gve : gves) {
      const DIGlobalVariable *digv = gve ? gve->getVariable() : nullptr;
      if (!digv || !digv->getType()) continue;
      SmallVector<AtomicFieldOffset, 8> fields;
      collectAtomicFields(digv->getType(), fields);
      for (const AtomicFieldOffset &f : fields) {
        if (f.offset + f.width <= totalSize) locations.push_back({&gv, f.offset, f.width});
      }
    }
  }
  if (locations.empty()) return;
  std::sort(locations.begin(), locations.end(), [](const GlobalAtomicLocation &a, const GlobalAtomicLocation &b) {
    if (a.global != b.global) return a.global < b.global;
    if (a.offset != b.offset) return a.offset < b.offset;
    return a.width < b.width;
  });
  locations.erase(std::unique(locations.begin(), locations.end(),
    [](const GlobalAtomicLocation &a, const GlobalAtomicLocation &b) {
      return a.global == b.global && a.offset == b.offset && a.width == b.width;
    }), locations.end());

  Function *mainFn = nullptr;
  const DISubprogram *mainSub = nullptr;
  Function *fallbackAuthored = nullptr;
  const DISubprogram *fallbackSub = nullptr;
  for (Function &fn : module) {
    if (fn.isDeclaration() || fn.getName().starts_with("__witnesslane_check_eq_")) continue;
    const auto *sub = fn.getSubprogram();
    if (!sub || !config.sourceMatches(sub->getFile())) continue;
    if (!fallbackAuthored) { fallbackAuthored = &fn; fallbackSub = sub; }
    if (config.isC ? fn.getName() == "main" : sub->getName() == "main") {
      mainFn = &fn;
      mainSub = sub;
      break;
    }
  }

  auto findAuthoredLineCol = [&](const Function &fn, const DISubprogram *sub) -> std::pair<unsigned, unsigned> {
    for (const BasicBlock &bb : fn) {
      for (const Instruction &inst : bb) {
        const DILocation *loc = inst.getDebugLoc().get();
        if (loc && config.sourceMatches(loc->getFile()) && loc->getLine() > 0 && loc->getColumn() > 0) {
          return {loc->getLine(), loc->getColumn()};
        }
      }
    }
    return {sub->getLine() ? sub->getLine() : 1U, 1U};
  };

  if (mainFn && mainSub) {
    auto [line, col] = findAuthoredLineCol(*mainFn, mainSub);
    Instruction *insertion = &*mainFn->getEntryBlock().getFirstNonPHIOrDbgOrAlloca();
    IRBuilder<> entry(insertion);
    for (const GlobalAtomicLocation &loc : locations) {
      SmallVector<AtomicFieldOffset, 1> single{{loc.offset, loc.width}};
      emitAtomicInitWrites(entry, loc.global, single, *mainFn, line, col, hooks, emitter, true);
    }
    return;
  }

  if (!fallbackAuthored || !fallbackSub) return;
  auto [line, col] = findAuthoredLineCol(*fallbackAuthored, fallbackSub);
  LLVMContext &ctx = module.getContext();
  auto *initFn = Function::Create(FunctionType::get(Type::getVoidTy(ctx), false),
    GlobalValue::InternalLinkage, "__wl_init_global_atomics", &module);
  BasicBlock *bb = BasicBlock::Create(ctx, "entry", initFn);
  IRBuilder<> body(bb);
  for (const GlobalAtomicLocation &loc : locations) {
    SmallVector<AtomicFieldOffset, 1> single{{loc.offset, loc.width}};
    emitAtomicInitWrites(body, loc.global, single, *fallbackAuthored, line, col, hooks, emitter, true);
  }
  body.CreateRetVoid();
  appendToGlobalCtors(module, initFn, 65535);
}

// Returns true if the instruction was handled as a pthread/barrier call and should skip further hooks
bool instrumentCallControlAndSync(Module &module, Function &function, CallBase *call, const DILocation *location,
                                  const ObserverConfig &config, const ObserverHooks &hooks,
                                  const DenseMap<const CallBase *, unsigned> &rustCustody,
                                  const DenseMap<const CallBase *, ClosedMutexDecision> &closedDecisions,
                                  std::unique_ptr<DominatorTree> &pthreadDominators, unsigned &pthreadWork,
                                  ObserverEmitter &emitter) {
  if (!call) return false;
  if (config.isRust && (isa<CallInst>(call) || isa<InvokeInst>(call)) && !call->getCalledFunction() &&
      !isa<InlineAsm>(call->getCalledOperand()) &&
      !isa<Function>(call->getCalledOperand()->stripPointerCasts()) &&
      call->getCalledOperand()->getType()->isPointerTy() &&
      module.getDataLayout().getPointerTypeSizeInBits(call->getCalledOperand()->getType()) <= 64) {
    unsigned id = emitter.site("indirect-call", function, location->getLine(), location->getColumn(), -1, false, false);
    IRBuilder<> before(call);
    Value *target = before.CreateFreeze(call->getCalledOperand());
    call->setCalledOperand(target);
    before.CreateCall(hooks.indirectCall, {ConstantInt::get(hooks.u32, id), before.CreatePtrToInt(target, hooks.u64)});
  }
  {
    Function *target = call->getCalledFunction();
    FunctionType *type = call->getFunctionType();
    const bool named = target && target->isDeclaration() &&
      (target->getName() == "dlopen" || target->getName() == "dlmopen");
    const bool namespaced = named && target->getName() == "dlmopen";
    const unsigned offset = namespaced ? 1 : 0;
    if (named && (isa<CallInst>(call) || isa<InvokeInst>(call)) && call->arg_size() == 2 + offset &&
        !type->isVarArg() && type->getReturnType()->isPointerTy() &&
        (!namespaced || type->getParamType(0)->isIntegerTy(64)) && type->getParamType(offset)->isPointerTy() &&
        type->getParamType(offset + 1)->isIntegerTy(32)) {
      unsigned id = emitter.site("module-load", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", target->getName());
      IRBuilder<> before(call);
      Value *namespaceId = namespaced ? before.CreateFreeze(call->getArgOperand(0)) : ConstantInt::get(hooks.u64, 0);
      before.CreateCall(hooks.moduleLoad, {ConstantInt::get(hooks.u32, id), ConstantInt::get(hooks.u32, 0), namespaceId});
      Instruction *next = nullptr;
      if (auto *direct = dyn_cast<CallInst>(call)) next = direct->getNextNode();
      else if (auto *invoke = dyn_cast<InvokeInst>(call); invoke && invoke->getNormalDest()->getSinglePredecessor())
        next = &*invoke->getNormalDest()->getFirstInsertionPt();
      if (next) {
        IRBuilder<> after(next);
        Value *success = after.CreateIsNotNull(after.CreateFreeze(call));
        after.CreateCall(hooks.moduleLoad, {ConstantInt::get(hooks.u32, id), ConstantInt::get(hooks.u32, 1), after.CreateZExt(success, hooks.u64)});
      }
    }
  }
  if (auto found = closedDecisions.find(call); found != closedDecisions.end()) {
    const ClosedMutexDecision &decision = found->second;
    if (decision.peerClosed) {
      unsigned id = emitter.site("pthread", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", decision.operation, false, "", "", 0, nullptr, "", 0, "c-malloc", "", true);
      observePthreadCall(*call, module, decision.operation, "g-r-pthread-" + std::to_string(id),
        true, false, false, false);
    } else {
      unsigned id = emitter.site("pthread", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", decision.operation, false, "", "", 0, nullptr, decision.closedSite);
      observePthreadCall(*call, module, decision.operation, "g-c-pthread-" + std::to_string(id),
        true, false, decision.closedDynamic, decision.popSiteArg);
    }
    return true;
  }
  PthreadTarget target = pthreadTarget(*call, pthreadDominators, pthreadWork);
  StringRef barrier = pthreadBarrierOperation(target.function);
  if (!barrier.empty()) {
    if (target.resolved && supportedPthreadBarrierCall(*call, *target.function, barrier)) {
      unsigned id = emitter.site("pthread-barrier", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", barrier);
      std::string name = std::string(config.isRust ? "g-r-pthread-barrier-" : "g-c-pthread-barrier-") + std::to_string(id);
      observePthreadCall(*call, module, barrier, name);
    } else emitter.skip(function, location->getLine(), location->getColumn(), barrier, "unsupported-operation");
    return true;
  }
  StringRef operation = pthreadMutexOperation(target.function);
  if (!operation.empty()) {
    if (target.resolved && supportedPthreadCall(*call, *target.function, operation)) {
      // Calls already routed through C source wrappers have a different target symbol
      const unsigned group = rustCustody.lookup(call);
      unsigned id = emitter.site("pthread", function, location->getLine(), location->getColumn(), -1,
        false, false, 0, "", "", operation, false, "", "", 0, nullptr, "", group);
      std::string name = std::string(config.isRust ? "g-r-pthread-" : "g-c-pthread-") + std::to_string(id);
      observePthreadCall(*call, module, operation, name, false, group && operation == "pthread_mutex_init");
    } else emitter.skip(function, location->getLine(), location->getColumn(), operation, "unsupported-operation");
    return true;
  }
  return false;
}

void instrumentComparisonCallsiteAndAssert(Module &module, Function &function, Instruction *instruction, CallBase *call,
                                           const DILocation *location, ObserverConfig &config, const ObserverHooks &hooks,
                                           ObserverEmitter &emitter) {
  if (auto *comparison = dyn_cast<ICmpInst>(instruction); comparison &&
      !config.atomicOnly && (!config.focusedLines || config.lines.count(location->getLine())) &&
      storedComparison(*comparison)) {
    Type *operand = comparison->getOperand(0)->getType();
    unsigned bits = operand->isIntegerTy() ? operand->getIntegerBitWidth() : 0;
    Instruction *nextInstruction = comparison->getNextNode();
    if ((bits == 8 || bits == 16 || bits == 32 || bits == 64) && nextInstruction) {
      IRBuilder<> after(nextInstruction);
      unsigned id = emitter.site("comparison", function, location->getLine(), location->getColumn(), -1,
        false, false, bits / 8, "", "", "", false, ICmpInst::getPredicateName(comparison->getPredicate()));
      auto extend = [&](Value *value) { return after.CreateZExtOrTrunc(after.CreateFreeze(value), hooks.u64); };
      after.CreateCall(hooks.predicate, {ConstantInt::get(hooks.u32, id), ConstantInt::get(hooks.u32, bits / 8),
        ConstantInt::get(hooks.u32, comparisonCode(comparison->getPredicate())), extend(comparison->getOperand(0)),
        extend(comparison->getOperand(1)), after.CreateZExt(after.CreateFreeze(comparison), hooks.u32)});
    }
  }
  if (auto *direct = dyn_cast<CallInst>(instruction); direct && !config.atomicOnly &&
      (!config.focusedLines || config.lines.count(location->getLine()))) {
    Function *target = direct->getCalledFunction();
    DISubprogram *origin = target ? target->getSubprogram() : nullptr;
    if (target && !target->isDeclaration() && !target->isInterposable() && origin && config.sourceMatches(origin->getFile()) &&
        !origin->getName().empty() && origin->getLine() && !direct->isMustTailCall()) {
      unsigned bits = direct->getType()->isIntegerTy() ? direct->getType()->getIntegerBitWidth() : 0;
      unsigned width = bits == 8 || bits == 16 || bits == 32 || bits == 64 ? bits / 8 : 0;
      IRBuilder<> before(direct);
      unsigned id = emitter.site("callsite", function, location->getLine(), location->getColumn(), -1,
        false, false, width, "", "", "", false, "", origin->getName(), origin->getLine());
      before.CreateCall(hooks.callsite, {ConstantInt::get(hooks.u32, id)});
    }
  }
  if (call && !location->getInlinedAt()) {
    Function *target = call->getCalledFunction();
    if (target && target->isDeclaration() && target->getName() == "__assert_fail" && call->arg_size() == 4) {
      LLVMContext &context = module.getContext();
      for (auto &assertion : config.assertions) {
        if (assertion.line != location->getLine() || assertion.column != location->getColumn()) continue;
        if (assertion.emitted) report_fatal_error("assertion compiler location is ambiguous");
        IRBuilder<> before(instruction);
        auto event = module.getOrInsertFunction("witness_event", Type::getVoidTy(context), hooks.u32,
          PointerType::get(context, 0), hooks.u64, hooks.u64);
        const std::string name = "g-c-assert-" + std::to_string(assertion.offset);
        before.CreateCall(event, {ConstantInt::get(hooks.u32, 11), before.CreateGlobalString(name),
          ConstantInt::get(hooks.u64, 0), ConstantInt::get(hooks.u64, 1)});
        assertion.emitted = true;
      }
    }
  }
}

// Invokes publish observations only along the normal return edge
Instruction *afterNormalReturn(Instruction *instruction) {
  Instruction *insertion = instruction->getNextNode();
  if (auto *invoke = dyn_cast<InvokeInst>(instruction)) {
    BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
    insertion = edge ? edge->getTerminator() : nullptr;
  }
  return insertion;
}

// Matches WITNESS_POINTER_VALUE in native/recorder/witness.h
constexpr uint32_t witnessPointerValue = 13;

// These markers share the normal event pipe. They never replace a lock or a callback
static void syncMarker(Instruction *point, Value *address, StringRef operation, const DILocation &location,
                       ObserverEmitter &emitter) {
  IRBuilder<> builder(point);
  auto *module = point->getModule();
  unsigned id = emitter.site("sync", *point->getFunction(), location.getLine(), location.getColumn(),
                             -1, false, false, 0, "", "", operation);
  const bool pthread = StringRef(emitter.language) == "c";
  const char *prefix = pthread ? "g-c-sync-" : "g-r-sync-";
  auto *site = builder.CreateGlobalString(prefix + std::to_string(id));
  if (pthread) {
    auto hook = module->getOrInsertFunction("__wl_pthread_sync", builder.getVoidTy(),
                                            builder.getPtrTy(), builder.getPtrTy());
    builder.CreateCall(hook, {site, address});
    return;
  }
  auto event = module->getOrInsertFunction("witness_event", builder.getVoidTy(), builder.getInt32Ty(),
    builder.getPtrTy(), builder.getInt64Ty(), builder.getInt64Ty());
  builder.CreateCall(event, {builder.getInt32(witnessPointerValue), site, builder.CreatePtrToInt(address, builder.getInt64Ty()),
    builder.getInt64(0)});
}

// A private, statically initialized object with no escaping uses cannot be replaced
// between acquisitions. Reject aliases and reinitialization before emitting any sites
static void observeStaticSync(GlobalVariable &object, const ObserverConfig &config, ObserverEmitter &emitter) {
  if (!object.hasLocalLinkage() || object.isThreadLocal() || object.isConstant() || !object.hasInitializer() ||
      !object.getInitializer()->isNullValue() || object.use_empty()) return;
  SmallVector<CallInst *, 8> calls;
  Function *initializer = nullptr;
  for (User *user : object.users()) {
    auto *call = dyn_cast<CallInst>(user);
    auto *target = call ? call->getCalledFunction() : nullptr;
    auto *loc = call ? call->getDebugLoc().get() : nullptr;
    if (!target || !target->isDeclaration() || !loc || !config.sourceMatches(loc->getFile()) ||
        !supportedPthreadCall(*call, *target, target->getName()) || call->getArgOperand(0) != &object) return;
    StringRef name = target->getName();
    if (name == "pthread_once") {
      auto *fn = dyn_cast<Function>(call->getArgOperand(1));
      if (!fn || !fn->hasLocalLinkage() || !fn->getReturnType()->isVoidTy() || !fn->arg_empty() ||
          fn->isVarArg() || fn->getCallingConv() != CallingConv::C || (initializer && fn != initializer)) return;
      initializer = fn;
    } else if (name != "pthread_rwlock_rdlock" && name != "pthread_rwlock_wrlock" &&
               name != "pthread_rwlock_unlock" && name != "pthread_rwlock_destroy") return;
    calls.push_back(call);
  }
  if (initializer) {
    // The callback's normal return publishes the writes, even if another caller
    // returns from pthread_once before the initializing thread resumes
    if (llvm::any_of(calls, [](CallInst *call) { return call->getCalledFunction()->getName() != "pthread_once"; }) ||
        llvm::any_of(initializer->users(), [&](const User *user) {
          auto *call = dyn_cast<CallInst>(user);
          return !call || call->getCalledFunction() != calls.front()->getCalledFunction() || call->getArgOperand(0) != &object;
        })) return;
    // No instruction may separate a musttail call from its return
    for (BasicBlock &block : *initializer)
      if (block.getTerminatingMustTailCall()) return;
    for (BasicBlock &block : *initializer) {
      auto *ret = dyn_cast<ReturnInst>(block.getTerminator());
      if (ret) syncMarker(ret, &object, "publish", *calls.front()->getDebugLoc(), emitter);
    }
  }
  for (auto *call : calls) {
    StringRef name = call->getCalledFunction()->getName();
    if (name == "pthread_rwlock_destroy") continue;
    auto &location = *call->getDebugLoc();
    // Release before the actual unlock, then confirm its status on the same thread
    if (name == "pthread_rwlock_unlock") syncMarker(call, &object, "unlock", location, emitter);
    auto *after = call->getNextNode();
    IRBuilder<> builder(after);
    auto *address = builder.CreateSelect(builder.CreateIsNull(call), &object,
                                         ConstantPointerNull::get(object.getType()));
    StringRef op = initializer ? "once" : name == "pthread_rwlock_rdlock" ? "read" :
      name == "pthread_rwlock_wrlock" ? "write" : "unlock-end";
    syncMarker(after, address, op, location, emitter);
  }
}

static void observeMutexBorrow(CallBase &call, uint64_t offset, const DILocation &location, ObserverEmitter &emitter) {
  auto *after = afterNormalReturn(&call);
  if (!after) return;
  IRBuilder<> before(&call);
  auto *word = before.CreateConstGEP1_64(before.getInt8Ty(), call.getArgOperand(0), offset);
  auto *address = before.CreatePtrToInt(word, before.getInt64Ty());
  auto event = call.getModule()->getOrInsertFunction("witness_event", before.getVoidTy(), before.getInt32Ty(),
    before.getPtrTy(), before.getInt64Ty(), before.getInt64Ty());
  auto mark = [&](Instruction *point, StringRef operation) {
    unsigned id = emitter.site("mutex-borrow", *call.getFunction(), location.getLine(), location.getColumn(),
                               -1, false, false, 0, "", "", operation);
    IRBuilder<> builder(point);
    auto *site = builder.CreateGlobalString("g-r-mutex-borrow-" + std::to_string(id));
    // WITNESS_POINTER_VALUE carries the borrowed address without inventing a lock operation
    builder.CreateCall(event, {builder.getInt32(witnessPointerValue), site, address, builder.getInt64(0)});
  };
  mark(&call, "begin");
  mark(after, "end");
}

// A barrier can move after construction. Read only its immutable participant count
// at the live borrow, using the qualified compiler's description of std::sync::Barrier
static std::optional<uint64_t> rustBarrierCountOffset(Module &module) {
  DebugInfoFinder debug;
  debug.processModule(module);
  for (const DIType *type : debug.types()) {
    const auto *barrier = dyn_cast<DICompositeType>(type);
    if (!barrier || barrier->getName() != "Barrier") continue;
    const auto *ns = dyn_cast_or_null<DINamespace>(barrier->getScope());
    const auto *sync = ns ? dyn_cast_or_null<DINamespace>(ns->getScope()) : nullptr;
    const auto *standard = sync ? dyn_cast_or_null<DINamespace>(sync->getScope()) : nullptr;
    if (!standard || standard->getName() != "std" || sync->getName() != "sync" || ns->getName() != "barrier") continue;
    for (const DINode *item : barrier->getElements()) {
      const auto *field = dyn_cast<DIDerivedType>(item);
      if (field && field->getTag() == dwarf::DW_TAG_member && field->getName() == "num_threads" &&
          field->getBaseType() && field->getBaseType()->getName() == "usize" && field->getSizeInBits() == 64 &&
          field->getOffsetInBits() % 64 == 0 && barrier->getSizeInBits() >= 64 &&
          field->getOffsetInBits() <= barrier->getSizeInBits() - 64) return field->getOffsetInBits() / 8;
    }
  }
  return std::nullopt;
}

static void observeRustBarriers(Module &module, const ObserverConfig &config, ObserverEmitter &emitter) {
  for (Function &wait : module) {
    // The wait body lives in precompiled std, so the declaration has no DISubprogram
    if (!wait.isDeclaration() || !wait.getName().ends_with("7Barrier4wait") ||
        demangle(wait.getName().str()) != "<std::sync::barrier::Barrier>::wait") continue;
    auto offset = rustBarrierCountOffset(module);
    for (User *user : wait.users()) {
      auto *call = dyn_cast<CallBase>(user);
      const auto *location = call ? call->getDebugLoc().get() : nullptr;
      if (!call || !location || !config.sourceMatches(location->getFile())) {
        emitter.skip(wait, 0, 0, "rust-barrier-wait", "unsupported-operation");
        continue;
      }
      if (call->getCalledFunction() != &wait || (!isa<CallInst>(call) && !isa<InvokeInst>(call)) || call->isMustTailCall() ||
          !offset || call->arg_size() != 1 || !call->getArgOperand(0)->getType()->isPointerTy() ||
          call->getParamAlign(0).valueOrOne() < Align(8) || !call->getType()->isIntegerTy(1) ||
          !call->hasRetAttr(Attribute::ZExt)) {
        emitter.skip(*call->getFunction(), location->getLine(), location->getColumn(), "rust-barrier-wait", "unsupported-operation");
        continue;
      }
      auto *after = afterNormalReturn(call);
      if (!after) {
        emitter.skip(*call->getFunction(), location->getLine(), location->getColumn(), "rust-barrier-wait", "unsupported-control-flow");
        continue;
      }
      unsigned id = emitter.site("rust-barrier", *call->getFunction(), location->getLine(), location->getColumn(),
                                 -1, false, false, 0, "", "", "rust-barrier-wait");
      IRBuilder<> before(call);
      auto *address = call->getArgOperand(0);
      auto *site = before.CreateGlobalString("g-r-rust-barrier-" + std::to_string(id));
      auto *count = before.CreateLoad(before.getInt64Ty(), before.CreateConstGEP1_64(before.getInt8Ty(), address, *offset));
      auto arrive = module.getOrInsertFunction("__wl_rust_barrier_arrive", before.getVoidTy(),
                                               before.getPtrTy(), before.getPtrTy(), before.getInt64Ty());
      auto leave = module.getOrInsertFunction("__wl_rust_barrier_leave", before.getVoidTy(),
                                              before.getPtrTy(), before.getPtrTy(), before.getInt32Ty());
      before.CreateCall(arrive, {site, address, count});
      IRBuilder<> returned(after);
      // Preserve the user's BarrierWaitResult and map the unique leader to the serial return
      returned.CreateCall(leave, {site, address, returned.CreateSExt(call, returned.getInt32Ty())});
    }
  }
}

void instrumentRustAtomicCall(const Module &module, const Function &function, Instruction *instruction, CallBase *call,
                              const DILocation *location, StringRef rustMethod, bool rustBoolean, bool rustPointer,
                              bool rustCompare, bool rustLoad, bool rustStore, bool rustRmw,
                              const ObserverHooks &hooks, ObserverEmitter &emitter,
                              SmallVectorImpl<GlobalAtomicLocation> &observedGlobals) {
  auto *u32 = hooks.u32;
  auto *u64 = hooks.u64;
  if (rustCompare) {
    const bool weak = rustMethod == "compare_exchange_weak";
    auto *result = dyn_cast<StructType>(call->getType());
    if (call->arg_size() != 5 || !result || result->getNumElements() != 2 ||
        !call->getArgOperand(0)->getType()->isPointerTy() ||
        (!call->getArgOperand(1)->getType()->isIntegerTy() && !call->getArgOperand(1)->getType()->isPointerTy()) ||
        call->getArgOperand(1)->getType() != call->getArgOperand(2)->getType() ||
        !result->getElementType(0)->isIntegerTy() ||
        (result->getElementType(1) != call->getArgOperand(1)->getType() &&
         !(rustBoolean && call->getArgOperand(1)->getType()->isIntegerTy(1) && result->getElementType(1)->isIntegerTy(8)))) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-operation");
      return;
    }
    const unsigned bits = atomicValueBits(module.getDataLayout(), call->getArgOperand(1)->getType(), rustBoolean);
    const int successOrder = rustOrder(call->getArgOperand(3));
    const int failureOrder = rustOrder(call->getArgOperand(4));
    if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", rustPointer ? "unsupported-pointer" : "unsupported-width");
      return;
    }
    if (successOrder < 0 || failureOrder < 0 || failureOrder == 2 || failureOrder == 3) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-order");
      return;
    }
    // The decoder only returns codes from zero through four
    const unsigned successCode = static_cast<unsigned>(successOrder);
    const unsigned failureCode = static_cast<unsigned>(failureOrder);
    if (module.getDataLayout().getPointerTypeSizeInBits(call->getArgOperand(0)->getType()) > 64 ||
        module.getDataLayout().isNonIntegralPointerType(call->getArgOperand(0)->getType())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-pointer");
      return;
    }
    Instruction *insertion = instruction->getNextNode();
    if (auto *invoke = dyn_cast<InvokeInst>(instruction)) {
      BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
      insertion = edge ? edge->getTerminator() : nullptr;
    }
    if (!insertion) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-control-flow");
      return;
    }
    IRBuilder<> after(insertion);
    unsigned id = emitter.site("atomiccompareexchange", function, location->getLine(), location->getColumn(), -1,
      true, false, bits / 8, orderName(successCode), orderName(failureCode), "", weak,
      "", "", 0, call->getArgOperand(0));
    auto extend = [&](Value *value) { return atomicValue(after, value, u64); };
    auto *expected = extend(call->getArgOperand(1));
    // The pinned Rust ABI returns the Result discriminant and its old-value payload
    auto *discriminant = after.CreateFreeze(after.CreateExtractValue(call, 0));
    auto *oldValue = after.CreateExtractValue(call, 1);
    auto *oldBits = extend(oldValue);
    auto *success = after.CreateZExt(after.CreateICmpEQ(discriminant, ConstantInt::get(discriminant->getType(), 0)), u32);
    auto *address = after.CreatePtrToInt(after.CreateFreeze(call->getArgOperand(0)), u64);
    after.CreateCall(hooks.compare, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8), expected,
      extend(call->getArgOperand(2)), oldBits, address, success,
      ConstantInt::get(u32, successCode), ConstantInt::get(u32, failureCode), ConstantInt::get(u32, weak)});
    recordObservedGlobalAtomic(module, call->getArgOperand(0), bits / 8, observedGlobals);
    if (rustPointer) emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
    return;
  }
  const unsigned expectedArgs = rustLoad ? 2 : 3;
  Value *operand = !rustLoad && call->arg_size() > 1 ? call->getArgOperand(1) : nullptr;
  Value *value = rustStore ? operand : call;
  if (call->arg_size() != expectedArgs || !call->getArgOperand(0)->getType()->isPointerTy() ||
      !value || (!value->getType()->isIntegerTy() && !value->getType()->isPointerTy()) ||
      (rustRmw && operand->getType() != value->getType()) || (rustPointer && rustMethod != "swap")) {
    emitter.skip(function, location->getLine(), location->getColumn(), rustRmw ? "atomic-rmw" : rustLoad ? "load" : "store", "unsupported-operation");
    return;
  }
  const unsigned bits = atomicValueBits(module.getDataLayout(), value->getType(), rustBoolean);
  const int order = rustOrder(call->getArgOperand(expectedArgs - 1));
  const StringRef operation = rustRmw ? "atomic-rmw" : rustLoad ? "load" : "store";
  if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
    emitter.skip(function, location->getLine(), location->getColumn(), operation, rustPointer ? "unsupported-pointer" : "unsupported-width");
    return;
  }
  if (order < 0 || (rustLoad && (order == 2 || order == 3)) || (rustStore && (order == 1 || order == 3))) {
    emitter.skip(function, location->getLine(), location->getColumn(), operation, "unsupported-order");
    return;
  }
  // The decoder only returns codes from zero through four
  const unsigned orderCodeValue = static_cast<unsigned>(order);
  if (module.getDataLayout().getPointerTypeSizeInBits(call->getArgOperand(0)->getType()) > 64 ||
      module.getDataLayout().isNonIntegralPointerType(call->getArgOperand(0)->getType())) {
    emitter.skip(function, location->getLine(), location->getColumn(), operation, "unsupported-pointer");
    return;
  }
  Instruction *insertion = afterNormalReturn(instruction);
  if (!insertion) {
    emitter.skip(function, location->getLine(), location->getColumn(), rustRmw ? "atomic-rmw" : rustLoad ? "load" : "store", "unsupported-control-flow");
    return;
  }
  IRBuilder<> after(insertion);
  const bool exchange = rustMethod == "swap";
  const bool bitwiseOr = rustMethod == "fetch_or";
  const StringRef rmwOperationName = exchange ? "exchange" : bitwiseOr ? "fetch-or" : "fetch-add";
  unsigned id = emitter.site(rustRmw ? "atomicrmw" : rustLoad ? "valueread" : "valuewrite", function,
    location->getLine(), location->getColumn(), -1, true, false, bits / 8, orderName(orderCodeValue), "",
    rustRmw ? rmwOperationName : "", false, "", "", 0, call->getArgOperand(0));
  auto extend = [&](Value *input) { return atomicValue(after, input, u64); };
  auto *address = after.CreatePtrToInt(after.CreateFreeze(call->getArgOperand(0)), u64);
  if (rustRmw) {
    auto *old = after.CreateFreeze(call);
    auto *argument = after.CreateFreeze(operand);
    auto *result = exchange ? argument : bitwiseOr ? after.CreateOr(old, argument) : after.CreateAdd(old, argument);
    after.CreateCall(hooks.rmw, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
      ConstantInt::get(u32, exchange ? 0 : bitwiseOr ? 2 : 1), extend(argument), extend(old), extend(result),
      address, ConstantInt::get(u32, orderCodeValue)});
  } else {
    after.CreateCall(hooks.memory, {ConstantInt::get(u32, rustLoad ? 4 : 5), ConstantInt::get(u32, id),
      ConstantInt::get(u32, bits / 8), extend(value), address});
  }
  recordObservedGlobalAtomic(module, call->getArgOperand(0), bits / 8, observedGlobals);
  if (rustPointer) emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
}

static bool isNonEscapingLocalAlloca(const Value *ptr) {
  const auto *alloca = dyn_cast<AllocaInst>(ptr);
  if (!alloca) return false;
  for (const User *user : alloca->users()) {
    if (const auto *load = dyn_cast<LoadInst>(user)) {
      if (load->getPointerOperand() != alloca) return false;
    } else if (const auto *store = dyn_cast<StoreInst>(user)) {
      if (store->getPointerOperand() != alloca || store->getValueOperand() == alloca) return false;
    } else if (const auto *ii = dyn_cast<IntrinsicInst>(user)) {
      const auto id = ii->getIntrinsicID();
      if (id != Intrinsic::lifetime_start && id != Intrinsic::lifetime_end) return false;
    } else {
      return false;
    }
  }
  return true;
}

void instrumentAtomicAndMemory(const Module &module, const Function &function, Instruction *instruction, CallBase *call,
                               const DILocation *location, bool wrappedVolatile, Value *wrappedAddress,
                               Value *wrappedValue, unsigned wrappedKind, const ObserverConfig &config,
                               const ObserverHooks &hooks, ObserverEmitter &emitter,
                               const DenseMap<const Value *, const DIType *> &localTypes,
                               SmallVectorImpl<GlobalAtomicLocation> &observedGlobals) {
  auto *u32 = hooks.u32;
  auto *u64 = hooks.u64;
  StringRef rustMethod;
  bool rustBoolean = false, rustPointer = false, rustSupported = false;
  const bool rustAtomic = call && config.isRust &&
    rustAtomicMethod(*call, rustMethod, rustBoolean, rustPointer, rustSupported);
  const bool rustCompare = rustAtomic && (rustMethod == "compare_exchange" || rustMethod == "compare_exchange_weak");
  const bool rustLoad = rustAtomic && rustMethod == "load";
  const bool rustStore = rustAtomic && rustMethod == "store";
  const bool rustRmw = rustAtomic && (rustMethod == "swap" || rustMethod == "fetch_add" || rustMethod == "fetch_or");
  const bool rustUnknownRmw = rustAtomic && rustMethod.starts_with("fetch_") && rustMethod != "fetch_add" && rustMethod != "fetch_or";
  const bool fenceOperation = isa<FenceInst>(instruction) ||
    (call && config.isRust && rustFenceCall(*call));
  const bool compareOperation = isa<AtomicCmpXchgInst>(instruction) || rustCompare;
  const bool rmwOperation = isa<AtomicRMWInst>(instruction) || rustRmw || rustUnknownRmw;
  const bool loadOperation = isa<LoadInst>(instruction) || rustLoad || (wrappedVolatile && wrappedKind == 4);
  const bool storeOperation = isa<StoreInst>(instruction) || rustStore || (wrappedVolatile && wrappedKind == 5);
  const auto *atomicLoad = dyn_cast<LoadInst>(instruction);
  const auto *atomicStore = dyn_cast<StoreInst>(instruction);
  const bool atomicAccess = rustLoad || rustStore || (atomicLoad && atomicLoad->isAtomic()) || (atomicStore && atomicStore->isAtomic());
  // Record omitted locations as compile-time coverage without installing a hot-path hook
  if ((fenceOperation || compareOperation || rmwOperation || loadOperation || storeOperation) &&
      ((config.atomicOnly && !fenceOperation && !compareOperation && !rmwOperation && !atomicAccess) ||
       (config.focusedLines && config.lines.find(location->getLine()) == config.lines.end()))) {
    emitter.skip(function, location->getLine(), location->getColumn(),
      fenceOperation ? "atomic-fence" : compareOperation ? "compare-exchange" : rmwOperation ? "atomic-rmw" : loadOperation ? "load" : "store", "not-selected");
    return;
  }
  if (fenceOperation) {
    // Single-thread and compiler-only fences cannot publish between threads
    int order = -1;
    if (auto *fence = dyn_cast<FenceInst>(instruction)) {
      if (fence->getSyncScopeID() == SyncScope::System) order = static_cast<int>(orderCode(fence->getOrdering()));
    } else if (call->getCalledFunction()->getSubprogram()->getName() == "fence" &&
               call->arg_size() == 1 && call->getArgOperand(0)->getType()->isIntegerTy(8)) {
      order = rustOrder(call->getArgOperand(0));
    }
    Instruction *insertion = order > 0 ? afterNormalReturn(instruction) : nullptr;
    if (!insertion) {
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-fence",
        order > 0 ? "unsupported-control-flow" : "unsupported-operation");
      return;
    }
    unsigned id = emitter.site("atomicfence", function, location->getLine(), location->getColumn(),
      -1, true, false, 0, orderName(static_cast<unsigned>(order)));
    IRBuilder<>(insertion).CreateCall(hooks.fence, {ConstantInt::get(u32, id)});
    return;
  }
  if (rustAtomic && !rustSupported && (rustCompare || rustRmw || rustUnknownRmw || rustLoad || rustStore)) {
    emitter.skip(function, location->getLine(), location->getColumn(), rustCompare ? "compare-exchange" :
      rustRmw || rustUnknownRmw ? "atomic-rmw" : rustLoad ? "load" : "store", "unsupported-operation");
    return;
  }
  if (rustAtomic && rustMethod == "compare_and_swap") {
    emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-operation");
    return;
  }
  if (rustUnknownRmw) {
    emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-operation");
    return;
  }
  if (rustCompare || rustLoad || rustStore || rustRmw) {
    instrumentRustAtomicCall(module, function, instruction, call, location, rustMethod, rustBoolean, rustPointer,
      rustCompare, rustLoad, rustStore, rustRmw, hooks, emitter, observedGlobals);
    return;
  }

  Value *address = nullptr;
  Value *value = nullptr;
  bool isAtomic = false, isVolatile = false;
  StringRef ordering;
  unsigned kind = 0;
  if (auto *load = dyn_cast<LoadInst>(instruction)) {
    Type *ty = load->getType();
    const bool nonIntScalar = ty->isPointerTy() || ty->isFloatTy() || ty->isDoubleTy();
    if (!ty->isIntegerTy() && !(!load->isAtomic() && nonIntScalar) && !(load->isAtomic() && ty->isPointerTy())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "load", "non-integer");
      return;
    }
    if (!load->isAtomic() && !load->isVolatile() && (nonIntScalar || !config.focusedLines) &&
        isNonEscapingLocalAlloca(load->getPointerOperand())) {
      return;
    }
    address = load->getPointerOperand(); value = load; kind = 4;
    isAtomic = load->isAtomic(); isVolatile = load->isVolatile();
    if (isAtomic) ordering = toIRString(load->getOrdering());
  } else if (auto *store = dyn_cast<StoreInst>(instruction)) {
    Type *ty = store->getValueOperand()->getType();
    const bool nonIntScalar = ty->isPointerTy() || ty->isFloatTy() || ty->isDoubleTy();
    if (!ty->isIntegerTy() && !(!store->isAtomic() && nonIntScalar) && !(store->isAtomic() && ty->isPointerTy())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "store", "non-integer");
      return;
    }
    if (!store->isAtomic() && !store->isVolatile() && (nonIntScalar || !config.focusedLines) &&
        isNonEscapingLocalAlloca(store->getPointerOperand())) {
      return;
    }
    address = store->getPointerOperand(); value = store->getValueOperand(); kind = 5;
    isAtomic = store->isAtomic(); isVolatile = store->isVolatile();
    if (isAtomic) ordering = toIRString(store->getOrdering());
  } else if (auto *rmw = dyn_cast<AtomicRMWInst>(instruction)) {
    const bool exchange = rmw->getOperation() == AtomicRMWInst::Xchg;
    const bool add = rmw->getOperation() == AtomicRMWInst::Add;
    const bool bitwiseOr = rmw->getOperation() == AtomicRMWInst::Or;
    if ((!exchange && !add && !bitwiseOr) || rmw->getSyncScopeID() != SyncScope::System ||
        (!rmw->getValOperand()->getType()->isIntegerTy() &&
         !(exchange && rmw->getValOperand()->getType()->isPointerTy()))) {
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-operation");
      return;
    }
    const unsigned bits = atomicValueBits(module.getDataLayout(), rmw->getValOperand()->getType());
    if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-width");
      return;
    }
    if (module.getDataLayout().getPointerTypeSizeInBits(rmw->getPointerOperand()->getType()) > 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-pointer");
      return;
    }
    Instruction *insertion = rmw->getNextNode();
    if (!insertion) {
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-rmw", "unsupported-control-flow");
      return;
    }
    IRBuilder<> after(insertion);
    unsigned id = emitter.site("atomicrmw", function, location->getLine(), location->getColumn(), -1, true,
      rmw->isVolatile(), bits / 8, toIRString(rmw->getOrdering()), "", exchange ? "exchange" : bitwiseOr ? "fetch-or" : "fetch-add",
      false, "", "", 0, rmw->getPointerOperand());
    auto *operand = after.CreateFreeze(rmw->getValOperand());
    auto *observed = after.CreateFreeze(rmw);
    auto *result = exchange ? operand : bitwiseOr ? after.CreateOr(observed, operand) : after.CreateAdd(observed, operand);
    auto extend = [&](Value *input) { return atomicValue(after, input, u64); };
    auto *recordAddress = after.CreatePtrToInt(after.CreateFreeze(rmw->getPointerOperand()), u64);
    after.CreateCall(hooks.rmw, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
      ConstantInt::get(u32, exchange ? 0 : bitwiseOr ? 2 : 1), extend(operand), extend(observed), extend(result),
      recordAddress, ConstantInt::get(u32, orderCode(rmw->getOrdering()))});
    recordObservedGlobalAtomic(module, rmw->getPointerOperand(), bits / 8, observedGlobals);
    if (rmw->getValOperand()->getType()->isPointerTy())
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
    return;
  } else if (auto *compare = dyn_cast<AtomicCmpXchgInst>(instruction)) {
    if (compare->getSyncScopeID() != SyncScope::System ||
        (!compare->getCompareOperand()->getType()->isIntegerTy() && !compare->getCompareOperand()->getType()->isPointerTy())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-operation");
      return;
    }
    const unsigned bits = atomicValueBits(module.getDataLayout(), compare->getCompareOperand()->getType());
    if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-width");
      return;
    }
    if (module.getDataLayout().getPointerTypeSizeInBits(compare->getPointerOperand()->getType()) > 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-pointer");
      return;
    }
    Instruction *insertion = instruction->getNextNode();
    if (!insertion) {
      emitter.skip(function, location->getLine(), location->getColumn(), "compare-exchange", "unsupported-control-flow");
      return;
    }
    IRBuilder<> after(insertion);
    unsigned id = emitter.site("atomiccompareexchange", function, location->getLine(), location->getColumn(), -1,
      true, compare->isVolatile(), bits / 8, toIRString(compare->getSuccessOrdering()), toIRString(compare->getFailureOrdering()),
      "", compare->isWeak(), "", "", 0, compare->getPointerOperand());
    auto *oldValue = after.CreateExtractValue(compare, 0);
    auto *success = after.CreateExtractValue(compare, 1);
    auto extend = [&](Value *input) { return atomicValue(after, input, u64); };
    auto *recordAddress = after.CreatePtrToInt(after.CreateFreeze(compare->getPointerOperand()), u64);
    after.CreateCall(hooks.compare, {ConstantInt::get(u32, id), ConstantInt::get(u32, bits / 8),
      extend(compare->getCompareOperand()), extend(compare->getNewValOperand()), extend(oldValue), recordAddress,
      after.CreateZExt(after.CreateFreeze(success), u32), ConstantInt::get(u32, orderCode(compare->getSuccessOrdering())),
      ConstantInt::get(u32, orderCode(compare->getFailureOrdering())), ConstantInt::get(u32, compare->isWeak())});
    recordObservedGlobalAtomic(module, compare->getPointerOperand(), bits / 8, observedGlobals);
    if (compare->getCompareOperand()->getType()->isPointerTy())
      emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
    return;
  } else if (auto *mem = dyn_cast<MemIntrinsic>(instruction)) {
    if (config.atomicOnly || (config.focusedLines && config.lines.find(location->getLine()) == config.lines.end())) {
      emitter.skip(function, location->getLine(), location->getColumn(), "memory-intrinsic", "not-selected");
      return;
    }
    Value *dest = mem->getRawDest();
    Value *len = mem->getLength();
    const DataLayout &dl = module.getDataLayout();
    if (!dest || !len || !dest->getType()->isPointerTy() || !len->getType()->isIntegerTy() ||
        dl.getPointerTypeSizeInBits(dest->getType()) > 64) {
      emitter.skip(function, location->getLine(), location->getColumn(), "memory-intrinsic", "unsupported-operation");
      return;
    }
    if (auto *transfer = dyn_cast<MemTransferInst>(mem)) {
      Value *src = transfer->getRawSource();
      if (!src || !src->getType()->isPointerTy() || dl.getPointerTypeSizeInBits(src->getType()) > 64) {
        emitter.skip(function, location->getLine(), location->getColumn(), "memory-intrinsic", "unsupported-operation");
        return;
      }
    }
    Instruction *insertion = instruction->getNextNode();
    if (!insertion) {
      emitter.skip(function, location->getLine(), location->getColumn(), "memory-intrinsic", "unsupported-control-flow");
      return;
    }
    IRBuilder<> after(insertion);
    Value *lenU64 = after.CreateZExtOrTrunc(after.CreateFreeze(len), u64);
    const auto *constLen = dyn_cast<ConstantInt>(len);
    const uint64_t knownLen = constLen ? constLen->getZExtValue() : 0;
    const bool need8 = !constLen || knownLen >= 8;
    const bool need1 = !constLen || (knownLen > 0 && knownLen < 8);
    if (auto *transfer = dyn_cast<MemTransferInst>(mem)) {
      unsigned readId8 = need8 ? emitter.site("valueread", function, location->getLine(), location->getColumn(), -1,
        false, mem->isVolatile(), 8, "", "", "", false, "", "", 0, transfer->getRawSource()) : 0;
      unsigned readId1 = need1 ? emitter.site("valueread", function, location->getLine(), location->getColumn(), -1,
        false, mem->isVolatile(), 1, "", "", "", false, "", "", 0, transfer->getRawSource()) : 0;
      Value *srcAddr = after.CreatePtrToInt(after.CreateFreeze(transfer->getRawSource()), u64);
      after.CreateCall(hooks.memRange, {ConstantInt::get(u32, 4), ConstantInt::get(u32, readId8),
        ConstantInt::get(u32, readId1), srcAddr, lenU64});
    }
    unsigned writeId8 = need8 ? emitter.site("valuewrite", function, location->getLine(), location->getColumn(), -1,
      false, mem->isVolatile(), 8, "", "", "", false, "", "", 0, dest) : 0;
    unsigned writeId1 = need1 ? emitter.site("valuewrite", function, location->getLine(), location->getColumn(), -1,
      false, mem->isVolatile(), 1, "", "", "", false, "", "", 0, dest) : 0;
    Value *destAddr = after.CreatePtrToInt(after.CreateFreeze(dest), u64);
    after.CreateCall(hooks.memRange, {ConstantInt::get(u32, 5), ConstantInt::get(u32, writeId8),
      ConstantInt::get(u32, writeId1), destAddr, lenU64});
    instrumentMemIntrinsicAtomicInit(module, function, mem, location, insertion, localTypes, config, hooks, emitter);
    return;
  } else if (wrappedVolatile) {
    address = wrappedAddress; value = wrappedValue; kind = wrappedKind;
    isVolatile = true;
  }
  if (!address) return;
  const bool systemScope = !isAtomic || (atomicLoad && atomicLoad->getSyncScopeID() == SyncScope::System) ||
                           (atomicStore && atomicStore->getSyncScopeID() == SyncScope::System);
  const bool supportedOrder = !isAtomic || ordering == "monotonic" || ordering == "seq_cst" ||
                              (kind == 4 && ordering == "acquire") || (kind == 5 && ordering == "release");
  if (isAtomic && (!systemScope || !supportedOrder)) {
    emitter.skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-operation");
    return;
  }
  if (module.getDataLayout().getPointerTypeSizeInBits(address->getType()) > 64) {
    emitter.skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-pointer");
    return;
  }
  const unsigned bits = atomicValueBits(module.getDataLayout(), value->getType());
  if (bits != 8 && bits != 16 && bits != 32 && bits != 64) {
    emitter.skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-width");
    return;
  }
  Instruction *insertion = instruction->getNextNode();
  if (auto *invoke = dyn_cast<InvokeInst>(instruction)) {
    // The normal edge is the only path where an invoked access completed
    BasicBlock *edge = SplitEdge(invoke->getParent(), invoke->getNormalDest());
    insertion = edge ? edge->getTerminator() : nullptr;
  }
  if (!insertion) {
    emitter.skip(function, location->getLine(), location->getColumn(), kind == 4 ? "load" : "store", "unsupported-control-flow");
    return;
  }
  IRBuilder<> after(insertion);
  unsigned id = emitter.site(kind == 4 ? "valueread" : "valuewrite", function, location->getLine(),
                     location->getColumn(), -1, isAtomic, isVolatile, bits / 8, ordering,
                     "", "", false, "", "", 0, address);
  // Reuse the original SSA value and address without another memory access
  auto *observed = atomicValue(after, value, u64);
  auto *observedAddress = after.CreatePtrToInt(after.CreateFreeze(address), u64);
  after.CreateCall(hooks.memory, {ConstantInt::get(u32, kind), ConstantInt::get(u32, id),
                   ConstantInt::get(u32, bits / 8), observed, observedAddress});
  if (isAtomic) recordObservedGlobalAtomic(module, address, bits / 8, observedGlobals);
  if (isAtomic && value->getType()->isPointerTy())
    emitter.skip(function, location->getLine(), location->getColumn(), "atomic-pointer-provenance", "unsupported-provenance");
}

// Only support layouts where &RwLock<T>, &inner and &inner.state identify the same
// word. Both guard drops already carry that exact pointer to the release operation
static const DICompositeType *rustRwlockBackend(const DICompositeType &lock) {
  auto firstField = [](const DICompositeType &type, StringRef name, unsigned bits) -> const DICompositeType * {
    for (const DINode *node : type.getElements()) {
      const auto *field = dyn_cast_or_null<DIDerivedType>(node);
      if (field && field->getTag() == dwarf::DW_TAG_member && field->getName() == name &&
          field->getOffsetInBits() == 0 && field->getSizeInBits() == bits && type.getSizeInBits() >= bits)
        return dyn_cast_or_null<DICompositeType>(field->getBaseType());
    }
    return nullptr;
  };
  const auto *inner = firstField(lock, "inner", 64);
  const auto *state = inner ? firstField(*inner, "state", 32) : nullptr;
  if (!isRustAtomicDIType(state) || state->getName() != "Atomic<u32>" || inner->getName() != "RwLock") return nullptr;
  return inner;
}

static bool rustRwlockFutex(const DISubprogram *sub, const DICompositeType *inner, StringRef method) {
  return sub && sub->getScope() == inner && sub->getName() == method &&
    rustStdFile(sub->getFile(), "library/std/src/sys/sync/rwlock/futex.rs");
}

// The pinned backend reserves the low 30 bits for readers or the exclusive owner
constexpr uint32_t rustRwlockWriter = (1U << 30) - 1;

static bool rustRwlockAcquire(Function &method, const DICompositeType *inner, bool write) {
  if (method.isDeclaration() || !method.hasLocalLinkage() || !method.getReturnType()->isVoidTy() ||
      method.arg_size() != 2 || !method.hasStructRetAttr() || !method.getArg(1)->getType()->isPointerTy()) return false;
  // The read helper blocks until ownership. The write fast path is inlined, and
  // only the normal return of the enclosing method also covers contended writers
  for (Instruction &instruction : method.getEntryBlock()) {
    auto *call = dyn_cast<CallInst>(&instruction);
    const auto *target = call ? call->getCalledFunction() : nullptr;
    if (!target || target->isDeclaration() || call->arg_empty() || call->getArgOperand(0) != method.getArg(1)) continue;
    if (!write && call->arg_size() == 1 && rustRwlockFutex(target->getSubprogram(), inner, "read")) return true;
    if (!write || call->arg_size() != 5 || !target->getSubprogram() ||
        target->getSubprogram()->getName() != "atomic_compare_exchange_weak<u32>" ||
        !constantEquals(call->getArgOperand(1), 0) || !constantEquals(call->getArgOperand(2), rustRwlockWriter) ||
        !constantEquals(call->getArgOperand(3), 2) || !constantEquals(call->getArgOperand(4), 0)) continue;
    for (auto *loc = call->getDebugLoc().get(); loc; loc = loc->getInlinedAt())
      if (rustRwlockFutex(loc->getScope()->getSubprogram(), inner, "write")) return true;
  }
  return false;
}

static AtomicRMWInst *rustRwlockRelease(Function &drop, const DICompositeType *inner, bool write) {
  if (drop.isDeclaration() || !drop.hasLocalLinkage() || drop.arg_size() != 1) return nullptr;
  AtomicRMWInst *release = nullptr;
  for (Instruction &instruction : drop.getEntryBlock()) {
    auto *rmw = dyn_cast<AtomicRMWInst>(&instruction);
    if (!rmw) continue;
    if (release || rmw->getOperation() != AtomicRMWInst::Sub || rmw->getOrdering() != AtomicOrdering::Release ||
        rmw->getSyncScopeID() != SyncScope::System || !rmw->getValOperand()->getType()->isIntegerTy(32) ||
        !constantEquals(rmw->getValOperand(), write ? rustRwlockWriter : 1)) return nullptr;
    for (auto *loc = rmw->getDebugLoc().get(); loc; loc = loc->getInlinedAt())
      if (rustRwlockFutex(loc->getScope()->getSubprogram(), inner, write ? "write_unlock" : "read_unlock"))
        release = rmw;
    if (!release) return nullptr;
  }
  return release;
}

static void observeRustRwlocks(Module &module, const ObserverConfig &config, ObserverEmitter &emitter) {
  if (config.focusedLines || config.atomicOnly) return;
  CallBase *scope = nullptr;
  const DICompositeType *lock = nullptr;
  // A single directly borrowed local supplies an authored location for the shared
  // drop bodies. The trace must also match each event to this live borrow's address
  for (Function &function : module) {
    const auto *sub = function.getSubprogram();
    if (!sub || !sub->getName().starts_with("scope<") || !rustStdFile(sub->getFile(), "library/std/src/thread/scoped.rs"))
      continue;
    // Source-installed sysroots use real paths without the commit in the filename
    if (!sub->getUnit() || !sub->getUnit()->getProducer().contains(rustCompilerCommit.take_front(9))) return;
    for (User *user : function.users()) {
      auto *call = dyn_cast<CallBase>(user);
      if (!call || call->getCalledFunction() != &function || (!isa<CallInst>(call) && !isa<InvokeInst>(call)) ||
          !call->getDebugLoc() || !config.sourceMatches(call->getDebugLoc()->getFile())) continue;
      DenseMap<const Value *, const DIType *> locals;
      collectLocalDITypes(*call->getFunction(), locals);
      const auto *type = scopedRustLockType(*call, locals, "&std::sync::poison::rwlock::RwLock<");
      if (!type) continue;
      if (scope) return;
      scope = call;
      lock = type;
    }
  }
  const auto *inner = lock ? rustRwlockBackend(*lock) : nullptr;
  if (!inner || lock->getTemplateParams().size() != 1) return;

  struct Mode {
    SmallVector<std::pair<CallBase *, Instruction *>, 4> acquisitions;
    AtomicRMWInst *release = nullptr;
    bool complete() const { return release ? !acquisitions.empty() : acquisitions.empty(); }
  } read, write;
  for (Function &function : module) {
    const auto *sub = function.getSubprogram();
    if (!sub || !rustStdFile(sub->getFile(), "library/std/src/sync/poison/rwlock.rs") ||
        sub->getRawTemplateParams() != lock->getRawTemplateParams()) continue;
    StringRef name = sub->getName();
    // Unobserved changes in guard mode or a second acquisition protocol could
    // otherwise pair a successful call with a different guard's release
    if (name.starts_with("downgrade<") || name.starts_with("try_read<") || name.starts_with("try_write<")) return;
    if (sub->getScope() == lock && (name.starts_with("read<") || name.starts_with("write<"))) {
      const bool exclusive = name.starts_with("write<");
      if (!rustRwlockAcquire(function, inner, exclusive)) return;
      for (User *user : function.users()) {
        auto *call = dyn_cast<CallBase>(user);
        if (!call || call->getCalledFunction() != &function || (!isa<CallInst>(call) && !isa<InvokeInst>(call)) ||
            call->arg_size() != 2 || !call->getArgOperand(1)->getType()->isPointerTy() ||
            call->isMustTailCall() || !call->getDebugLoc() || !config.sourceMatches(call->getDebugLoc()->getFile())) return;
        (exclusive ? write : read).acquisitions.emplace_back(call, nullptr);
      }
    } else if (name.starts_with("drop<") && sub->getType()) {
      auto types = sub->getType()->getTypeArray();
      const auto *ref = types.size() == 2 ? dyn_cast_or_null<DIDerivedType>(types[1]) : nullptr;
      const auto *guard = ref ? dyn_cast_or_null<DICompositeType>(ref->getBaseType()) : nullptr;
      if (!guard || guard->getScope() != lock->getScope()) return;
      const bool exclusive = guard->getName().starts_with("RwLockWriteGuard<");
      if (!exclusive && !guard->getName().starts_with("RwLockReadGuard<")) return;
      auto &release = (exclusive ? write : read).release;
      if (release) return;
      release = rustRwlockRelease(function, inner, exclusive);
      if (!release) return;
    }
  }
  if ((!read.release && !write.release) || !read.complete() || !write.complete()) return;
  // Prepare every normal edge before publishing any part of the protocol
  auto *end = afterNormalReturn(scope);
  if (!end) return;
  for (Mode *mode : {&read, &write}) for (auto &[call, after] : mode->acquisitions) {
    after = afterNormalReturn(call);
    if (!after) return;
  }
  const auto &location = *scope->getDebugLoc().get();
  syncMarker(scope, scope->getArgOperand(0), "borrow-begin", location, emitter);
  syncMarker(end, scope->getArgOperand(0), "borrow-end", location, emitter);
  for (const Mode *mode : {&read, &write}) {
    if (!mode->release) continue;
    // PoisonError also owns a live guard. An unwind before the method returns
    // never supplies one, so no event belongs on the exceptional edge
    for (const auto &[call, after] : mode->acquisitions)
      syncMarker(after, call->getArgOperand(1), mode == &write ? "write" : "read", *call->getDebugLoc(), emitter);
    syncMarker(mode->release, mode->release->getPointerOperand(), "unlock", location, emitter);
  }
}
