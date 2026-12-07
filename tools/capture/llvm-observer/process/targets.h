bool nonCapturingScope(CallBase &call);
bool mixedTrustedHeader(const Module &module, StringRef source);
bool processRecorderHelper(CallBase &call);

// Resolve only storage whose complete set of writes is visible in this module
class ProcessTargets {
  unsigned work = siteLimit * 64;
  DenseMap<const Module *, bool> assemblyFree;

  bool hasNoAssembly(const Module &module) {
    auto [entry, inserted] = assemblyFree.try_emplace(&module, false);
    if (inserted) entry->second = !containsInlineAssembly(module);
    return entry->second;
  }

  // A table address is closed only when every derived address is read locally
  bool closedTableUses(const Value *address, DenseSet<const Value *> &seen) {
    if (!seen.insert(address).second) return true;
    if (seen.size() > 256) return false;
    for (const User *user : address->users()) {
      if (!work) return false;
      --work;
      if (const auto *load = dyn_cast<LoadInst>(user); load && load->getPointerOperand() == address && load->isSimple()) continue;
      const auto *gep = dyn_cast<GEPOperator>(user);
      if (!gep || gep->getPointerOperand() != address || !gep->hasAllConstantIndices() ||
          !closedTableUses(gep, seen)) return false;
    }
    return true;
  }

  const Constant *tableLoad(const LoadInst &load) {
    if (!load.isSimple() || !load.getType()->isPointerTy() || load.getType()->getPointerAddressSpace() != 0 ||
        load.getPointerAddressSpace() != 0 || !hasNoAssembly(*load.getModule())) return nullptr;
    const DataLayout &layout = load.getModule()->getDataLayout();
    const unsigned bits = layout.getIndexTypeSizeInBits(load.getPointerOperand()->getType());
    if (!bits || bits > 64) return nullptr;
    APInt offset(bits, 0);
    const Value *base = load.getPointerOperand()->stripAndAccumulateConstantOffsets(layout, offset, false);
    const auto *global = dyn_cast<GlobalVariable>(base);
    if (!global || !global->hasLocalLinkage() || !global->isConstant() || !global->hasDefinitiveInitializer() ||
        global->isExternallyInitialized() || offset.isNegative() || !global->getValueType()->isSized()) return nullptr;
    const TypeSize size = layout.getTypeAllocSize(global->getValueType());
    const TypeSize width = layout.getTypeStoreSize(load.getType());
    if (size.isScalable() || width.isScalable() || offset.getZExtValue() > size.getFixedValue() ||
        width.getFixedValue() > size.getFixedValue() - offset.getZExtValue()) return nullptr;
    DenseSet<const Value *> seen;
    if (!closedTableUses(global, seen)) return nullptr;
    // LLVM's folding API may create constants but does not change the initializer
    return ConstantFoldLoadFromConst(const_cast<Constant *>(global->getInitializer()), load.getType(), offset, layout);
  }

  bool storageValues(const Value *address, SmallVectorImpl<const Value *> &values) {
    address = address->stripPointerCasts();
    if (const auto *global = dyn_cast<GlobalVariable>(address)) {
      if (!global->hasLocalLinkage() || !global->hasDefinitiveInitializer() ||
          global->isExternallyInitialized() || !global->getValueType()->isPointerTy()) return false;
      values.push_back(global->getInitializer());
    } else {
      const auto *local = dyn_cast<AllocaInst>(address);
      if (!local || !local->getAllocatedType()->isPointerTy() || local->isArrayAllocation()) return false;
    }
    for (const User *user : address->users()) {
      if (!work) return false;
      --work;
      if (const auto *load = dyn_cast<LoadInst>(user); load && load->getPointerOperand() == address) continue;
      if (const auto *store = dyn_cast<StoreInst>(user); store && store->getPointerOperand() == address) {
        values.push_back(store->getValueOperand());
        continue;
      }
      if (const auto *intrinsic = dyn_cast<IntrinsicInst>(user); intrinsic &&
          (intrinsic->getIntrinsicID() == Intrinsic::lifetime_start || intrinsic->getIntrinsicID() == Intrinsic::lifetime_end)) continue;
      return false;
    }
    return !values.empty();
  }

  template <class Visit>
  bool argumentValues(const Argument &argument, Visit visit) {
    const Function *function = argument.getParent();
    if (!function->hasLocalLinkage()) return false;
    bool found = false;
    for (const User *user : function->users()) {
      if (!work) return false;
      --work;
      const auto *call = dyn_cast<CallBase>(user);
      if (!call || call->getCalledOperand()->stripPointerCastsAndAliases() != function ||
          argument.getArgNo() >= call->arg_size()) return false;
      found = true;
      if (!visit(call->getArgOperand(argument.getArgNo()))) return false;
    }
    return found;
  }

  bool collect(const Value *value, SmallPtrSetImpl<const Function *> &targets, DenseSet<const Value *> &active) {
    if (!work || active.size() >= 256) return false;
    --work;
    value = value->stripPointerCasts();
    if (!active.insert(value).second) return true;
    auto done = scope_exit([&] { active.erase(value); });
    if (isa<ConstantPointerNull>(value)) return true;
    if (const auto *function = dyn_cast<Function>(value)) {
      if (function->isDeclaration() || !function->hasLocalLinkage()) return false;
      targets.insert(function);
      return true;
    }
    if (const auto *argument = dyn_cast<Argument>(value))
      return argumentValues(*argument, [&](const Value *incoming) { return collect(incoming, targets, active); });
    if (const auto *load = dyn_cast<LoadInst>(value)) {
      // Assembly can change storage without an LLVM use of its address
      if (!hasNoAssembly(*load->getModule())) return false;
      if (const Constant *element = tableLoad(*load)) return collect(element, targets, active);
      SmallVector<const Value *, 8> values;
      if (!storageValues(load->getPointerOperand(), values)) return false;
      return std::all_of(values.begin(), values.end(),
                         [&](const Value *incoming) { return collect(incoming, targets, active); });
    }
    if (const auto *selection = dyn_cast<SelectInst>(value))
      return collect(selection->getTrueValue(), targets, active) && collect(selection->getFalseValue(), targets, active);
    if (const auto *phi = dyn_cast<PHINode>(value)) {
      return std::all_of(phi->incoming_values().begin(), phi->incoming_values().end(),
                         [&](const Value *incoming) { return collect(incoming, targets, active); });
    }
    return false;
  }

public:
  // Mixed analysis admits only a load from a closed constant table
  bool resolveTable(const Value *value, SmallPtrSetImpl<const Function *> &targets) {
    const auto *load = dyn_cast<LoadInst>(value->stripPointerCasts());
    const Constant *element = load ? tableLoad(*load) : nullptr;
    DenseSet<const Value *> active;
    return element && collect(element, targets, active) && !targets.empty();
  }

  bool resolve(const Value *value, SmallPtrSetImpl<const Function *> &targets) {
    DenseSet<const Value *> active;
    return collect(value, targets, active) && !targets.empty();
  }
};

// These intrinsics can be lowered without an external provider
bool boundedInlineMemory(const CallBase &call) {
  const auto *memory = dyn_cast<MemIntrinsic>(&call);
  const auto *length = memory ? dyn_cast<ConstantInt>(memory->getLength()) : nullptr;
  if (!memory || !length || length->getValue().ugt(256) || memory->isVolatile() ||
      !isa<CallInst>(call) || call.hasOperandBundles() || cast<CallInst>(call).isMustTailCall() ||
      call.getFunction()->hasFnAttribute(Attribute::Naked) ||
      memory->getRawDest()->getType()->getPointerAddressSpace() != 0) return false;
  const auto *transfer = dyn_cast<MemTransferInst>(memory);
  return !transfer || transfer->getRawSource()->getType()->getPointerAddressSpace() == 0;
}

// A temporary preserves memmove's overlap semantics without another application read
void lowerBoundedMemory(MemIntrinsic &memory, AllocaInst *scratch) {
  if (memory.isForceInlined()) return;
  IRBuilder<> builder(&memory);
  builder.SetCurrentDebugLocation(memory.getDebugLoc());
  if (auto *fill = dyn_cast<MemSetInst>(&memory)) {
    builder.CreateMemSetInline(fill->getRawDest(), fill->getDestAlign(), fill->getValue(), fill->getLength());
  } else if (auto *copy = dyn_cast<MemCpyInst>(&memory)) {
    builder.CreateMemCpyInline(copy->getRawDest(), copy->getDestAlign(), copy->getRawSource(),
      copy->getSourceAlign(), copy->getLength());
  } else if (auto *move = dyn_cast<MemMoveInst>(&memory)) {
    // Each activation owns one scratch buffer, reused after each completed move
    if (!scratch) report_fatal_error("bounded memmove requires scratch storage");
    builder.CreateMemCpyInline(scratch, Align(1), move->getRawSource(), move->getSourceAlign(), move->getLength());
    builder.CreateMemCpyInline(move->getRawDest(), move->getDestAlign(), scratch, Align(1), move->getLength());
  }
  memory.eraseFromParent();
}

bool compatibleProcessIndirectCall(const CallBase &call, const Function &target) {
  if (call.getCallingConv() != target.getCallingConv() || call.getFunctionType() != target.getFunctionType() || target.isVarArg() ||
      call.hasOperandBundles()) return false;
  for (Attribute::AttrKind attribute : {Attribute::SExt, Attribute::ZExt})
    if (call.hasRetAttr(attribute) || target.hasRetAttribute(attribute)) return false;
  for (unsigned index = 0; index < call.arg_size(); ++index)
    for (Attribute::AttrKind attribute : {Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
        Attribute::Preallocated, Attribute::StructRet, Attribute::SExt, Attribute::ZExt})
      if (call.paramHasAttr(index, attribute) || target.hasParamAttribute(index, attribute)) return false;
  return true;
}

// A local callback is safe only when its complete reachable call graph is known
StringRef processProviderObligation(const CallBase &call, const Function &target, const ProcessProviderEffect &summary,
                                    ProcessTargets &pointsTo, DenseSet<const Function *> &active,
                                    DenseSet<const Function *> &checked, unsigned &work, bool trustedRecorder,
                                    const ProcessEffects &effects, std::vector<std::vector<std::string>> &callbackTargets);

bool safeProcessCallback(const Function &function, ProcessTargets &pointsTo, DenseSet<const Function *> &active,
                         DenseSet<const Function *> &checked, unsigned &work, bool trustedRecorder,
                         const ProcessEffects &effects) {
  if (checked.contains(&function) || active.contains(&function)) return true;
  if (active.size() >= 256 || function.isDeclaration() || (!function.hasLocalLinkage() && !function.isDSOLocal())) return false;
  active.insert(&function);
  auto done = scope_exit([&] { active.erase(&function); });
  for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
    if (!work) return false;
    --work;
    const auto *call = dyn_cast<CallBase>(&instruction);
    if (!call) continue;
    if (sharedProcessCall(*call)) return false;
    if (call->isInlineAsm()) continue;
    const auto *target = dyn_cast<Function>(call->getCalledOperand()->stripPointerCastsAndAliases());
    if (target) {
      if (const auto *intrinsic = dyn_cast<IntrinsicInst>(call); intrinsic &&
          (intrinsic->getIntrinsicID() == Intrinsic::lifetime_start || intrinsic->getIntrinsicID() == Intrinsic::lifetime_end)) continue;
      if (boundedInlineMemory(*call)) continue;
      // The generated helper is admitted only after its header, body and guard match
      if (trustedRecorder && processRecorderHelper(*const_cast<CallBase *>(call))) continue;
      if (target->isDeclaration()) {
        // The main traversal records each reviewed call found in this callback
        if (!effects.recognized) return false;
        const auto summary = llvm::find_if(effects.symbols, [&](const ProcessProviderEffect &entry) {
          return entry.name == target->getName();
        });
        if (summary == effects.symbols.end()) return false;
        std::vector<std::vector<std::string>> callbackTargets;
        if (!processProviderObligation(*call, *target, *summary, pointsTo, active, checked, work, trustedRecorder,
            effects, callbackTargets).empty()) return false;
      } else if (!compatibleProcessIndirectCall(*call, *target) ||
          !safeProcessCallback(*target, pointsTo, active, checked, work, trustedRecorder, effects)) return false;
    } else {
      SmallPtrSet<const Function *, 8> targets;
      if (!pointsTo.resolve(call->getCalledOperand(), targets)) return false;
      if (!std::all_of(targets.begin(), targets.end(), [&](const Function *candidate) {
            return compatibleProcessIndirectCall(*call, *candidate) &&
              safeProcessCallback(*candidate, pointsTo, active, checked, work, trustedRecorder, effects);
          })) return false;
    }
  }
  checked.insert(&function);
  return true;
}

bool processRoleMatches(Type *type, StringRef role) {
  if (role == "void") return type->isVoidTy();
  if (role == "scalar32") return type->isIntegerTy(32);
  if (role == "scalar64") return type->isIntegerTy(64);
  return (role == "data-pointer" || role == "callback-pointer" || role == "return-derived-pointer") &&
    type->isPointerTy() && type->getPointerAddressSpace() == 0;
}

bool processFunctionSignature(const Function &function, ArrayRef<std::string> arguments, StringRef result) {
  if (function.getCallingConv() != CallingConv::C || function.isVarArg() || function.arg_size() != arguments.size() ||
      !processRoleMatches(function.getReturnType(), result) || function.hasFnAttribute(Attribute::Naked)) return false;
  for (Attribute::AttrKind attribute : {Attribute::SExt, Attribute::ZExt, Attribute::NoExt, Attribute::InReg})
    if (function.hasRetAttribute(attribute)) return false;
  // The signature check above makes LLVM's parameter count match the profile
  for (unsigned index = 0; index < function.getFunctionType()->getNumParams(); ++index) {
    if (!processRoleMatches(function.getFunctionType()->getParamType(index), arguments[index])) return false;
    for (Attribute::AttrKind attribute : {Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
        Attribute::Preallocated, Attribute::StructRet, Attribute::SExt, Attribute::ZExt, Attribute::NoExt,
        Attribute::InReg, Attribute::Nest, Attribute::SwiftError, Attribute::SwiftSelf, Attribute::SwiftAsync})
      if (function.hasParamAttribute(index, attribute)) return false;
  }
  return true;
}

// A syntactically valid summary remains untrusted until its provider and launch are bound
StringRef processProviderObligation(const CallBase &call, const Function &target, const ProcessProviderEffect &summary,
                                    ProcessTargets &pointsTo, DenseSet<const Function *> &active,
                                    DenseSet<const Function *> &checked, unsigned &work, bool trustedRecorder,
                                    const ProcessEffects &effects, std::vector<std::vector<std::string>> &callbackTargets) {
  if (summary.effect != "none" && summary.effect != "terminate") return "unverified provider effect";
  if (call.getCallingConv() != CallingConv::C || call.hasOperandBundles() ||
      call.getCalledOperand()->stripPointerCasts() != &target ||
      call.getFunctionType() != target.getFunctionType() || call.arg_size() != summary.arguments.size() ||
      !processFunctionSignature(target, summary.arguments, summary.returns)) return "provider ABI mismatch";
  // A termination receipt requires a nonreturning, nonunwinding direct call
  if (summary.effect == "terminate" && (!isa<CallInst>(call) || summary.returns != "void" ||
      !target.hasFnAttribute(Attribute::NoReturn) || !target.hasFnAttribute(Attribute::NoUnwind) ||
      !call.doesNotReturn() || !call.doesNotThrow())) return "provider ABI mismatch";
  for (Attribute::AttrKind attribute : {Attribute::SExt, Attribute::ZExt, Attribute::NoExt, Attribute::InReg})
    if (call.hasRetAttr(attribute)) return "provider ABI mismatch";
  // The target and call were checked to have the same fixed parameter list
  for (unsigned index = 0; index < target.getFunctionType()->getNumParams(); ++index) {
    for (Attribute::AttrKind attribute : {Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
        Attribute::Preallocated, Attribute::StructRet, Attribute::SExt, Attribute::ZExt, Attribute::NoExt,
        Attribute::InReg, Attribute::Nest, Attribute::SwiftError, Attribute::SwiftSelf, Attribute::SwiftAsync})
      if (call.paramHasAttr(index, attribute)) return "provider ABI mismatch";
  }
  for (const ProcessCallbackEffect &callback : summary.callbacks) {
    if (callback.slot) return "unresolved callback target";
    SmallPtrSet<const Function *, 8> targets;
    if (!pointsTo.resolve(call.getArgOperand(callback.argument), targets)) return "unresolved callback target";
    for (const Function *candidate : targets) {
      if (!processFunctionSignature(*candidate, callback.arguments, callback.returns)) return "callback ABI mismatch";
      if (!safeProcessCallback(*candidate, pointsTo, active, checked, work, trustedRecorder, effects)) return "unresolved callback effect";
    }
    std::vector<std::string> names;
    names.reserve(targets.size());
    std::transform(targets.begin(), targets.end(), std::back_inserter(names),
                   [](const Function *candidate) { return candidate->getName().str(); });
    std::sort(names.begin(), names.end());
    callbackTargets.push_back(std::move(names));
  }
  return "";
}

// Interrupt functions cannot use ordinary recorder calls or returns
void rejectX86Interrupt(const Module &module) {
  for (const Function &function : module) if (!function.isDeclaration() && function.getCallingConv() == CallingConv::X86_INTR) {
    if (const DISubprogram *source = function.getSubprogram(); source && source->getFile())
      report_fatal_error(Twine("unsupported-calling-convention: x86 interrupt function at ") +
        source->getFile()->getFilename() + ":" + Twine(source->getLine()));
    report_fatal_error("unsupported-calling-convention: x86 interrupt function");
  }
}

// A target definition must not replace a helper inserted by the planner or pass
void rejectRuntimeHelperDefinitions(const Module &module) {
  for (StringRef name : {"witness_thread_create", "__witnesslane_compiled_thread_create",
                         "__witnesslane_compiled_thread_create_heap"}) {
    const GlobalValue *value = module.getNamedValue(name);
    const auto *function = dyn_cast_or_null<Function>(value);
    if (value && (!function || !function->isDeclaration()))
      report_fatal_error("authored runtime thread helper definition is reserved");
  }
}

// Check the exact preflight bytes before comparing naked function identities
void checkNakedPreflight(const Module &module) {
  const char *basePath = std::getenv("WL_OBSERVER_NAKED_BASELINE");
  const char *baseHash = std::getenv("WL_OBSERVER_NAKED_BASELINE_SHA256");
  const char *receiptPath = std::getenv("WL_OBSERVER_NAKED_RECEIPT");
  const char *receiptHash = std::getenv("WL_OBSERVER_NAKED_RECEIPT_SHA256");
  if (!basePath && !baseHash && !receiptPath && !receiptHash) return;
  const char *source = std::getenv("WL_OBSERVER_SOURCE");
  if (!basePath || !baseHash || !receiptPath || !receiptHash || !source)
    report_fatal_error("naked preflight files are missing");
  auto readVerified = [&](StringRef path, StringRef hash, size_t limit) -> std::unique_ptr<MemoryBuffer> {
    if (!sys::path::is_absolute(path) || sys::path::parent_path(path) != sys::path::parent_path(source))
      report_fatal_error("naked preflight path is invalid");
    auto contents = MemoryBuffer::getFile(path);
    if (!contents || (*contents)->getBufferSize() > limit || hash.size() != 64 ||
        toHex(SHA256::hash(arrayRefFromStringRef((*contents)->getBuffer())), true) != hash)
      report_fatal_error("naked preflight file failed verification");
    return std::move(*contents);
  };
  auto baselineBytes = readVerified(basePath, baseHash, 8 * 1024 * 1024);
  auto receiptBytes = readVerified(receiptPath, receiptHash, 8192 * 513);
  SMDiagnostic error;
  auto baseline = parseIR(baselineBytes->getMemBufferRef(), error, module.getContext());
  if (!baseline || baseline->getTargetTriple() != module.getTargetTriple() ||
      baseline->getDataLayoutStr() != module.getDataLayoutStr()) report_fatal_error("naked preflight IR is invalid");
  rejectX86Interrupt(*baseline);
  std::set<std::string> receipt;
  StringRef remaining = receiptBytes->getBuffer();
  while (!remaining.empty()) {
    auto [name, rest] = remaining.split('\n');
    if (name.empty() || name.size() > 512 || !remaining.contains('\n') ||
        !(isAlpha(name.front()) || name.front() == '_' || name.front() == '.' || name.front() == '$'))
      report_fatal_error("naked preflight receipt is invalid");
    for (char ch : name) if (!(isAlnum(ch) || ch == '_' || ch == '.' || ch == '$'))
      report_fatal_error("naked preflight receipt is invalid");
    if (!receipt.insert(name.str()).second || receipt.size() > 8192) report_fatal_error("naked preflight receipt is invalid");
    remaining = rest;
  }
  std::set<std::string> expected, actual;
  for (const Function &function : *baseline) if (!function.isDeclaration() && function.hasFnAttribute(Attribute::Naked))
    expected.insert(function.getName().str());
  for (const Function &function : module) if (!function.isDeclaration()) {
    const bool naked = function.hasFnAttribute(Attribute::Naked);
    if (naked != (receipt.find(function.getName().str()) != receipt.end())) report_fatal_error("naked preflight classification changed");
    if (naked) actual.insert(function.getName().str());
  }
  if (expected != actual) report_fatal_error("naked preflight classification changed");
}

struct SingleProcessAnalysis {
  bool closed = true;
  std::string reason;
  std::vector<ProcessObligation> obligations;
};

// Reject operations that make inserted recorder instrumentation unsafe regardless of closure
void checkInstrumentationSafety(const Module &module, bool mixed) {
  rejectRuntimeHelperDefinitions(module);
  rejectX86Interrupt(module);
  if (module.getNamedValue("witness_glibc_function_matches"))
    report_fatal_error("reserved process provider guard symbol");
  for (const auto &assembly : module.getModuleInlineAsm()) if (unsafeProcessAssembly(assembly.Asm))
    report_fatal_error(mixed ? "mixed process inline assembly is unsafe"
      : "shared-address-space process creation cannot be safely instrumented in module assembly");
  // Source probes cannot run with the naked calling convention
  for (const Function &function : module) if (function.hasFnAttribute(Attribute::Naked))
    for (const BasicBlock &block : function) for (const Instruction &instruction : block)
      if (const auto *call = dyn_cast<CallBase>(&instruction))
        if (const auto *target = dyn_cast<Function>(call->getCalledOperand()->stripPointerCastsAndAliases())) {
          const StringRef name = target->getName();
          if (name.starts_with("witness_") || name.starts_with("__wl_") || name.starts_with("__witnesslane_"))
            report_fatal_error("naked function contains recorder instrumentation");
        }
  for (StringRef name : {"vfork", "__vfork", "__libc_vfork"}) {
    if (const Function *function = module.getFunction(name); function && function->hasAddressTaken())
      report_fatal_error(mixed ? "mixed process call is unsafe"
        : "shared-address-space process creation cannot be safely instrumented");
  }
  unsigned work = siteLimit * 128;
  for (const Function &function : module) {
    if (function.isDeclaration()) continue;
    for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
      if (!work--) report_fatal_error("instrumentation safety analysis exceeded its limit");
      const auto *call = dyn_cast<CallBase>(&instruction);
      if (!call || !sharedProcessCall(*call)) continue;
      if (mixed) {
        if (call->isInlineAsm()) report_fatal_error(Twine("mixed process inline assembly in ") + function.getName());
        report_fatal_error("mixed process call is unsafe");
      }
      if (const DILocation *location = call->getDebugLoc().get(); location && location->getFile())
        report_fatal_error(Twine("shared-address-space process creation cannot be safely instrumented at ") +
          location->getFile()->getFilename() + ":" + Twine(location->getLine()) + " in " + function.getName() +
          ": unsupported process operation");
      report_fatal_error(Twine("shared-address-space process creation cannot be safely instrumented in ") +
        function.getName() + ": unsupported process operation");
    }
  }
}

SingleProcessAnalysis rejectSharedProcessControl(const Module &module, bool analyzeIndirect, bool trustedRecorder,
                                                 const ProcessEffects &effects) {
  checkInstrumentationSafety(module, false);
  if (analyzeIndirect && !effects.digest.empty() && !effects.recognized)
    report_fatal_error("unverified provider binding");
  SingleProcessAnalysis result;
  if (!analyzeIndirect) return result;
  DenseSet<const Function *> seen;
  SmallVector<const Function *, 32> pending;
  ProcessTargets pointsTo;
  DenseSet<const Function *> activeCallbacks, checkedCallbacks;
  unsigned callbackWork = siteLimit * 64;
  for (const Function &function : module) {
    if (!function.isDeclaration() && (!function.hasLocalLinkage() || function.hasAddressTaken()) && seen.insert(&function).second)
      pending.push_back(&function);
  }
  auto incomplete = [&](const Twine &detail) -> SingleProcessAnalysis {
    result.closed = false;
    result.reason = detail.str();
    result.obligations.clear();
    return result;
  };
  unsigned work = siteLimit * 64;
  for (size_t index = 0; index < pending.size(); ++index) {
    for (const BasicBlock &block : *pending[index]) for (const Instruction &instruction : block) {
      if (!work--) return incomplete("process closure analysis exceeded its limit");
      const auto *call = dyn_cast<CallBase>(&instruction);
      if (!call) continue;
      if (trustedRecorder && processRecorderHelper(*const_cast<CallBase *>(call))) continue;
      if (call->isInlineAsm()) continue;
      const auto *target = dyn_cast<Function>(call->getCalledOperand()->stripPointerCastsAndAliases());
      StringRef problem;
      if (!target) {
        SmallPtrSet<const Function *, 8> targets;
        if (!pointsTo.resolve(call->getCalledOperand(), targets)) problem = "unresolved indirect call";
        for (const Function *candidate : targets) if (problem.empty() &&
            (!compatibleProcessIndirectCall(*call, *candidate) ||
             !safeProcessCallback(*candidate, pointsTo, activeCallbacks, checkedCallbacks, callbackWork, trustedRecorder, effects)))
          problem = "unresolved indirect call";
      } else if (target->isDeclaration()) {
        const auto *intrinsic = dyn_cast<IntrinsicInst>(call);
        const bool inlineIntrinsic = intrinsic && (isa<DbgInfoIntrinsic>(intrinsic) ||
          intrinsic->getIntrinsicID() == Intrinsic::lifetime_start || intrinsic->getIntrinsicID() == Intrinsic::lifetime_end ||
          boundedInlineMemory(*call));
        if (!inlineIntrinsic) {
          problem = "unverified external provider";
          for (const auto &summary : effects.symbols) if (summary.name == target->getName()) {
            std::vector<std::vector<std::string>> callbackTargets;
            problem = processProviderObligation(*call, *target, summary, pointsTo, activeCallbacks, checkedCallbacks,
              callbackWork, trustedRecorder, effects, callbackTargets);
            if (problem.empty() && effects.recognized) {
              if (result.obligations.size() >= siteLimit) return incomplete("process provider obligation limit exceeded");
              result.obligations.push_back({call, &summary, std::move(callbackTargets)});
            } else if (problem.empty()) problem = "unverified provider binding";
            break;
          }
        }
      }
      if (!problem.empty()) {
        if (const DILocation *location = call->getDebugLoc().get(); location && location->getFile())
          return incomplete(Twine("process closure incomplete at ") + location->getFile()->getFilename() + ":" +
            Twine(location->getLine()) + " in " + pending[index]->getName() + ": " + problem);
        return incomplete(Twine("process closure incomplete in ") + pending[index]->getName() + ": " + problem);
      }
      if (target && !target->isDeclaration() && seen.insert(target).second) pending.push_back(target);
    }
  }
  return result;
}
