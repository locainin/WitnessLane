// An empty memory clobber is a compiler fence and cannot access the mutex
bool containsRustPthreadAssembly(const Module &module) {
  if (!module.getModuleInlineAsm().empty()) return true;
  for (const Function &function : module) for (const BasicBlock &block : function)
    for (const Instruction &instruction : block) {
      const auto *call = dyn_cast<CallBase>(&instruction);
      if (!call || !call->isInlineAsm()) continue;
      const auto *assembly = dyn_cast<InlineAsm>(call->getCalledOperand());
      if (!assembly || !assembly->getAsmString().empty() || assembly->getConstraintString() != "~{memory}" ||
          !call->getType()->isVoidTy() || !call->arg_empty() || call->hasOperandBundles()) return true;
    }
  return false;
}

// The sidecar and LLVM must agree on every call in a wrapper before any site is trusted
template <class Match>
DenseMap<const CallBase *, unsigned> rustPthreadCustody(Module &module, Match sourceMatches) {
  DenseMap<const CallBase *, unsigned> result;
  const char *enabled = std::getenv("WL_RUST_PTHREAD_CUSTODY");
  const char *path = std::getenv("WL_RUST_MUTEX_SITES");
  if (!enabled || StringRef(enabled) != "1" || !path || containsRustPthreadAssembly(module) ||
      module.getNamedValue("__witnesslane_compiled_pthread_mutex_init_rust_custody")) return result;
  for (StringRef name : {"qsort_r", "dlopen", "dlinfo", "dlclose", "dladdr"}) {
    if (const auto *value = module.getNamedValue(name)) {
      const auto *function = dyn_cast<Function>(value);
      if (!function || !function->isDeclaration()) return result;
    }
  }
  auto inventory = rustMutexSites(path);
  if (!inventory || !inventory->complete || inventory->pthreadCustody.empty()) return result;
  const char *sourcePath = std::getenv("WL_OBSERVER_SOURCE");
  if (!sourcePath) return result;
  auto file = MemoryBuffer::getFile(sourcePath, /*IsText=*/true);
  if (!file || (*file)->getBufferSize() > 65536) return result;
  const StringRef source = (*file)->getBuffer();
  std::vector<size_t> lines{0};
  for (size_t index = 0; index < source.size(); ++index) if (source[index] == '\n') lines.push_back(index + 1);
  // The resolved location must remain inside its original byte span
  for (const auto &row : inventory->pthreadCustody) {
    if (row.line > lines.size() || row.end > source.size()) return result;
    const size_t position = lines[row.line - 1] + row.column - 1;
    const size_t end = row.line < lines.size() ? lines[row.line] - 1 : source.size();
    if (position >= end || position < row.start || position >= row.end) return result;
  }
  DenseMap<unsigned, bool> valid;
  DenseMap<unsigned, unsigned> lifecycle;
  std::vector<const CallBase *> matches(inventory->pthreadCustody.size(), nullptr);
  DenseMap<uint64_t, size_t> positions;
  for (size_t index = 0; index < inventory->pthreadCustody.size(); ++index) {
    const auto &row = inventory->pthreadCustody[index];
    valid.try_emplace(row.group, true);
    const unsigned kind = row.operation == "pthread_mutex_init" ? 1U : row.operation == "pthread_mutex_lock" ? 2U :
      row.operation == "pthread_mutex_unlock" ? 4U : row.operation == "pthread_mutex_destroy" ? 8U : 0U;
    lifecycle[row.group] |= kind;
    positions[(static_cast<uint64_t>(row.line) << 32) | row.column] = index;
  }
  for (Function &function : module) {
    bool hasMustTail = false;
    for (BasicBlock &block : function) for (Instruction &instruction : block)
      if (auto *call = dyn_cast<CallInst>(&instruction); call && call->isMustTailCall()) hasMustTail = true;
    const auto *subprogram = function.getSubprogram();
    const bool eligible = !function.isDeclaration() &&
      !function.getName().starts_with("__witnesslane_check_eq_") && subprogram && sourceMatches(subprogram->getFile()) && !hasMustTail;
    for (BasicBlock &block : function) for (Instruction &instruction : block) {
      auto *call = dyn_cast<CallBase>(&instruction);
      auto *location = instruction.getDebugLoc().get();
      if (!call || !location || !sourceMatches(location->getFile())) continue;
      const uint64_t position = (static_cast<uint64_t>(location->getLine()) << 32) | location->getColumn();
      auto found = positions.find(position);
      if (found == positions.end()) continue;
      const size_t index = found->second;
      const auto &row = inventory->pthreadCustody[index];
      Function *target = call->getCalledFunction();
      StringRef operation = pthreadMutexOperation(target);
      if (matches[index] || row.operation != operation || !eligible || !target || !target->isDeclaration() ||
          !supportedPthreadCall(*call, *target, operation)) valid[row.group] = false;
      else matches[index] = call;
    }
  }
  for (size_t index = 0; index < inventory->pthreadCustody.size(); ++index) {
    const auto group = inventory->pthreadCustody[index].group;
    if (!matches[index] || lifecycle.lookup(group) != 15U) valid[group] = false;
  }
  for (size_t index = 0; index < inventory->pthreadCustody.size(); ++index)
    if (valid[inventory->pthreadCustody[index].group]) result[matches[index]] = inventory->pthreadCustody[index].group;
  return result;
}

bool nativeScopeHelper(const Function &function) {
  const StringRef name = function.getName();
  if (name != "witness_generic_scope" && name != "witness_generic_scope_end" &&
      name != "witness_generic_thread" && name != "witness_generic_thread_end") return false;
  const auto *description = function.getSubprogram();
  return description && (description->getFilename() == "witness-generic.h" ||
    description->getFilename().ends_with("/witness-generic.h"));
}

bool closedThreadCall(const CallBase &call, bool helper, const Function *main, bool &libc) {
  const Function *callee = call.getCalledFunction();
  if (!callee || !isa<CallInst>(call) || call.hasOperandBundles() ||
      cast<CallInst>(call).isMustTailCall()) return false;
  if (const auto *intrinsic = dyn_cast<IntrinsicInst>(&call)) {
    if (const auto *fill = dyn_cast<MemSetInst>(intrinsic))
      return helper && !fill->isVolatile() && isa<AllocaInst>(getUnderlyingObject(fill->getRawDest()));
    return isa<DbgInfoIntrinsic>(intrinsic) || intrinsic->getIntrinsicID() == Intrinsic::lifetime_start ||
      intrinsic->getIntrinsicID() == Intrinsic::lifetime_end;
  }
  if (helper) return callee->isDeclaration() && callee->getName() == "witness_event";
  if (nativeScopeHelper(*callee)) {
    if (call.arg_empty()) return false;
    const auto *origin = getUnderlyingObject(call.getArgOperand(0));
    if (callee->getName().ends_with("_end")) return isa<AllocaInst>(origin);
    const auto *constant = dyn_cast<GlobalVariable>(origin);
    return constant && constant->isConstant();
  }
  if (!callee->isDeclaration()) return true;
  if (callee->hasAddressTaken() || call.getCallingConv() != CallingConv::C ||
      callee->getCallingConv() != CallingConv::C || call.getFunctionType() != callee->getFunctionType() ||
      callee->getFunctionType()->isVarArg()) return false;
  const StringRef name = callee->getName();
  if (name == "abort" && call.arg_empty() && call.getType()->isVoidTy() && call.doesNotReturn()) {
    libc = true;
    return true;
  }
  if (call.getFunction() == main && call.arg_size() == 1 &&
      call.getArgOperand(0)->getType()->isPointerTy() &&
      call.getArgOperand(0)->getType()->getPointerAddressSpace() == 0) {
    StringRef literal;
    if (getConstantStringInfo(call.getArgOperand(0), literal) &&
        GetStringLength(call.getArgOperand(0)) > 0 &&
        ((name == "getenv" && call.getType()->isPointerTy() && call.getType()->getPointerAddressSpace() == 0) ||
         (name == "puts" && call.getType()->isIntegerTy(32)))) {
      libc = true;
      return true;
    }
  }
  auto nullArgument = [&](unsigned index) { return isa<ConstantPointerNull>(call.getArgOperand(index)); };
  if (callee->getName() == "witness_thread_create" && call.arg_size() == 5) {
    const auto *worker = dyn_cast<Function>(call.getArgOperand(2));
    if (!nullArgument(1) || !nullArgument(3) || !worker || worker->isDeclaration()) return false;
    // The wrapper relies on the linked pthread provider
    libc = true;
    return true;
  }
  if (callee->getName() == "witness_thread_join" && call.arg_size() == 3 && nullArgument(1)) {
    libc = true;
    return true;
  }
  return false;
}

bool nullComparison(const ICmpInst &comparison, const Value *pointer);

// Only the branch taken for the required result can prove a later observation
bool dominatedCondition(const ICmpInst &comparison, bool expected, const Instruction &target,
                        const DominatorTree &dominators, unsigned &work) {
  for (const User *user : comparison.users()) {
    if (!work) return false;
    --work;
    const auto *branch = dyn_cast<CondBrInst>(user);
    if (!branch || branch->getCondition() != &comparison ||
        branch->getSuccessor(0) == branch->getSuccessor(1)) continue;
    BasicBlockEdge edge(branch->getParent(), branch->getSuccessor(expected ? 0 : 1));
    if (dominators.dominates(edge, target.getParent())) return true;
  }
  return false;
}

// A checked return must succeed on every path to the later operation
bool checkedZeroBefore(const CallBase &call, const Instruction &target,
                       const DominatorTree &dominators, unsigned &work) {
  if (call.getFunction() != target.getFunction() || !dominators.dominates(&call, &target)) return false;
  for (const User *user : call.users()) {
    if (!work) return false;
    --work;
    const auto *comparison = dyn_cast<ICmpInst>(user);
    if (!comparison || (comparison->getPredicate() != ICmpInst::ICMP_EQ &&
                        comparison->getPredicate() != ICmpInst::ICMP_NE)) continue;
    const Value *other = comparison->getOperand(0) == &call ? comparison->getOperand(1) :
                         comparison->getOperand(1) == &call ? comparison->getOperand(0) : nullptr;
    const auto *zero = dyn_cast_or_null<ConstantInt>(other);
    if (zero && zero->isZero() && dominatedCondition(*comparison, comparison->getPredicate() == ICmpInst::ICMP_EQ,
                                                     target, dominators, work)) return true;
  }
  return false;
}

// Show that an earlier byte must be nonzero on the path to the current read
bool precedingByte(const LoadInst &load, const Instruction &target, const DominatorTree &dominators, unsigned &work) {
  SmallVector<const Value *, 4> pending{&load};
  SmallPtrSet<const Value *, 8> visited;
  while (!pending.empty()) {
    const Value *value = pending.pop_back_val();
    if (!visited.insert(value).second) continue;
    if (visited.size() > 64) return false;
    for (const User *user : value->users()) {
      if (!work) return false;
      --work;
      if (const auto *cast = dyn_cast<CastInst>(user);
          cast && (isa<SExtInst>(cast) || isa<ZExtInst>(cast)) && cast->getOperand(0) == value) {
        pending.push_back(cast);
        continue;
      }
      const auto *comparison = dyn_cast<ICmpInst>(user);
      if (!comparison || (comparison->getPredicate() != ICmpInst::ICMP_EQ &&
                          comparison->getPredicate() != ICmpInst::ICMP_NE)) continue;
      const Value *other = comparison->getOperand(0) == value ? comparison->getOperand(1) :
                           comparison->getOperand(1) == value ? comparison->getOperand(0) : nullptr;
      const auto *constant = dyn_cast_or_null<ConstantInt>(other);
      if (!constant) continue;
      const bool equal = comparison->getPredicate() == ICmpInst::ICMP_EQ;
      const bool nonzero = !constant->isZero();
      if (dominatedCondition(*comparison, equal == nonzero, target, dominators, work)) return true;
    }
  }
  return false;
}

// Follow local spills and prove each byte read is within the terminated value
bool environmentReads(const CallBase &call, const DataLayout &layout, const DominatorTree &dominators,
                      SmallPtrSetImpl<const LoadInst *> &reads, unsigned &work) {
  struct Pointer { const Value *value; uint64_t offset; };
  struct Byte { const LoadInst *load; uint64_t offset; };
  SmallVector<Pointer, 16> pending{{&call, 0}};
  DenseMap<const Value *, uint64_t> visited;
  SmallVector<const ICmpInst *, 8> nullChecks;
  SmallVector<Byte, 8> bytes;
  while (!pending.empty()) {
    auto [value, offset] = pending.pop_back_val();
    auto [entry, inserted] = visited.try_emplace(value, offset);
    if (!inserted) {
      if (entry->second != offset) return false;
      continue;
    }
    if (visited.size() > 4096) return false;
    for (const User *user : value->users()) {
      if (!work) return false;
      --work;
      if (const auto *comparison = dyn_cast<ICmpInst>(user)) {
        if (offset != 0 || !nullComparison(*comparison, value)) return false;
        nullChecks.push_back(comparison);
      } else if (const auto *gep = dyn_cast<GetElementPtrInst>(user)) {
        if (gep->getPointerOperand() != value || !gep->hasAllConstantIndices() ||
            gep->getPointerAddressSpace() != 0) return false;
        unsigned bits = layout.getIndexTypeSizeInBits(gep->getPointerOperandType());
        if (!bits || bits > 64) return false;
        APInt change(bits, 0);
        if (!gep->accumulateConstantOffset(layout, change) || change.isNegative() ||
            change.ugt(siteLimit * 16) || offset + change.getZExtValue() > siteLimit * 16) return false;
        pending.push_back({gep, offset + change.getZExtValue()});
      } else if (const auto *cast = dyn_cast<BitCastInst>(user)) {
        if (cast->getOperand(0) != value) return false;
        pending.push_back({cast, offset});
      } else if (const auto *load = dyn_cast<LoadInst>(user)) {
        if (load->getPointerOperand() != value || !load->isSimple() ||
            !load->getType()->isIntegerTy(8)) return false;
        bytes.push_back({load, offset});
      } else if (const auto *store = dyn_cast<StoreInst>(user)) {
        const auto *slot = dyn_cast<AllocaInst>(store->getPointerOperand());
        if (store->getValueOperand() != value || !store->isSimple() || !slot ||
            slot->getFunction() != call.getFunction() || !slot->getAllocatedType()->isPointerTy()) return false;
        const StoreInst *binding = nullptr;
        SmallVector<const LoadInst *, 8> pointers;
        for (const User *slotUser : slot->users()) {
          if (!work) return false;
          --work;
          if (const auto *candidate = dyn_cast<StoreInst>(slotUser); candidate &&
              candidate->getPointerOperand() == slot && candidate->isSimple() &&
              candidate->getValueOperand() == value && !binding) binding = candidate;
          else if (const auto *pointer = dyn_cast<LoadInst>(slotUser); pointer &&
                   pointer->getPointerOperand() == slot && pointer->isSimple()) pointers.push_back(pointer);
          else return false;
        }
        if (!binding) return false;
        for (const LoadInst *pointer : pointers) {
          if (!work || !dominators.dominates(binding, pointer)) return false;
          --work;
          pending.push_back({pointer, offset});
        }
      } else return false;
    }
  }
  for (const Byte &byte : bytes) {
    if (!dominators.isReachableFromEntry(byte.load->getParent()) || byte.offset >= bytes.size()) return false;
    bool nonnull = false;
    for (const ICmpInst *check : nullChecks) {
      if (!work) return false;
      --work;
      if (dominatedCondition(*check, check->getPredicate() == ICmpInst::ICMP_NE, *byte.load, dominators, work)) {
        nonnull = true;
        break;
      }
    }
    if (!nonnull) return false;
    for (uint64_t index = 0; index < byte.offset; ++index) {
      bool known = false;
      for (const Byte &earlier : bytes) {
        if (!work) return false;
        --work;
        if (earlier.offset == index && precedingByte(*earlier.load, *byte.load, dominators, work)) {
          known = true;
          break;
        }
      }
      if (!known) return false;
    }
    reads.insert(byte.load);
  }
  return true;
}

bool readsScopeArgument(const LoadInst &load, const Function &function) {
  if (function.arg_empty() || !function.getName().ends_with("_end")) return false;
  const Value *origin = getUnderlyingObject(load.getPointerOperand());
  if (origin == function.getArg(0)) return true;
  const auto *pointer = dyn_cast<LoadInst>(origin);
  const auto *slot = pointer ? dyn_cast<AllocaInst>(pointer->getPointerOperand()) : nullptr;
  if (!slot || !pointer->isSimple() || slot->getNumUses() > 16) return false;
  unsigned bindings = 0;
  // At O0 the generated guard argument can be spilled into a private local slot
  for (const User *user : slot->users()) {
    if (const auto *store = dyn_cast<StoreInst>(user); store && store->getPointerOperand() == slot &&
        store->getValueOperand() == function.getArg(0) && store->isSimple()) ++bindings;
    else if (const auto *read = dyn_cast<LoadInst>(user); !read || read->getPointerOperand() != slot || !read->isSimple()) return false;
  }
  return bindings == 1;
}

// A mixed proof permits only fixed, in-bounds stack storage
bool boundedStackAccess(const Value *address, Type *type, const DataLayout &layout) {
  if (!address || !address->getType()->isPointerTy() || address->getType()->getPointerAddressSpace() != 0 ||
      !type->isSized()) return false;
  const unsigned bits = layout.getIndexTypeSizeInBits(address->getType());
  if (!bits || bits > 64) return false;
  APInt offset(bits, 0);
  const auto *slot = dyn_cast<AllocaInst>(address->stripAndAccumulateConstantOffsets(layout, offset, false));
  const auto *count = slot ? dyn_cast<ConstantInt>(slot->getArraySize()) : nullptr;
  if (!slot || !slot->isStaticAlloca() || !count || !count->equalsInt(1) || !slot->getAllocatedType()->isSized() ||
      offset.isNegative()) return false;
  const TypeSize size = layout.getTypeAllocSize(slot->getAllocatedType());
  const TypeSize width = layout.getTypeStoreSize(type);
  if (size.isScalable() || width.isScalable() || size.getFixedValue() > 4096) return false;
  const uint64_t start = offset.getZExtValue(), length = size.getFixedValue();
  return start <= length && width.getFixedValue() <= length - start;
}

template <typename SourceMatches>
bool closedCThreadProfile(Module &module, SourceMatches sourceMatches, bool &libc,
                          const DenseSet<const CallBase *> *mixedCalls = nullptr) {
  if (!module.alias_empty() || !module.ifunc_empty() || !module.getModuleInlineAsm().empty()) return false;
  Function *main = module.getFunction("main");
  if (!main || main->isDeclaration()) return false;
  SmallPtrSet<const LoadInst *, 32> environment;
  SmallPtrSet<const CallBase *, 8> environmentCalls;
  const auto &layout = module.getDataLayout();
  DominatorTree dominators(*main);
  unsigned scanned = 0;
  SmallPtrSet<const BasicBlock *, 32> environmentBlocks;
  unsigned environmentWork = siteLimit * 16;
  for (const Function &function : module) for (const BasicBlock &block : function)
    for (const Instruction &instruction : block) {
      if (++scanned > 65'536) return false;
      const auto *call = dyn_cast<CallBase>(&instruction);
      const Function *callee = call ? call->getCalledFunction() : nullptr;
      if (callee && callee->isDeclaration() && callee->getName() == "getenv") {
        environmentBlocks.insert(call->getParent());
        if (call->getFunction() != main ||
            !environmentReads(*call, layout, dominators, environment, environmentWork)) return false;
        environmentCalls.insert(call);
      }
    }
  if (!environmentBlocks.empty()) {
    // Each call executes at most once, so earlier byte checks keep their meaning
    for (auto component = scc_begin(main); !component.isAtEnd(); ++component) {
      if (!component.hasCycle()) continue;
      for (const BasicBlock *block : *component)
        if (environmentBlocks.contains(block)) return false;
    }
  }
  unsigned instructions = 0;
  for (const Function &function : module) {
    if (function.isDeclaration()) continue;
    const bool helper = nativeScopeHelper(function);
    const auto *description = function.getSubprogram();
    if (!helper && (!description || !sourceMatches(description->getFile()))) return false;
    for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
      if (++instructions > 65'536 || isa<FenceInst>(instruction) ||
          isa<AtomicRMWInst>(instruction) || isa<AtomicCmpXchgInst>(instruction)) return false;
      if (const auto *call = dyn_cast<CallBase>(&instruction)) {
        if (mixedCalls && mixedCalls->contains(call)) continue;
        // The bounded main-thread environment read was proven above
        if (mixedCalls && !helper && !environmentCalls.contains(call) &&
            (!call->getCalledFunction() || !nativeScopeHelper(*call->getCalledFunction()))) return false;
        if (!closedThreadCall(*call, helper, main, libc)) return false;
        continue;
      }
      const Value *address;
      Type *type;
      if (const auto *load = dyn_cast<LoadInst>(&instruction)) {
        if (!load->isSimple()) return false;
        if (environment.contains(load)) continue;
        if (helper && readsScopeArgument(*load, function)) continue;
        address = load->getPointerOperand();
        type = load->getType();
      } else if (const auto *store = dyn_cast<StoreInst>(&instruction)) {
        if (!store->isSimple()) return false;
        address = store->getPointerOperand();
        type = store->getValueOperand()->getType();
      } else {
        if (instruction.mayReadOrWriteMemory()) return false;
        continue;
      }
      // Only local automatic storage may lack a compiler-qualified static identity
      if (isa<AllocaInst>(getUnderlyingObject(address))) {
        if (mixedCalls && !helper && !boundedStackAccess(address, type, layout)) return false;
        continue;
      }
      if (helper) return false;
      const auto *location = instruction.getDebugLoc().get();
      if (!location || !sourceMatches(location->getFile()) ||
          !(type->isIntegerTy(8) || type->isIntegerTy(16) || type->isIntegerTy(32) || type->isIntegerTy(64)) ||
          !staticStorage(address, type->getIntegerBitWidth() / 8, layout)) return false;
    }
  }
  if (libc) {
    if (!main->use_empty()) return false;
    // A loader probe must not resolve an application-defined interposer
    if (llvm::any_of(module, [main](const Function &function) {
          return !function.isDeclaration() && &function != main && !function.hasLocalLinkage();
        })) return false;
    if (llvm::any_of(module.globals(), [](const GlobalVariable &global) {
          return !global.isDeclaration() && !global.hasLocalLinkage() && !global.getName().starts_with("llvm.");
        })) return false;
    // The recorder's provider check must call the system loader, not target code
    for (StringRef name : {"dlopen", "dlinfo", "dlclose", "dladdr", "getpid", "syscall", "__errno_location"}) {
      const GlobalValue *symbol = module.getNamedValue(name);
      const auto *declaration = dyn_cast_or_null<Function>(symbol);
      if (symbol && (!declaration || !declaration->isDeclaration())) return false;
    }
    if (module.getNamedValue("witness_qualify_thread_libc")) return false;
  }
  return true;
}
