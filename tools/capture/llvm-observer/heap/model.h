// On Linux x86-64 GNU, LLVM's CallingConv::C and CallingConv::X86_64_SysV lower to the same SysV AMD64 ABI
bool isLinuxSysVCallConv(CallingConv::ID cc) {
  return cc == CallingConv::C || cc == CallingConv::X86_64_SysV;
}

bool sameLinuxCallConv(CallingConv::ID left, CallingConv::ID right) {
  return left == right || (isLinuxSysVCallConv(left) && isLinuxSysVCallConv(right));
}

struct RustAllocatorGraph {
  DenseSet<const Function *> reachable;
  DenseSet<const Function *> reachableAlloc;
  DenseSet<const Function *> reachableFree;
  bool customAllocator = false;
  bool complete = false;
};

bool rustAllocatorFamily(const Function &function) {
  const auto family = function.getFnAttribute("alloc-family");
  return family.isStringAttribute() && family.getValueAsString() == "__rust_alloc";
}

enum class RustAllocatorOp { None, Alloc, Dealloc, Realloc };

RustAllocatorOp rustAllocatorOp(const Function &function) {
  if (!rustAllocatorFamily(function) || !function.isDeclaration()) return RustAllocatorOp::None;
  const FunctionType *type = function.getFunctionType();
  if (type->isVarArg()) return RustAllocatorOp::None;
  if (type->getNumParams() == 2 && type->getReturnType()->isPointerTy() &&
      type->getParamType(0)->isIntegerTy(64) && type->getParamType(1)->isIntegerTy(64)) {
    return RustAllocatorOp::Alloc;
  }
  if (type->getNumParams() == 3 && type->getReturnType()->isVoidTy() &&
      type->getParamType(0)->isPointerTy() && type->getParamType(1)->isIntegerTy(64) &&
      type->getParamType(2)->isIntegerTy(64)) {
    return RustAllocatorOp::Dealloc;
  }
  if (type->getNumParams() == 4 && type->getReturnType()->isPointerTy() &&
      type->getParamType(0)->isPointerTy() && type->getParamType(1)->isIntegerTy(64) &&
      type->getParamType(2)->isIntegerTy(64) && type->getParamType(3)->isIntegerTy(64)) {
    return RustAllocatorOp::Realloc;
  }
  return RustAllocatorOp::None;
}

// Follow real lowered calls to the Rust allocator family and separate custom global allocators
RustAllocatorGraph rustAllocatorGraph(const Module &module) {
  DenseMap<const Function *, SmallVector<const Function *, 4>> callers;
  DenseSet<const Function *> reachable;
  DenseSet<const Function *> reachableAlloc;
  DenseSet<const Function *> reachableFree;
  SmallVector<const Function *, 32> pending;
  SmallVector<const Function *, 32> pendingAlloc;
  SmallVector<const Function *, 32> pendingFree;
  bool customAllocator = false;
  unsigned work = 0;
  for (const Function &function : module) {
    if (rustAllocatorFamily(function)) {
      if (!function.isDeclaration()) customAllocator = true;
      reachable.insert(&function);
      pending.push_back(&function);
      const RustAllocatorOp op = rustAllocatorOp(function);
      if (op == RustAllocatorOp::Alloc || op == RustAllocatorOp::Realloc) {
        if (reachableAlloc.insert(&function).second) pendingAlloc.push_back(&function);
      }
      if (op == RustAllocatorOp::Dealloc || op == RustAllocatorOp::Realloc) {
        if (reachableFree.insert(&function).second) pendingFree.push_back(&function);
      }
    }
    for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
      if (++work > siteLimit * 64) return {{}, {}, {}, false, false};
      const auto *call = dyn_cast<CallBase>(&instruction);
      const Function *target = call ? call->getCalledFunction() : nullptr;
      if (target) callers[target].push_back(&function);
    }
  }
  auto propagate = [&](DenseSet<const Function *> &set, SmallVector<const Function *, 32> &queue) {
    for (size_t index = 0; index < queue.size(); ++index) {
      const auto found = callers.find(queue[index]);
      if (found == callers.end()) continue;
      for (const Function *caller : found->second) {
        if (set.insert(caller).second) queue.push_back(caller);
      }
    }
  };
  propagate(reachable, pending);
  propagate(reachableAlloc, pendingAlloc);
  propagate(reachableFree, pendingFree);
  return {std::move(reachable), std::move(reachableAlloc), std::move(reachableFree), customAllocator, true};
}

std::optional<json::Object> staticStorage(const Value *address, unsigned width, const DataLayout &layout) {
  if (!address || !address->getType()->isPointerTy() ||
      address->getType()->getPointerAddressSpace() != 0) return std::nullopt;
  unsigned bits = layout.getIndexTypeSizeInBits(address->getType());
  if (!bits || bits > 64) return std::nullopt;
  APInt offset(bits, 0);
  const Value *origin = address->stripAndAccumulateConstantOffsets(layout, offset, false);
  const auto *global = dyn_cast<GlobalVariable>(origin);
  if (!global || !global->hasLocalLinkage() || !global->hasInitializer() || global->isThreadLocal() ||
      global->getAddressSpace() != 0 || global->hasAtLeastLocalUnnamedAddr() ||
      !global->getValueType()->isSized() || global->getName().empty() || global->getName().size() > 512 ||
      offset.isNegative()) return std::nullopt;
  TypeSize size = layout.getTypeAllocSize(global->getValueType());
  if (size.isScalable()) return std::nullopt;
  uint64_t length = size.getFixedValue();
  uint64_t start = offset.getZExtValue();
  if (!length || start > length || width > length - start) return std::nullopt;
  return json::Object{{"kind", "static-global"}, {"symbol", global->getName().str()},
    {"sizeBytes", std::to_string(length)}, {"offsetBytes", std::to_string(start)}};
}

struct HeapPlan {
  std::set<Instruction *> allocations;
  DenseMap<Instruction *, Instruction *> origins;
  DenseMap<Instruction *, uint64_t> alignmentMasks;
  std::set<Instruction *> escaped;
  DenseSet<Instruction *> escapedUses;
};

bool cAllocatorCall(CallInst *call, StringRef name) {
  Function *target = call ? call->getCalledFunction() : nullptr;
  if (!target || !target->isDeclaration() || target->getName() != name ||
      call->getCallingConv() != CallingConv::C) return false;
  if (name == "calloc") return call->arg_size() == 2 && call->getType()->isPointerTy() &&
    call->getArgOperand(0)->getType()->isIntegerTy(64) && call->getArgOperand(1)->getType()->isIntegerTy(64);
  if (name == "realloc") return call->arg_size() == 2 && call->getType()->isPointerTy() &&
    call->getArgOperand(0)->getType()->isPointerTy() && call->getArgOperand(1)->getType()->isIntegerTy(64);
  if (call->arg_size() != 1) return false;
  if (name == "malloc") return call->getType()->isPointerTy() && call->getArgOperand(0)->getType()->isIntegerTy(64);
  return name == "free" && call->getType()->isVoidTy() && call->getArgOperand(0)->getType()->isPointerTy();
}
