// Exercises production cross-unit proofs on compiler IR

#include "../../../../tools/capture/llvm-observer/pass.cpp"

int main(int argc, char **argv) {
  if (argc == 3 && StringRef(argv[1]) == "--wrappers") {
    LLVMContext context;
    SMDiagnostic diagnostic;
    auto module = parseIRFile(argv[2], diagnostic, context);
    if (!module) {
      diagnostic.print(argv[0], errs());
      return 4;
    }
    SmallVector<CallBase *, 4> candidates;
    for (Function &function : *module) for (BasicBlock &block : function) for (Instruction &instruction : block) {
      auto *call = dyn_cast<CallBase>(&instruction);
      Value *address = nullptr, *value = nullptr;
      unsigned kind = 0;
      StringRef method;
      bool boolean = false, pointer = false, supported = false;
      if (call && (rustVolatileCall(*call, address, value, kind) ||
          (rustAtomicMethod(*call, method, boolean, pointer, supported) && (method == "load" || method == "store"))))
        candidates.push_back(call);
    }
    RustHeapWrapperCache cache;
    for (CallBase *call : candidates) outs() << (rustHeapWrapper(*call, cache) ? "accepted" : "rejected") << "\n";
    return candidates.size() == 2 ? 0 : 6;
  }
  if (argc == 3 && StringRef(argv[1]) == "--uses") {
    LLVMContext context;
    SMDiagnostic diagnostic;
    auto module = parseIRFile(argv[2], diagnostic, context);
    if (!module) {
      diagnostic.print(argv[0], errs());
      return 4;
    }
    Function *target = module->getFunction("target");
    if (!target) return 5;
    Module peer("peer", context);
    outs() << (heapTransferUses(*target, nullptr, peer) ? "accepted" : "rejected") << "\n";
    return 0;
  }
  if (argc == 4) {
    LLVMContext context;
    SMDiagnostic diagnostic;
    auto current = parseIRFile(argv[1], diagnostic, context);
    auto runtime = parseIRFile(argv[2], diagnostic, context);
    auto peer = parseIRFile(argv[3], diagnostic, context);
    if (!current || !runtime || !peer) {
      diagnostic.print(argv[0], errs());
      return 4;
    }
    Function *driver = current->getFunction("driver");
    if (!driver || driver->isDeclaration() || driver->arg_size() != 1) return 5;
    unsigned checked = 0;
    for (BasicBlock &block : *driver) for (Instruction &instruction : block) {
      auto *call = dyn_cast<CallBase>(&instruction);
      Function *target = call ? call->getCalledFunction() : nullptr;
      if (!target || target->isDeclaration() || target->isIntrinsic()) continue;
      if (call->arg_size() != 2 && call->arg_size() != 3) continue;
      Value *pointer = call->getArgOperand(call->arg_size() == 2 ? 0 : 2);
      outs() << (heapObserverPointer(*call, pointer, runtime.get(), *peer) ? "accepted" : "rejected") << "\n";
      ++checked;
    }
    return checked == 1 ? 0 : 6;
  }
  if (argc != 2) return 3;
  LLVMContext context;
  SMDiagnostic diagnostic;
  auto module = parseIRFile(argv[1], diagnostic, context);
  if (!module) {
    diagnostic.print(argv[0], errs());
    return 4;
  }
  Function *driver = module->getFunction("driver");
  Function *target = module->getFunction("target");
  if (!driver || !target) return 5;
  unsigned checked = 0;
  for (BasicBlock &block : *driver) for (Instruction &instruction : block) {
    if (auto *call = dyn_cast<CallInst>(&instruction)) {
      outs() << (heapTransferPointerArg(*call, *target, false).has_value() ? "accepted" : "rejected") << "\n";
      ++checked;
    }
  }
  return checked == 1 ? 0 : 6;
}
