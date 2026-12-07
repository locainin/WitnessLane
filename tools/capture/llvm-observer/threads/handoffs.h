// A loader or journal replacement cannot provide a trustworthy receipt
bool threadProviderModuleSafe(Module &module) {
  if (!heapTransferModuleSafe(module)) return false;
  for (const GlobalValue &value : module.global_values()) {
    if (!value.getName().starts_with("__wl_")) continue;
    const auto *function = dyn_cast<Function>(&value);
    if (!function || !function->isDeclaration() || !function->use_empty()) return false;
  }
  if (Function *event = module.getFunction("witness_event")) {
    for (User *user : event->users()) {
      auto *call = dyn_cast<CallBase>(user);
      if (!call || call->getCalledFunction() != event) return false;
      Function &helper = *call->getFunction();
      if (nativeScopeHelper(helper)) continue;
      const auto *origin = helper.getSubprogram();
      if (!origin || sys::path::filename(origin->getFilename()) != "witness-generic.h" || !helper.hasLocalLinkage() ||
          !pointerObservationBody(helper, true, nullptr, module)) return false;
    }
  }
  if (llvm::any_of(module.globals(), [](const GlobalVariable &global) {
        if (!global.hasSection()) return false;
        const StringRef section = global.getSection();
        return section.starts_with(".init_array") || section.starts_with(".preinit_array") ||
          section.starts_with(".fini_array") || section.starts_with(".ctors") || section.starts_with(".dtors");
      })) return false;
  for (StringRef name : {"getpid", "syscall", "__errno_location", "witness_glibc_provider", "witness_function_provider",
                         "witness_qualify_c_thread_libc",
                         "witness_register_thread", "witness_thread_registered", "witness_record_dropped",
                         "witness_lock_recorder_failed", "witness_observation_order",
                         "witness_thread_observe", "witness_join_observe", "witness_thread_token",
                         "witness_heap_thread_origin", "witness_heap_thread_set_origin",
                         "witness_heap_foreign_access", "witness_heap_foreign_free_attempt",
                         "witness_heap_non_heap_free_attempt",
                         "__witnesslane_compiled_thread_create_heap",
                         "__witnesslane_compiled_thread_create", "__witnesslane_compiled_thread_join"}) {
    if (const GlobalValue *value = module.getNamedValue(name)) {
      const auto *function = dyn_cast<Function>(value);
      if (!function || !function->isDeclaration() ||
          ((name.starts_with("witness_") || name.starts_with("__witnesslane_")) && !function->use_empty())) return false;
    }
  }
  for (StringRef name : {"witness_thread_create", "witness_thread_join"}) {
    if (const GlobalValue *value = module.getNamedValue(name)) {
      const auto *function = dyn_cast<Function>(value);
      if (!function || !function->isDeclaration() || function->hasAddressTaken()) return false;
    }
  }
  return true;
}

struct CThreadHandoff { CallInst *call = nullptr; std::string site; StringRef operation; unsigned line = 0; unsigned column = 0; };

template <typename SourceMatches>
std::optional<SmallVector<CThreadHandoff, 8>> cThreadHandoffs(Module &module, Module *peer, bool needsPeer,
                                                             SourceMatches sourceMatches) {
  const Triple target(module.getTargetTriple());
  if (target.getArch() != Triple::x86_64 || target.getOS() != Triple::Linux ||
      target.getEnvironment() != Triple::GNU || !threadProviderModuleSafe(module) ||
      (needsPeer && (!peer || !threadProviderModuleSafe(*peer)))) return std::nullopt;
  SmallVector<CThreadHandoff, 8> handoffs;
  std::set<std::string> sites;
  unsigned work = 0;
  for (Function &function : module) for (BasicBlock &block : function) for (Instruction &instruction : block) {
    if (++work > siteLimit * 16) return std::nullopt;
    auto *call = dyn_cast<CallInst>(&instruction);
    const Function *targetFunction = call ? call->getCalledFunction() : nullptr;
    if (!targetFunction || (targetFunction->getName() != "witness_thread_create" &&
                            targetFunction->getName() != "witness_thread_join")) continue;
    const bool create = targetFunction->getName() == "witness_thread_create";
    const unsigned siteIndex = create ? 4 : 2;
    const FunctionType *signature = call->getFunctionType();
    const auto *location = call->getDebugLoc().get();
    StringRef site;
    const bool hasSite = call->arg_size() > siteIndex && getConstantStringInfo(call->getArgOperand(siteIndex), site);
    // A shared source identity cannot distinguish two compiled call sites
    if (hasSite && !sites.insert(site.str()).second) return std::nullopt;
    if (!targetFunction->isDeclaration() || call->getCallingConv() != CallingConv::C ||
        targetFunction->getCallingConv() != CallingConv::C || call->getFunctionType() != targetFunction->getFunctionType() ||
        targetFunction->isVarArg() || call->isTailCall() || call->hasOperandBundles() ||
        call->arg_size() != siteIndex + 1 || signature->getNumParams() != siteIndex + 1 || !call->getType()->isIntegerTy(32) ||
        (create && !isa<ConstantPointerNull>(call->getArgOperand(1))) ||
        !location || !location->getLine() || !location->getColumn() || !sourceMatches(location->getFile()) ||
        !hasSite || site.size() > 63) continue;
    bool abi = create || signature->getParamType(0)->isIntegerTy(64);
    for (unsigned index = create ? 0 : 1; index <= siteIndex; ++index) {
      const Type *type = signature->getParamType(index);
      if (!type->isPointerTy() || type->getPointerAddressSpace() != 0) abi = false;
    }
    for (Attribute::AttrKind attribute : {Attribute::ZExt, Attribute::SExt, Attribute::NoExt, Attribute::InReg,
        Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca, Attribute::StructRet, Attribute::Preallocated,
        Attribute::SwiftError, Attribute::SwiftSelf, Attribute::SwiftAsync, Attribute::Nest}) {
      if (call->getAttributes().hasRetAttr(attribute) || targetFunction->getAttributes().hasRetAttr(attribute)) abi = false;
      for (unsigned index = 0; index <= siteIndex; ++index)
        if (call->getAttributes().hasParamAttr(index, attribute) || targetFunction->getAttributes().hasParamAttr(index, attribute)) abi = false;
    }
    if (!abi) continue;
    StringRef suffix = site;
    if (!suffix.consume_front(create ? "c-thread-create-" : "c-join-") || suffix.empty() ||
        (suffix.size() > 1 && suffix.front() == '0') || !llvm::all_of(suffix, isDigit)) continue;
    if (handoffs.size() >= siteLimit) return std::nullopt;
    handoffs.push_back({call, site.str(), create ? "create" : "join", location->getLine(), location->getColumn()});
  }
  return handoffs;
}

void qualifyCThreadHandoffs(Module &module, ArrayRef<CThreadHandoff> handoffs, raw_ostream &inventory,
                            DenseSet<const Instruction *> &qualifiedCreates) {
  for (const CThreadHandoff &handoff : handoffs) {
    const StringRef name = handoff.operation == "create" ? "__witnesslane_compiled_thread_create" : "__witnesslane_compiled_thread_join";
    FunctionCallee wrapper = module.getOrInsertFunction(name, handoff.call->getFunctionType());
    handoff.call->setCalledFunction(wrapper);
    if (handoff.operation == "create") qualifiedCreates.insert(handoff.call);
    inventory << "WL_C_THREAD_HANDOFF " << json::Value(json::Object{{"siteId", handoff.site},
      {"operation", handoff.operation.str()}, {"line", handoff.line}, {"column", handoff.column}}) << "\n";
  }
}

// Proves a narrow mixed C and Rust thread-custody profile
// Keeps static storage lifetime separate from race coverage

struct MixedThreadProof { std::string cSourceSha256; std::string rustSourceSha256; };
struct MixedScope { Function *enter; Function *drop; };
constexpr StringLiteral witnessRuntimeSha256 = "480db561e81ae45b7d3250d60f4397f2626bf21a614eb27ccd7e176ed60c6c2c";

// The recorder helpers are trusted only for the exact staged implementations
std::optional<std::string> mixedSourceHash(StringRef path) {
  auto file = MemoryBuffer::getFile(path, /*IsText=*/true);
  if (!file || (*file)->getBufferSize() > 65536) return std::nullopt;
  return toHex(SHA256::hash(arrayRefFromStringRef((*file)->getBuffer())), /*LowerCase=*/true);
}

bool mixedSourceMatches(const DIFile *file, StringRef path) {
  if (!file) return false;
  std::string name = file->getFilename().str();
  if (!name.empty() && name.front() != '/') name = (file->getDirectory() + "/" + name).str();
  return name == path;
}

// A line directive can imitate a header name but has no matching file checksum
bool mixedHeaderOrigins(const Module &module, StringRef path) {
  for (const Function &function : module) {
    if (!nativeScopeHelper(function)) continue;
    const DIFile *file = function.getSubprogram()->getFile();
    const auto checksum = file ? file->getChecksum() : std::nullopt;
    if (!mixedSourceMatches(file, path) || !checksum || checksum->Kind != DIFile::CSK_MD5 ||
        checksum->Value != "f4652dd9e8abe7d572c6d8ab912b9512") return false;
  }
  return true;
}

bool mixedTrustedHeader(const Module &module, StringRef source) {
  SmallString<256> header(sys::path::parent_path(source));
  sys::path::append(header, "witness-generic.h");
  const auto hash = mixedSourceHash(header);
  return hash && *hash == "2f1d741e0ea09b29fe9cd2b1dba435467a4de67cd05d6fac479f545b7f368e06" &&
    mixedHeaderOrigins(module, header);
}

bool mixedScopeType(const DIType *type) {
  const auto *scope = dyn_cast_or_null<DICompositeType>(type);
  const auto *owner = scope ? dyn_cast_or_null<DINamespace>(scope->getScope()) : nullptr;
  return scope && scope->getName() == "Scope" && owner && owner->getName() == "witness_runtime" && !owner->getScope();
}

// Bind generated scope calls to definitions in the exact recorder runtime
std::optional<MixedScope> mixedScope(Module &c, Module &rust, Module &runtime, StringRef source) {
  Function *enter = nullptr, *drop = nullptr;
  for (Function &function : runtime) {
    const auto *description = function.getSubprogram();
    if (function.isDeclaration() || !description || !mixedSourceMatches(description->getFile(), source)) continue;
    bool isEnter = description->getName() == "enter" && mixedScopeType(dyn_cast_or_null<DIType>(description->getScope()));
    const auto types = description->getType() ? description->getType()->getTypeArray() : DITypeArray();
    const auto *argument = types.size() > 1 ? dyn_cast_or_null<DIDerivedType>(types[1]) : nullptr;
    bool isDrop = description->getName() == "drop" && argument && mixedScopeType(argument->getBaseType());
    if (!isEnter && !isDrop) continue;
    if (!function.hasExternalLinkage() || function.hasComdat() || function.isVarArg() ||
        observerConflict(c, function.getName(), function.getFunctionType(), function.getCallingConv()) ||
        observerConflict(rust, function.getName(), function.getFunctionType(), function.getCallingConv())) return std::nullopt;
    if (isEnter) { if (enter) return std::nullopt; enter = &function; }
    if (isDrop) { if (drop) return std::nullopt; drop = &function; }
  }
  auto *result = enter ? dyn_cast<StructType>(enter->getReturnType()) : nullptr;
  if (!enter || enter->arg_size() != 2 || !enter->getArg(0)->getType()->isPointerTy() ||
      !enter->getArg(1)->getType()->isIntegerTy(64) || !result || result->getNumElements() != 2 ||
      !result->getElementType(0)->isPointerTy() || !result->getElementType(1)->isIntegerTy(64) ||
      !drop || drop->arg_size() != 1 || !drop->getArg(0)->getType()->isPointerTy() ||
      !drop->getReturnType()->isVoidTy()) return std::nullopt;
  return MixedScope{enter, drop};
}

// The peer's drop glue must forward the same local guard to the runtime
bool mixedDropGlue(Function &function, const Function &drop) {
  if (function.isDeclaration() || function.isVarArg() || function.arg_size() != 1 ||
      !function.getArg(0)->getType()->isPointerTy() || !function.getReturnType()->isVoidTy() ||
      function.size() != 1 || function.getInstructionCount() > 64) return false;
  Function *copy = promotedHelper(function);
  bool valid = copy->size() == 1;
  unsigned calls = 0, returns = 0;
  for (Instruction &instruction : copy->getEntryBlock()) {
    if (observerScratch(instruction, copy->getParent()->getDataLayout())) continue;
    if (auto *ret = dyn_cast<ReturnInst>(&instruction); ret && !ret->getReturnValue()) { ++returns; continue; }
    auto *call = dyn_cast<CallInst>(&instruction);
    if (!call || call->getCalledFunction() == nullptr || call->getCalledFunction()->getName() != drop.getName() ||
        call->getFunctionType() != drop.getFunctionType() || call->getCallingConv() != drop.getCallingConv() ||
        call->arg_size() != 1 || call->getArgOperand(0) != copy->getArg(0) || call->hasOperandBundles() ||
        call->isMustTailCall()) { valid = false; continue; }
    ++calls;
  }
  copy->eraseFromParent();
  return valid && calls == 1 && returns == 1;
}

// Only the compiler's non-null internal-global check can remove a panic edge
std::optional<bool> mixedKnownBool(const Value *value, const Function &function, unsigned depth = 0) {
  if (depth > 8) return std::nullopt;
  if (const auto *number = dyn_cast<ConstantInt>(value); number && number->getType()->isIntegerTy(1)) return !number->isZero();
  if (const auto *operation = dyn_cast<BinaryOperator>(value); operation && operation->getType()->isIntegerTy(1)) {
    auto left = mixedKnownBool(operation->getOperand(0), function, depth + 1);
    auto right = mixedKnownBool(operation->getOperand(1), function, depth + 1);
    if (!left || !right) return std::nullopt;
    if (operation->getOpcode() == Instruction::And) return *left && *right;
    if (operation->getOpcode() == Instruction::Or) return *left || *right;
    if (operation->getOpcode() == Instruction::Xor) return *left != *right;
  }
  const auto *comparison = dyn_cast<ICmpInst>(value);
  if (!comparison || (comparison->getPredicate() != ICmpInst::ICMP_EQ && comparison->getPredicate() != ICmpInst::ICMP_NE) ||
      NullPointerIsDefined(&function, 0)) return std::nullopt;
  for (unsigned index = 0; index < 2; ++index) {
    const auto *zero = dyn_cast<ConstantInt>(comparison->getOperand(1 - index));
    const auto *address = dyn_cast<ConstantExpr>(comparison->getOperand(index));
    const auto *global = address && address->getOpcode() == Instruction::PtrToInt
      ? dyn_cast<GlobalVariable>(address->getOperand(0)) : nullptr;
    if (zero && zero->isZero() && global && address->getType()->isIntegerTy(64) &&
        function.getParent()->getDataLayout().getPointerSizeInBits(0) == 64 &&
        staticStorage(global, 1, function.getParent()->getDataLayout()))
      return comparison->getPredicate() == ICmpInst::ICMP_NE;
  }
  return std::nullopt;
}

bool mixedDeadBlock(const BasicBlock &block, DominatorTree &dominators, ArrayRef<const InvokeInst *> scopes, unsigned &work) {
  (void)dominators;
  const Function &function = *block.getParent();
  if (function.empty()) return false;
  const BasicBlock *entry = &function.getEntryBlock();
  SmallPtrSet<const BasicBlock *, 16> reachable{entry};
  SmallVector<const BasicBlock *, 16> pending{entry};
  for (size_t index = 0; index < pending.size(); ++index) {
    if (!work) return false;
    --work;
    const BasicBlock *current = pending[index];
    const Instruction *terminator = current->getTerminator();
    if (!terminator) continue;
    if (const auto *invoke = dyn_cast<InvokeInst>(terminator); invoke && llvm::is_contained(scopes, invoke)) {
      const BasicBlock *normal = invoke->getNormalDest();
      if (reachable.insert(normal).second) pending.push_back(normal);
      continue;
    }
    if (const auto *branch = dyn_cast<CondBrInst>(terminator); branch && branch->getSuccessor(0) != branch->getSuccessor(1)) {
      if (auto condition = mixedKnownBool(branch->getCondition(), function)) {
        const BasicBlock *live = branch->getSuccessor(*condition ? 0 : 1);
        if (reachable.insert(live).second) pending.push_back(live);
        continue;
      }
    }
    for (const BasicBlock *successor : successors(current)) {
      if (reachable.insert(successor).second) pending.push_back(successor);
    }
  }
  return !reachable.contains(&block);
}

// Direct calls must have the exact declared C ABI
bool mixedSyncAbi(const CallInst &call, unsigned arguments) {
  const Function *target = call.getCalledFunction();
  if (!target || !target->isDeclaration() || target->hasAddressTaken() || target->isVarArg() ||
      call.getFunctionType() != target->getFunctionType() || call.getCallingConv() != CallingConv::C ||
      target->getCallingConv() != CallingConv::C || call.isTailCall() || call.hasOperandBundles() ||
      !call.getType()->isIntegerTy(32) || call.arg_size() != arguments) return false;
  for (Attribute::AttrKind attribute : {Attribute::ZExt, Attribute::SExt, Attribute::NoExt, Attribute::InReg,
      Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca, Attribute::StructRet, Attribute::Preallocated,
      Attribute::SwiftError, Attribute::SwiftSelf, Attribute::SwiftAsync, Attribute::Nest}) {
    if (call.getAttributes().hasRetAttr(attribute) || target->getAttributes().hasRetAttr(attribute)) return false;
    for (unsigned index = 0; index < call.arg_size(); ++index)
      if (call.getAttributes().hasParamAttr(index, attribute) || target->getAttributes().hasParamAttr(index, attribute)) return false;
  }
  return true;
}

// A supported wrapper may reference only its private synchronization object
const GlobalVariable *mixedSyncObject(const Value *value, const DataLayout &layout, uint64_t bytes) {
  const auto *object = dyn_cast<GlobalVariable>(value);
  if (!object || !object->hasLocalLinkage() || !object->hasInitializer() || !object->getInitializer()->isNullValue() ||
      object->isConstant() || object->isThreadLocal() ||
      object->getAddressSpace() != 0 || object->hasAtLeastLocalUnnamedAddr() || !object->getValueType()->isSized() ||
      !object->getAlign() || object->getAlign()->value() < 8) return nullptr;
  const TypeSize size = layout.getTypeAllocSize(object->getValueType());
  return !size.isScalable() && size.getFixedValue() == bytes ? object : nullptr;
}

bool mixedSyncCall(const CallInst &call, const DataLayout &layout) {
  const Function *target = call.getCalledFunction();
  if (!target) return false;
  const StringRef name = target->getName();
  const bool barrier = name == "witness_barrier_init" || name == "witness_barrier_wait" || name == "witness_barrier_destroy";
  const bool mutex = name == "witness_mutex_lock" || name == "witness_mutex_unlock" ||
    name == "witness_mutex_lock_default" || name == "witness_mutex_unlock_default";
  const bool init = name == "witness_barrier_init";
  if ((!barrier && !mutex) || !mixedSyncAbi(call, init ? 4U : 2U) ||
      !mixedSyncObject(call.getArgOperand(0), layout, barrier ? 32U : 40U)) return false;
  if (init && !isa<ConstantPointerNull>(call.getArgOperand(1))) return false;
  if (barrier && init) {
    const auto *count = dyn_cast<ConstantInt>(call.getArgOperand(2));
    if (!count || !count->getType()->isIntegerTy(32) || count->isZero()) return false;
  }
  for (unsigned index = 0; index < call.arg_size(); ++index) {
    if (barrier && init && index == 2) continue;
    Type *type = call.getArgOperand(index)->getType();
    if (!type->isPointerTy() || type->getPointerAddressSpace() != 0) return false;
  }
  StringRef site;
  const Value *siteValue = call.getArgOperand(call.arg_size() - 1);
  const auto *literal = dyn_cast<GlobalVariable>(getUnderlyingObject(siteValue));
  if (!literal || !literal->isConstant() || !getConstantStringInfo(siteValue, site) || site.empty() || site.size() > 63) return false;
  return true;
}

// Attribute storage may only flow through the checked private mutex lifecycle
bool mixedMutexLifecycles(Module &module, Function &main, DenseSet<const CallBase *> &allowed) {
  const DataLayout &layout = module.getDataLayout();
  DominatorTree dominators(main);
  DenseSet<const BasicBlock *> cycles;
  for (auto component = scc_begin(&main); !component.isAtEnd(); ++component)
    if (component.hasCycle()) for (const BasicBlock *block : *component) cycles.insert(block);
  DenseSet<const AllocaInst *> usedAttributes;
  DenseMap<const Value *, bool> custody;
  unsigned work = siteLimit * 16;
  for (Function &function : module) for (BasicBlock &block : function) for (Instruction &instruction : block) {
    auto *initialization = dyn_cast<CallInst>(&instruction);
    const Function *target = initialization ? initialization->getCalledFunction() : nullptr;
    if (!target || target->getName() != "witness_mutex_init") continue;
    if (!work || initialization->getFunction() != &main || cycles.contains(&block) ||
        !mixedSyncAbi(*initialization, 3) || !mixedSyncObject(initialization->getArgOperand(0), layout, 40) ||
        !closedMutexCallDecision(*initialization, custody, work, nullptr).has_value()) return false;
    --work;
    auto *attributes = dyn_cast<AllocaInst>(initialization->getArgOperand(1));
    if (!attributes || attributes->getFunction() != &main || !attributes->isStaticAlloca() ||
        attributes->getAddressSpace() != 0 || !attributes->getAllocatedType()->isSized() ||
        attributes->getAlign().value() < 4 || !isa<ConstantInt>(attributes->getArraySize()) ||
        !cast<ConstantInt>(attributes->getArraySize())->equalsInt(1) ||
        layout.getTypeAllocSize(attributes->getAllocatedType()).isScalable() ||
        layout.getTypeAllocSize(attributes->getAllocatedType()).getFixedValue() != 4 ||
        !usedAttributes.insert(attributes).second) return false;
    CallInst *begin = nullptr, *type = nullptr, *end = nullptr;
    for (User *user : attributes->users()) {
      if (!work) return false;
      --work;
      if (user == initialization || isa<DbgInfoIntrinsic>(user)) continue;
      auto *operation = dyn_cast<CallInst>(user);
      const Function *callee = operation ? operation->getCalledFunction() : nullptr;
      if (!callee || operation->getFunction() != &main || cycles.contains(operation->getParent()) ||
          operation->arg_empty() || operation->getArgOperand(0) != attributes) return false;
      const StringRef name = callee->getName();
      const bool isSetType = name == "pthread_mutexattr_settype";
      if (!mixedSyncAbi(*operation, isSetType ? 2 : 1)) return false;
      if (name == "pthread_mutexattr_init") {
        if (begin) return false;
        begin = operation;
      } else if (isSetType) {
        if (type) return false;
        const auto *mode = dyn_cast<ConstantInt>(operation->getArgOperand(1));
        // These are the GNU recursive and error-check mutex modes
        if (!mode || !mode->getType()->isIntegerTy(32) || (!mode->equalsInt(1) && !mode->equalsInt(2))) return false;
        type = operation;
      } else if (name == "pthread_mutexattr_destroy") {
        if (end) return false;
        end = operation;
      } else {
        return false;
      }
    }
    if (!begin || !type || !end || !checkedZeroBefore(*begin, *type, dominators, work) ||
        !checkedZeroBefore(*type, *initialization, dominators, work) ||
        !checkedZeroBefore(*initialization, *end, dominators, work)) return false;
    for (User *user : initialization->getArgOperand(0)->users()) {
      if (!work) return false;
      --work;
      auto *operation = dyn_cast<CallInst>(user);
      if (!operation || operation->getFunction() != &main || cycles.contains(operation->getParent()) ||
          !mixedSyncAbi(*operation, operation == initialization ? 3 : 2) ||
          !closedMutexCallDecision(*operation, custody, work, nullptr).has_value()) return false;
      if (operation != initialization && !checkedZeroBefore(*end, *operation, dominators, work)) return false;
      if (llvm::any_of(operation->args(), [](const Value *argument) {
            return !argument->getType()->isPointerTy() || argument->getType()->getPointerAddressSpace() != 0;
          })) return false;
      allowed.insert(operation);
    }
    allowed.insert(begin);
    allowed.insert(type);
    allowed.insert(end);
  }
  return true;
}

// Every handle stays in one main-stack slot and is used only by its create and join
bool mixedHandlesInner(Function &main, ArrayRef<CThreadHandoff> handoffs, bool allowNonNullArg,
                       bool allowUncheckedCreate) {
  DenseMap<const AllocaInst *, const CallInst *> creates;
  DenseMap<const AllocaInst *, const CallInst *> joins;
  DenseSet<const Instruction *> operations;
  DenseSet<const CallInst *> createSites;
  DenseSet<const Function *> checkedWorkers;
  for (const CThreadHandoff &handoff : handoffs) if (handoff.operation == "create") createSites.insert(handoff.call);
  for (const CThreadHandoff &handoff : handoffs) {
    const CallInst &call = *handoff.call;
    if (call.getFunction() != &main) return false;
    operations.insert(&call);
    if (handoff.operation != "create") continue;
    const auto *slot = dyn_cast<AllocaInst>(call.getArgOperand(0));
    const auto *worker = dyn_cast<Function>(call.getArgOperand(2));
    if (!slot || slot->getFunction() != &main || !slot->isStaticAlloca() || !slot->getAllocatedType()->isIntegerTy(64) ||
        !isa<ConstantInt>(slot->getArraySize()) || !cast<ConstantInt>(slot->getArraySize())->equalsInt(1) ||
        !worker || worker->isDeclaration() || !worker->hasLocalLinkage() || worker->isVarArg() || worker->arg_size() != 1 ||
        worker->getCallingConv() != CallingConv::C || !worker->getReturnType()->isPointerTy() ||
        !worker->getArg(0)->getType()->isPointerTy() ||
        (!allowNonNullArg && !isa<ConstantPointerNull>(call.getArgOperand(3))) ||
        (allowNonNullArg && getUnderlyingObject(call.getArgOperand(3)) == slot) ||
        !creates.try_emplace(slot, &call).second) return false;
    if (checkedWorkers.insert(worker).second) for (const User *user : worker->users()) {
      const auto *use = dyn_cast<CallInst>(user);
      if (!use || !createSites.contains(use) || use->getArgOperand(2) != worker) return false;
    }
  }
  // With no handoffs, the closed-call proof must still reject every thread call
  if (creates.empty()) return handoffs.empty();
  DominatorTree dominators(main);
  unsigned work = siteLimit * 16;
  for (const CThreadHandoff &handoff : handoffs) {
    if (handoff.operation != "join") continue;
    const CallInst &call = *handoff.call;
    const auto *loaded = dyn_cast<LoadInst>(call.getArgOperand(0));
    const auto *slot = loaded ? dyn_cast<AllocaInst>(loaded->getPointerOperand()) : nullptr;
    if (!loaded || !loaded->isSimple() || !loaded->getType()->isIntegerTy(64) || !loaded->hasOneUse() ||
        !slot || !creates.contains(slot) || !isa<ConstantPointerNull>(call.getArgOperand(1)) ||
        !joins.try_emplace(slot, &call).second) return false;
    const CallInst *create = creates.lookup(slot);
    bool successful = allowUncheckedCreate && dominators.dominates(create, loaded);
    for (const User *user : create->users()) {
      if (successful) break;
      const auto *comparison = dyn_cast<ICmpInst>(user);
      if (!comparison || (comparison->getPredicate() != ICmpInst::ICMP_EQ && comparison->getPredicate() != ICmpInst::ICMP_NE)) continue;
      const Value *other = comparison->getOperand(0) == create ? comparison->getOperand(1) :
                           comparison->getOperand(1) == create ? comparison->getOperand(0) : nullptr;
      const auto *zero = dyn_cast_or_null<ConstantInt>(other);
      if (zero && zero->isZero() && dominatedCondition(*comparison, comparison->getPredicate() == ICmpInst::ICMP_EQ,
                                                       *loaded, dominators, work)) { successful = true; break; }
    }
    if (!successful) return false;
  }
  if (creates.size() != joins.size()) return false;
  for (const auto &[slot, create] : creates) for (const User *user : slot->users()) {
    if (user == create || isa<DbgInfoIntrinsic>(user)) continue;
    const auto *load = dyn_cast<LoadInst>(user);
    if (!load || !load->hasOneUse() || *load->user_begin() != joins.lookup(slot)) return false;
  }
  // A repeated static create site could overwrite a still-live handle
  for (auto component = scc_begin(&main); !component.isAtEnd(); ++component) {
    if (!component.hasCycle()) continue;
    for (const BasicBlock *block : *component)
      if (llvm::any_of(*block, [&](const Instruction &instruction) { return operations.contains(&instruction); }))
        return false;
  }
  return true;
}

bool mixedHandles(Function &main, ArrayRef<CThreadHandoff> handoffs) {
  return mixedHandlesInner(main, handoffs, false, false);
}

// Private non-escaping pthread_t handles per function with no detach/indirect thread calls
bool cPrivateJoinHandles(Module &module, ArrayRef<CThreadHandoff> handoffs) {
  if (handoffs.empty() || !threadProviderModuleSafe(module) || containsInlineAssembly(module)) return false;
  if (module.getNamedValue("pthread_detach")) return false;
  for (const Function &function : module) for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
    const auto *call = dyn_cast<CallBase>(&instruction);
    if (!call) continue;
    const Function *callee = call->getCalledFunction();
    if (!callee) return false;
    if (callee->getName() == "pthread_create" || callee->getName() == "pthread_join" ||
        callee->getName() == "pthread_detach") return false;
  }
  SmallVector<Function *, 4> owners;
  DenseMap<Function *, SmallVector<CThreadHandoff, 8>> byFunction;
  for (const CThreadHandoff &handoff : handoffs) {
    Function *owner = handoff.call ? handoff.call->getFunction() : nullptr;
    if (!owner || owner->isDeclaration()) return false;
    if (!byFunction.contains(owner)) owners.push_back(owner);
    byFunction[owner].push_back(handoff);
  }
  for (Function *owner : owners) {
    if (!mixedHandlesInner(*owner, byFunction[owner], true, true)) return false;
  }
  return true;
}

// The generated guard contains exactly the site returned by its scope entry
bool mixedGuard(const CallBase &enter, const CallBase &drop, Function &function, const DataLayout &layout,
                ArrayRef<const CallBase *> cleanupDrops = {}) {
  if (drop.arg_size() != 1 || enter.getFunction() != drop.getFunction()) return false;
  const auto *slot = dyn_cast<AllocaInst>(drop.getArgOperand(0));
  const auto *count = slot ? dyn_cast<ConstantInt>(slot->getArraySize()) : nullptr;
  if (!slot || slot->getFunction() != enter.getFunction() || !slot->isStaticAlloca() || !count || !count->equalsInt(1) ||
      !slot->getAllocatedType()->isSized() || layout.getTypeAllocSize(slot->getAllocatedType()).isScalable() ||
      layout.getTypeAllocSize(slot->getAllocatedType()).getFixedValue() != 16) return false;
  DominatorTree dominators(function);
  if (!dominators.dominates(&enter, &drop)) return false;
  for (const CallBase *cleanup : cleanupDrops)
    if (!cleanup || cleanup == &drop || cleanup->arg_size() != 1 || cleanup->getArgOperand(0) != slot ||
        cleanup->getFunction() != &function || !dominators.dominates(&enter, cleanup)) return false;
  unsigned stores[2] = {0, 0};
  auto accepts = [&](const User *user, const Value *pointer, unsigned index) {
    const auto *store = dyn_cast<StoreInst>(user);
    const auto *part = store ? dyn_cast<ExtractValueInst>(store->getValueOperand()) : nullptr;
    if (!store || !store->isSimple() || store->getPointerOperand() != pointer || !part ||
        part->getAggregateOperand() != &enter || part->getIndices() != ArrayRef<unsigned>{index} || !part->hasOneUse() ||
        !dominators.dominates(&enter, store) || !dominators.dominates(store, &drop)) return false;
    for (const CallBase *cleanup : cleanupDrops) if (!dominators.dominates(store, cleanup)) return false;
    ++stores[index];
    return true;
  };
  for (const User *user : slot->users()) {
    if (user == &drop || isa<DbgInfoIntrinsic>(user) ||
        llvm::is_contained(cleanupDrops, dyn_cast<CallBase>(user))) continue;
    if (const auto *gep = dyn_cast<GetElementPtrInst>(user)) {
      if (gep->getPointerOperand() != slot || !gep->hasAllConstantIndices()) return false;
      APInt offset(layout.getIndexTypeSizeInBits(gep->getType()), 0);
      if (!gep->accumulateConstantOffset(layout, offset) || (offset != 0 && offset != 8)) return false;
      for (const User *part : gep->users()) if (!accepts(part, gep, offset == 0 ? 0 : 1)) return false;
    } else if (!accepts(user, slot, 0)) return false;
  }
  unsigned parts = 0;
  for (const User *user : enter.users()) {
    const auto *extract = dyn_cast<ExtractValueInst>(user);
    if (!extract || extract->getNumIndices() != 1 || extract->getIndices()[0] > 1 || !extract->hasOneUse()) return false;
    ++parts;
  }
  return stores[0] == 1 && stores[1] == 1 && parts == 2;
}
