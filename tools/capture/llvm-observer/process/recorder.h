// Only direct calls with the ordinary C ABI can use a recorder proof
bool processRecorderAbi(const CallBase &call, const Function &target) {
  if (!isa<CallInst>(call) || call.getCalledFunction() != &target || call.getFunctionType() != target.getFunctionType() ||
      call.getCallingConv() != CallingConv::C || target.getCallingConv() != CallingConv::C || target.isVarArg() ||
      call.hasOperandBundles() || cast<CallInst>(call).isMustTailCall() || target.hasFnAttribute(Attribute::Naked)) return false;
  for (Attribute::AttrKind attribute : {Attribute::SExt, Attribute::ZExt, Attribute::NoExt, Attribute::InReg})
    if (call.hasRetAttr(attribute) || target.hasRetAttribute(attribute)) return false;
  for (unsigned index = 0; index < call.arg_size(); ++index)
    for (Attribute::AttrKind attribute : {Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
        Attribute::Preallocated, Attribute::StructRet, Attribute::SExt, Attribute::ZExt, Attribute::NoExt,
        Attribute::InReg, Attribute::Nest, Attribute::SwiftError, Attribute::SwiftSelf, Attribute::SwiftAsync})
      if (call.paramHasAttr(index, attribute) || target.hasParamAttribute(index, attribute)) return false;
  return true;
}

// Each event must retain the recorder's exact declaration and calling convention
bool processRecorderEvents(const Function &target) {
  static const std::vector<std::string> eventArgs = {"scalar32", "data-pointer", "scalar64", "scalar64"};
  for (const BasicBlock &block : target) for (const Instruction &instruction : block) {
    const auto *emission = dyn_cast<CallBase>(&instruction);
    if (!emission || isa<DbgInfoIntrinsic>(emission) || isa<MemSetInst>(emission)) continue;
    Function *event = emission->getCalledFunction();
    if (!event || !event->hasExternalLinkage() || !observerEventDeclaration(event) ||
        !processFunctionSignature(*event, eventArgs, "void") || !processRecorderAbi(*emission, *event)) return false;
  }
  return true;
}

bool processRecorderSite(Value *value) {
  const auto *site = dyn_cast<GlobalVariable>(getUnderlyingObject(value));
  StringRef text;
  return site && site->isConstant() && getConstantStringInfo(value, text) && !text.empty() && text.size() <= 63;
}

// Pointer probes may emit address bits but may not save or dereference the pointer
bool processRecorderPointer(CallBase &call, Function &target) {
  const StringRef name = target.getName();
  if (name != "witness_generic_pointer_u8" && name != "witness_generic_pointer_u16" &&
      name != "witness_generic_pointer_u32" && name != "witness_generic_pointer_u64") return false;
  if (target.arg_size() != 2 || !target.getReturnType()->isVoidTy() ||
      !target.getArg(0)->getType()->isPointerTy() || target.getArg(0)->getType()->getPointerAddressSpace() != 0 ||
      !target.getArg(1)->getType()->isPointerTy() || target.getArg(1)->getType()->getPointerAddressSpace() != 0 ||
      !processRecorderSite(call.getArgOperand(1))) return false;
  SmallString<256> header(sys::path::parent_path(std::getenv("WL_OBSERVER_SOURCE")));
  sys::path::append(header, "witness-generic.h");
  const DISubprogram *description = target.getSubprogram();
  const DIFile *file = description ? description->getFile() : nullptr;
  const auto checksum = file ? file->getChecksum() : std::nullopt;
  auto bytes = MemoryBuffer::getFile(header);
  if (!mixedSourceMatches(file, header) || !checksum || checksum->Kind != DIFile::CSK_MD5 || !bytes ||
      checksum->Value != toHex(MD5::hash(arrayRefFromStringRef((*bytes)->getBuffer())), true)) return false;
  return processRecorderEvents(target) && pointerObservationBody(target, true, nullptr, *target.getParent());
}

// A cleanup may read only the guard saved from the matching literal-site entry
bool processRecorderHelper(CallBase &call) {
  Function *target = call.getCalledFunction();
  if (!target || target->isDeclaration() || !target->hasLocalLinkage() || !processRecorderAbi(call, *target)) return false;
  if (processRecorderPointer(call, *target)) return true;
  if (!mixedCHelperBody(*target) || target->getArg(0)->getType()->getPointerAddressSpace() != 0 ||
      !processRecorderEvents(*target)) return false;
  const StringRef name = target->getName();
  const bool thread = name == "witness_generic_thread" || name == "witness_generic_thread_end";
  const bool begin = name == "witness_generic_thread" || name == "witness_generic_scope";
  if (begin) {
    auto *result = cast<StructType>(target->getReturnType());
    const DataLayout &layout = target->getParent()->getDataLayout();
    if (result->isPacked() || result->getElementType(0)->getPointerAddressSpace() != 0 ||
        layout.getPointerSizeInBits(0) != 64 || layout.getTypeAllocSize(result).getFixedValue() != 16 ||
        layout.getStructLayout(result)->getElementOffset(1) != 8) return false;
    if (!processRecorderSite(call.getArgOperand(0))) return false;
    if (thread) {
      const auto *role = dyn_cast<ConstantInt>(call.getArgOperand(1));
      if (!role || role->getValue().ugt(1)) return false;
    }
    return true;
  }

  auto *slot = dyn_cast<AllocaInst>(call.getArgOperand(0));
  if (!slot || slot->getFunction() != call.getFunction()) return false;
  CallBase *entry = nullptr;
  SmallVector<const CallBase *, 4> cleanups;
  auto findEntry = [&](User *user) {
    auto *store = dyn_cast<StoreInst>(user);
    auto *part = store ? dyn_cast<ExtractValueInst>(store->getValueOperand()) : nullptr;
    auto *candidate = part ? dyn_cast<CallBase>(part->getAggregateOperand()) : nullptr;
    if (candidate) entry = candidate;
  };
  for (User *user : slot->users()) {
    if (user == &call || isa<DbgInfoIntrinsic>(user)) continue;
    if (auto *other = dyn_cast<CallBase>(user)) {
      if (other->getCalledFunction() != target || other->arg_size() != 1 || other->getArgOperand(0) != slot ||
          !processRecorderAbi(*other, *target)) return false;
      cleanups.push_back(other);
    } else if (auto *address = dyn_cast<GetElementPtrInst>(user)) {
      for (User *part : address->users()) findEntry(part);
    } else findEntry(user);
  }
  const StringRef expected = thread ? "witness_generic_thread" : "witness_generic_scope";
  return entry && entry->getCalledFunction() && entry->getCalledFunction()->getName() == expected &&
    processRecorderHelper(*entry) && mixedGuard(*entry, call, *call.getFunction(), target->getParent()->getDataLayout(), cleanups);
}
