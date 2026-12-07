// Close process-provider calls across the two exact application IR units
// The receipt remains conditional on the linked objects and loaded providers

struct MixedPeerObligation {
  const CallBase *call = nullptr;
  const Function *target = nullptr;
  unsigned instructionIndex = 0;
  std::optional<unsigned> callbackArgument;
};

struct MixedProcessAnalysis {
  std::unique_ptr<Module> peer;
  bool closed = true;
  std::string reason;
  std::vector<ProcessObligation> c;
  std::vector<ProcessObligation> rust;
  std::vector<MixedPeerObligation> cPeers;
  std::vector<MixedPeerObligation> rustPeers;
};

// Hold one bounded snapshot so the parsed module and checked digest agree
std::unique_ptr<MemoryBuffer> mixedProcessBytes(StringRef path, StringRef expected) {
  if (!processIdentity(expected, 64, 64)) report_fatal_error("mixed process IR digest is invalid");
  const int descriptor = open(path.str().c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW);
  if (descriptor < 0) report_fatal_error("mixed process IR could not be opened");
  auto closeFile = scope_exit([&] { close(descriptor); });
  struct stat before {}, after {}, named {};
  constexpr size_t limit = 8 * 1024 * 1024;
  if (fstat(descriptor, &before) || !S_ISREG(before.st_mode) || before.st_size < 0 ||
      static_cast<uint64_t>(before.st_size) > limit) report_fatal_error("mixed process IR is not a bounded file");
  std::string bytes;
  char chunk[16384];
  for (;;) {
    const ssize_t count = read(descriptor, chunk, sizeof(chunk));
    if (count < 0 && errno == EINTR) continue;
    if (count < 0) report_fatal_error("mixed process IR could not be read");
    if (!count) break;
    if (bytes.size() + static_cast<size_t>(count) > limit) report_fatal_error("mixed process IR exceeds its limit");
    bytes.append(chunk, static_cast<size_t>(count));
  }
  auto same = [](const struct stat &left, const struct stat &right) {
    return left.st_dev == right.st_dev && left.st_ino == right.st_ino && left.st_mode == right.st_mode &&
      left.st_size == right.st_size && left.st_mtim.tv_sec == right.st_mtim.tv_sec &&
      left.st_mtim.tv_nsec == right.st_mtim.tv_nsec && left.st_ctim.tv_sec == right.st_ctim.tv_sec &&
      left.st_ctim.tv_nsec == right.st_ctim.tv_nsec;
  };
  if (fstat(descriptor, &after) || lstat(path.str().c_str(), &named) || !same(before, after) ||
      !same(before, named) || bytes.size() != static_cast<uint64_t>(before.st_size) ||
      toHex(SHA256::hash(arrayRefFromStringRef(bytes)), true) != expected)
    report_fatal_error("mixed process IR identity changed");
  return MemoryBuffer::getMemBufferCopy(bytes, path);
}

// The pass must analyze the module parsed from the same bytes as the claimed input
void mixedProcessCurrent(Module &current, const MemoryBuffer &bytes) {
  LLVMContext context;
  // Parse debug types with the same ODR settings as the active opt module
  if (current.getContext().isODRUniquingDebugTypes()) context.enableDebugTypeODRUniquing();
  SMDiagnostic diagnostic;
  auto snapshot = parseIR(bytes.getMemBufferRef(), diagnostic, context);
  if (!snapshot) report_fatal_error("mixed process input IR is invalid");
  snapshot->setModuleIdentifier(current.getModuleIdentifier());
  std::string actual, expected;
  raw_string_ostream currentOutput(actual), snapshotOutput(expected);
  current.print(currentOutput, nullptr);
  snapshot->print(snapshotOutput, nullptr);
  if (actual != expected) report_fatal_error("mixed process input IR differs from the active module");
}

// A Rust personality with no unwind edge has no handler in this function
bool mixedProcessInactivePersonality(const Function &function) {
  if (!function.doesNotThrow()) return false;
  const auto *personality = dyn_cast<Function>(function.getPersonalityFn()->stripPointerCasts());
  static const std::vector<std::string> arguments = {"scalar32", "scalar32", "scalar64", "data-pointer", "data-pointer"};
  if (!personality || personality->getName() != "rust_eh_personality" || !personality->isDeclaration() ||
      !personality->hasExternalLinkage() || !personality->doesNotThrow() ||
      !processFunctionSignature(*personality, arguments, "scalar32")) return false;
  for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
    if (instruction.isEHPad() || isa<ResumeInst, CleanupReturnInst, CatchReturnInst>(instruction)) return false;
    if (const auto *call = dyn_cast<CallBase>(&instruction);
        call && (!isa<CallInst>(call) || !call->doesNotThrow())) return false;
  }
  return true;
}

// Keep the failed predicate visible without relaxing the process closure
StringRef mixedProcessFunctionIssue(const Function &function) {
  if (function.hasPersonalityFn() && !mixedProcessInactivePersonality(function)) return "personality";
  if (function.hasFnAttribute(Attribute::Naked)) return "naked";
  if (!function.doesNotThrow()) return "missing nounwind";
  if (function.isVarArg()) return "variadic";
  if (function.isInterposable()) return "interposable";
  if (!function.hasExactDefinition()) return "inexact definition";
  if (!function.hasLocalLinkage() && !function.hasExternalLinkage()) return "unsupported linkage";
  return "";
}

// Reject ABI-changing attributes instead of guessing their cross-language meaning
bool mixedProcessCallABI(const CallBase &call, const Function &target) {
  const auto *direct = dyn_cast<CallInst>(&call);
  if (!direct || direct->isMustTailCall() || call.hasOperandBundles() ||
      !sameLinuxCallConv(call.getCallingConv(), target.getCallingConv()) || call.getFunctionType() != target.getFunctionType() ||
      target.isVarArg()) return false;
  for (Attribute::AttrKind attribute : {Attribute::SExt, Attribute::ZExt, Attribute::NoExt, Attribute::InReg})
    if (call.hasRetAttr(attribute) || target.hasRetAttribute(attribute)) return false;
  for (unsigned index = 0; index < call.arg_size(); ++index)
    for (Attribute::AttrKind attribute : {Attribute::ByVal, Attribute::ByRef, Attribute::InAlloca,
        Attribute::Preallocated, Attribute::StructRet, Attribute::SExt, Attribute::ZExt, Attribute::NoExt,
        Attribute::InReg, Attribute::Nest, Attribute::SwiftError, Attribute::SwiftSelf, Attribute::SwiftAsync})
      if (call.paramHasAttr(index, attribute) || target.hasParamAttribute(index, attribute)) return false;
  return true;
}

// Only scalar and data-pointer FFI signatures have an unambiguous supported ABI
bool mixedProcessPeerSignature(const Function &function) {
  auto role = [](Type *type, bool result) {
    return (result && type->isVoidTy()) || type->isIntegerTy(32) || type->isIntegerTy(64) ||
      (type->isPointerTy() && type->getPointerAddressSpace() == 0);
  };
  if (!isLinuxSysVCallConv(function.getCallingConv()) || function.isVarArg() ||
      !role(function.getReturnType(), true)) return false;
  return std::all_of(function.arg_begin(), function.arg_end(),
                     [&](const Argument &argument) { return role(argument.getType(), false); });
}

class MixedProcessGraph {
  Module &c;
  Module &rust;
  const ProcessEffects &effects;
  ProcessTargets pointsTo;
  DenseSet<const Function *> seen;
  DenseMap<const Function *, StringRef> issues;
  SmallVector<const Function *, 32> pending;
  std::vector<MixedPeerObligation> &cPeers;
  std::vector<MixedPeerObligation> &rustPeers;
  std::string closureReason;
  static constexpr size_t functionLimit = 256;
  unsigned work = siteLimit * 64;

  bool failClosure(const Twine &detail) {
    if (closureReason.empty()) closureReason = detail.str();
    return false;
  }

  bool consume() {
    if (!work) return failClosure("mixed process analysis exceeded its limit");
    --work;
    return true;
  }

  Module &other(const Module &module) { return &module == &c ? rust : c; }

  StringRef issue(const Function &function) {
    const auto found = issues.find(&function);
    if (found != issues.end()) return found->second;
    return issues.try_emplace(&function, mixedProcessFunctionIssue(function)).first->second;
  }

  bool add(const Function &function) {
    const StringRef reason = issue(function);
    if (!reason.empty())
      return failClosure(Twine("mixed process function is not closed (") + reason + "): " + function.getName());
    if (seen.insert(&function).second) {
      // This bounds cycles and long callback chains without recursive traversal
      if (seen.size() > functionLimit)
        return failClosure(Twine("mixed process analysis function limit exceeded in ") + function.getName() +
          " (" + (function.getParent() == &c ? "source.c" : "source.rs") + ")");
      pending.push_back(&function);
    }
    return true;
  }

  const Function *definition(const Function &function) {
    if (!function.isDeclaration()) {
      if (!function.hasLocalLinkage() && !function.isDSOLocal()) {
        failClosure("mixed process function binding is unresolved");
        return nullptr;
      }
      return &function;
    }
    if (!function.hasExternalLinkage()) {
      failClosure("mixed process declaration binding is unresolved");
      return nullptr;
    }
    Module &peerModule = other(*function.getParent());
    const auto *target = dyn_cast_or_null<Function>(peerModule.getNamedValue(function.getName()));
    if (!target || target->isDeclaration()) {
      failClosure(Twine("mixed process unverified external provider or absent peer: ") + function.getName());
      return nullptr;
    }
    if (!target->hasExternalLinkage() || !issue(*target).empty() || !mixedProcessPeerSignature(function) ||
        !mixedProcessPeerSignature(*target) || function.getFunctionType() != target->getFunctionType() ||
        !sameLinuxCallConv(function.getCallingConv(), target->getCallingConv())) {
      failClosure(Twine("mixed process peer ABI or type is unresolved: ") + function.getName());
      return nullptr;
    }
    return target;
  }

  // Matching IR names identify a candidate, not the definition chosen by the linker
  bool peer(const CallBase &call, const Function &target, unsigned instructionIndex,
            std::optional<unsigned> callbackArgument = std::nullopt) {
    if (target.getParent() == call.getFunction()->getParent()) return true;
    auto &obligations = call.getFunction()->getParent() == &c ? cPeers : rustPeers;
    if (obligations.size() >= siteLimit) return failClosure("mixed process peer limit exceeded");
    obligations.push_back({&call, &target, instructionIndex, callbackArgument});
    return true;
  }

  // Only inert assembly has a known process effect in this profile
  static bool inertAssembly(StringRef text) {
    text = text.trim();
    return !unsafeProcessAssembly(text) && (text.empty() || text == "nop" || text == "pause");
  }

  void checkModuleSafety(Module &module) {
    checkInstrumentationSafety(module, true);
    for (const GlobalValue &value : module.global_values()) {
      if (!value.hasName() || value.isDeclaration() || value.hasLocalLinkage()) continue;
      const GlobalValue *candidate = other(module).getNamedValue(value.getName());
      if (candidate && !candidate->isDeclaration() && !candidate->hasLocalLinkage())
        report_fatal_error("mixed process modules have conflicting definitions");
    }
    // A peer definition must not replace a reviewed external provider
    for (const auto &effect : effects.symbols) {
      const GlobalValue *value = module.getNamedValue(effect.name);
      if (value && !value->isDeclaration())
        report_fatal_error(Twine("mixed process provider is shadowed: ") + effect.name);
    }
    for (const Function &function : module) {
      if (function.hasFnAttribute(Attribute::SanitizeThread))
        report_fatal_error("mixed process profile excludes thread sanitizer");
    }
  }

  bool checkModuleClosure(Module &module) {
    if (!module.alias_empty() || !module.ifunc_empty() ||
        llvm::any_of(module.getModuleInlineAsm(), [](const auto &fragment) { return !inertAssembly(fragment.Asm); }) ||
        module.getNamedMetadata("llvm.linker.options") || module.getNamedValue("llvm.global_ctors") ||
        module.getNamedValue("llvm.global_dtors"))
      return failClosure("mixed process module has unsupported linkage");
    for (const Function &function : module) {
      for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
        if (!consume()) return false;
        if (const auto *call = dyn_cast<CallBase>(&instruction); call && call->isInlineAsm()) {
          const auto *assembly = dyn_cast<InlineAsm>(call->getCalledOperand());
          if (!isa<CallInst>(call) || call->getNumOperandBundles() != 0 || !assembly || !inertAssembly(assembly->getAsmString()))
            return failClosure(Twine("mixed process inline assembly in ") + function.getName());
        }
      }
    }
    return true;
  }

  std::optional<ProcessObligation> provider(const CallBase &call, const Function &target,
                                            const ProcessProviderEffect &summary, unsigned instructionIndex) {
    if (!effects.recognized || summary.providerClass != "glibc" ||
        (summary.effect != "none" && summary.effect != "terminate") ||
        call.getCallingConv() != CallingConv::C || !mixedProcessCallABI(call, target) ||
        !processFunctionSignature(target, summary.arguments, summary.returns) ||
        call.arg_size() != summary.arguments.size() || !call.doesNotThrow()) {
      failClosure("mixed process provider ABI or effect is unresolved");
      return std::nullopt;
    }
    if (summary.effect == "terminate" && (summary.returns != "void" ||
        !target.hasFnAttribute(Attribute::NoReturn) || !target.hasFnAttribute(Attribute::NoUnwind) ||
        !call.doesNotReturn())) {
      failClosure("mixed process termination is unresolved");
      return std::nullopt;
    }
    std::vector<std::vector<std::string>> callbackTargets;
    for (const ProcessCallbackEffect &callback : summary.callbacks) {
      if (callback.slot) { failClosure("mixed process callback dispatch is unresolved"); return std::nullopt; }
      const Value *operand = call.getArgOperand(callback.argument)->stripPointerCasts();
      const auto *declared = dyn_cast<Function>(operand);
      if (!declared || !processFunctionSignature(*declared, callback.arguments, callback.returns)) {
        failClosure("mixed process callback target is unresolved");
        return std::nullopt;
      }
      const Function *resolved = definition(*declared);
      if (!resolved) return std::nullopt;
      if (!processFunctionSignature(*resolved, callback.arguments, callback.returns)) {
        failClosure("mixed process callback ABI differs");
        return std::nullopt;
      }
      const GlobalValue *sameName = other(*resolved->getParent()).getNamedValue(resolved->getName());
      if (sameName && !sameName->isDeclaration()) {
        failClosure("mixed process callback identity is ambiguous");
        return std::nullopt;
      }
      if (!add(*resolved) || !peer(call, *resolved, instructionIndex, callback.argument)) return std::nullopt;
      callbackTargets.push_back({resolved->getName().str()});
    }
    return ProcessObligation{&call, &summary, std::move(callbackTargets)};
  }

public:
  MixedProcessGraph(Module &cUnit, Module &rustUnit, const ProcessEffects &profile,
                    std::vector<MixedPeerObligation> &cPeerCalls, std::vector<MixedPeerObligation> &rustPeerCalls)
    : c(cUnit), rust(rustUnit), effects(profile), cPeers(cPeerCalls), rustPeers(rustPeerCalls) {}

  std::string analyze(std::vector<ProcessObligation> &cCalls, std::vector<ProcessObligation> &rustCalls) {
    // Safety checks always run completely across both units before any closure shortcut
    checkModuleSafety(c);
    checkModuleSafety(rust);
    if (!checkModuleClosure(c) || !checkModuleClosure(rust)) return closureReason;
    // Root exported and address-taken functions in both modules
    for (const Module *module : {&c, &rust}) for (const Function &function : *module)
      if (!function.isDeclaration() && (!function.hasLocalLinkage() || function.hasAddressTaken()))
        if (!add(function)) return closureReason;
    for (size_t index = 0; index < pending.size(); ++index) {
      const Function &function = *pending[index];
      unsigned instructionIndex = 0;
      for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
        if (!consume()) return closureReason;
        const unsigned currentIndex = instructionIndex++;
        const auto *call = dyn_cast<CallBase>(&instruction);
        if (!call) continue;
        // Module validation already checked every inline assembly instruction
        if (call->isInlineAsm()) continue;
        if (sharedProcessCall(*call)) report_fatal_error("mixed process call is unsafe");
        const auto *target = dyn_cast<Function>(call->getCalledOperand()->stripPointerCasts());
        if (!target) {
          SmallPtrSet<const Function *, 8> candidates;
          if (!pointsTo.resolveTable(call->getCalledOperand(), candidates)) {
            failClosure("mixed process indirect call is unresolved");
            return closureReason;
          }
          for (const Function *candidate : candidates) {
            if (!mixedProcessCallABI(*call, *candidate)) {
              failClosure("mixed process indirect call ABI differs");
              return closureReason;
            }
            if (!add(*candidate)) return closureReason;
          }
          continue;
        }
        if (const auto *intrinsic = dyn_cast<IntrinsicInst>(call)) {
          if (isa<DbgInfoIntrinsic>(intrinsic) || intrinsic->getIntrinsicID() == Intrinsic::lifetime_start ||
              intrinsic->getIntrinsicID() == Intrinsic::lifetime_end) continue;
          if (boundedInlineMemory(*call) && (&*function.getParent() == &c || cast<MemIntrinsic>(intrinsic)->isForceInlined())) continue;
          failClosure("mixed process intrinsic is unresolved");
          return closureReason;
        }
        if (!mixedProcessCallABI(*call, *target)) {
          failClosure("mixed process call ABI differs");
          return closureReason;
        }
        if (target->isDeclaration()) {
          const auto found = llvm::find_if(effects.symbols, [&](const ProcessProviderEffect &entry) {
            return entry.name == target->getName();
          });
          if (found != effects.symbols.end()) {
            auto &obligations = function.getParent() == &c ? cCalls : rustCalls;
            if (obligations.size() >= siteLimit) {
              failClosure("mixed process provider limit exceeded");
              return closureReason;
            }
            auto obligation = provider(*call, *target, *found, currentIndex);
            if (!obligation) return closureReason;
            obligations.push_back(std::move(*obligation));
            continue;
          }
        }
        const Function *resolved = definition(*target);
        if (!resolved) return closureReason;
        if (!mixedProcessCallABI(*call, *resolved)) {
          failClosure("mixed process peer ABI differs");
          return closureReason;
        }
        if (!add(*resolved) || !peer(*call, *resolved, currentIndex)) return closureReason;
      }
    }
    return "";
  }
};

MixedProcessAnalysis mixedProcessAnalyze(Module &current, StringRef source, StringRef language, const ProcessEffects &effects) {
  if (!effects.recognized || !sys::path::is_absolute(source) ||
      sys::path::filename(source) != (language == "c" ? "source.c" : "source.rs"))
    report_fatal_error("mixed process source or profile is invalid");
  const char *peerName = std::getenv("WL_OBSERVER_PEER_IR");
  const char *peerHash = std::getenv("WL_PROCESS_PEER_IR_SHA256");
  const char *unitHash = std::getenv("WL_PROCESS_UNIT_IR_SHA256");
  if (!peerName || !peerHash || !unitHash) report_fatal_error("mixed process IR identity is missing");
  SmallString<256> unitPath(sys::path::parent_path(source)), peerPath(sys::path::parent_path(source));
  sys::path::append(unitPath, language == "c" ? "c.ll" : "rust.ll");
  sys::path::append(peerPath, language == "c" ? "rust.ll" : "c.ll");
  if (current.getModuleIdentifier() != unitPath || StringRef(peerName) != peerPath)
    report_fatal_error("mixed process IR path is invalid");
  auto input = mixedProcessBytes(unitPath, unitHash);
  auto peerBytes = mixedProcessBytes(peerPath, peerHash);
  mixedProcessCurrent(current, *input);
  SMDiagnostic diagnostic;
  auto peer = parseIR(peerBytes->getMemBufferRef(), diagnostic, current.getContext());
  if (!peer || peer->getDataLayoutStr() != current.getDataLayoutStr())
    report_fatal_error("mixed process peer IR is invalid");
  const Triple first(current.getTargetTriple()), second(peer->getTargetTriple());
  if (first.getArch() != Triple::x86_64 || second.getArch() != Triple::x86_64 ||
      first.getOS() != Triple::Linux || second.getOS() != Triple::Linux ||
      first.getEnvironment() != Triple::GNU || second.getEnvironment() != Triple::GNU)
    report_fatal_error("mixed process peer target is invalid");
  MixedProcessAnalysis result;
  result.peer = std::move(peer);
  MixedProcessGraph graph(language == "c" ? current : *result.peer,
    language == "rust" ? current : *result.peer, effects, result.cPeers, result.rustPeers);
  result.reason = graph.analyze(result.c, result.rust);
  if (!result.reason.empty()) {
    result.closed = false;
    result.c.clear();
    result.rust.clear();
    result.cPeers.clear();
    result.rustPeers.clear();
  }
  return result;
}

// The instruction ordinal identifies this call within the hashed input IR function
std::string mixedProcessPeerRows(ArrayRef<MixedPeerObligation> obligations, StringRef language) {
  auto role = [](Type *type) -> StringRef {
    if (type->isVoidTy()) return "void";
    if (type->isIntegerTy(32)) return "i32";
    if (type->isIntegerTy(64)) return "i64";
    return "pointer";
  };
  std::string rows;
  raw_string_ostream output(rows);
  unsigned ordinal = 0;
  for (const MixedPeerObligation &obligation : obligations) {
    json::Array arguments;
    for (const Argument &argument : obligation.target->args()) arguments.push_back(role(argument.getType()));
    json::Object metadata{{"version", 1}, {"siteId", (Twine("peer-") + language + "-" + Twine(++ordinal)).str()},
      {"fromLanguage", language}, {"toLanguage", language == "c" ? "rust" : "c"},
      {"symbol", obligation.target->getName().str()}, {"abi", "sysv-amd64"}, {"arguments", std::move(arguments)},
      {"returns", role(obligation.target->getReturnType())}, {"fromFunction", obligation.call->getFunction()->getName().str()},
      {"instructionIndex", obligation.instructionIndex}, {"kind", obligation.callbackArgument ? "callback" : "direct"}};
    if (obligation.callbackArgument) metadata["callbackArgument"] = *obligation.callbackArgument;
    output << "WL_PROCESS_PEER_OBLIGATION " << json::Value(std::move(metadata)) << "\n";
  }
  return rows;
}

// Serialize both units identically on each pass before retaining the local rows
std::string mixedProcessRows(ArrayRef<ProcessObligation> obligations, StringRef source,
                             StringRef language, const ProcessEffects &effects) {
  const auto sourceHash = mixedSourceHash(source);
  if (!sourceHash) report_fatal_error("mixed process source identity is unavailable");
  std::string rows;
  raw_string_ostream output(rows);
  unsigned ordinal = 0;
  for (const ProcessObligation &obligation : obligations) {
    const ProcessProviderEffect &provider = *obligation.provider;
    json::Array arguments, callbacks;
    for (const auto &argument : provider.arguments) arguments.push_back(argument);
    for (size_t index = 0; index < provider.callbacks.size(); ++index) {
      const ProcessCallbackEffect &callback = provider.callbacks[index];
      json::Array roles, targets;
      for (const auto &role : callback.arguments) roles.push_back(role);
      for (const auto &name : obligation.callbackTargets[index]) targets.push_back(name);
      callbacks.push_back(json::Object{{"argument", callback.argument}, {"dispatch", "direct"},
        {"abi", "sysv-amd64"}, {"arguments", std::move(roles)}, {"returns", callback.returns}, {"targets", std::move(targets)}});
    }
    const DILocation *location = obligation.call->getDebugLoc().get();
    const bool unitLocation = location && mixedSourceMatches(location->getFile(), source);
    json::Object metadata{{"version", 2}, {"siteId", (Twine("provider-") + language + "-" + Twine(++ordinal)).str()},
      {"language", language}, {"sourceSha256", *sourceHash}, {"summarySha256", effects.digest},
      {"inventorySha256", nullptr}, {"callKind", "direct"}, {"symbol", provider.name}, {"abi", provider.abi},
      {"symbolVersion", provider.symbolVersion}, {"effect", provider.effect},
      {"provider", json::Object{{"class", provider.providerClass}, {"buildId", provider.providerIdentity},
        {"objectSha256", provider.providerSha256}}}, {"arguments", std::move(arguments)},
      {"returns", provider.returns}, {"callbacks", std::move(callbacks)},
      {"functionName", obligation.call->getFunction()->getName().str()},
      {"locationSource", unitLocation ? json::Value("compiled-unit") : json::Value(nullptr)},
      {"line", location ? location->getLine() : 0U}, {"column", location ? location->getColumn() : 0U}};
    output << "WL_PROCESS_PROVIDER_OBLIGATION " << json::Value(std::move(metadata)) << "\n";
  }
  return rows;
}

// Inventory runtime calls without treating their effects as trusted

struct RuntimeEffectsPass : PassInfoMixin<RuntimeEffectsPass> {
  PreservedAnalyses run(Module &module, ModuleAnalysisManager &) {
    const char *identity = std::getenv("WL_RUNTIME_IR_SHA256");
    const char *destination = std::getenv("WL_RUNTIME_INVENTORY");
    const StringRef path = module.getModuleIdentifier();
    if (!identity || !destination || !sys::path::is_absolute(path) ||
        StringRef(destination) != (path + ".effects").str())
      report_fatal_error("runtime effect inventory identity is missing");
    auto bytes = mixedProcessBytes(path, identity);
    mixedProcessCurrent(module, *bytes);

    json::Array functions, calls;
    unsigned functionCount = 0, callCount = 0, work = 0;
    auto signature = [](const FunctionType &type) {
      std::string value;
      raw_string_ostream stream(value);
      type.print(stream);
      stream.flush();
      return value;
    };
    for (const Function &function : module) {
      if (++functionCount > siteLimit || function.getName().size() > 2048)
        report_fatal_error("runtime effect function limit exceeded");
      DenseMap<const BasicBlock *, unsigned> blockIndices;
      for (const BasicBlock &block : function) {
        if (blockIndices.size() >= siteLimit * 128) report_fatal_error("runtime effect block limit exceeded");
        const unsigned index = blockIndices.size();
        blockIndices[&block] = index;
      }
      json::Array blocks;
      for (const BasicBlock &block : function) {
        json::Array edges;
        for (const BasicBlock *successor : successors(&block)) edges.push_back(blockIndices.lookup(successor));
        blocks.push_back(json::Object{{"index", blockIndices.lookup(&block)}, {"successors", std::move(edges)}});
      }
      functions.push_back(json::Object{{"name", function.getName().str()}, {"declaration", function.isDeclaration()},
        {"local", function.hasLocalLinkage()}, {"personality", function.hasPersonalityFn()},
        {"noUnwind", function.doesNotThrow()}, {"signature", signature(*function.getFunctionType())},
        {"callingConvention", static_cast<unsigned>(function.getCallingConv())}, {"blocks", std::move(blocks)}});
      unsigned ordinal = 0;
      for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
        if (++work > siteLimit * 128) report_fatal_error("runtime effect instruction limit exceeded");
        const unsigned position = ordinal++;
        const auto *call = dyn_cast<CallBase>(&instruction);
        if (!call) continue;
        if (++callCount > siteLimit * 16) report_fatal_error("runtime effect call limit exceeded");
        const auto *target = dyn_cast<Function>(call->getCalledOperand()->stripPointerCasts());
        const StringRef kind = call->isInlineAsm() ? "inline-asm" : target ? "direct" : "indirect";
        json::Array arguments, callbacks;
        for (unsigned index = 0; index < call->arg_size(); ++index) {
          const auto *value = dyn_cast<Function>(call->getArgOperand(index)->stripPointerCasts());
          if (value) arguments.push_back(json::Object{{"argument", index}, {"target", value->getName().str()}});
          // Known callback slots remain unresolved until their provider and target are bound
          const StringRef name = target ? target->getName() : StringRef();
          const bool callback = (name == "pthread_create" && index == 2) ||
            ((name == "pthread_once" || name == "pthread_key_create") && index == 1) ||
            (name == "__cxa_atexit" && index == 0);
          if (callback) callbacks.push_back(json::Object{{"argument", index},
            {"target", value ? json::Value(value->getName().str()) : json::Value(nullptr)},
            {"signature", value ? json::Value(signature(*value->getFunctionType())) : json::Value(nullptr)},
            {"callingConvention", value ? json::Value(static_cast<unsigned>(value->getCallingConv())) : json::Value(nullptr)}});
        }
        calls.push_back(json::Object{{"caller", function.getName().str()}, {"instructionIndex", position},
          {"block", blockIndices.lookup(&block)},
          {"kind", kind.str()}, {"target", target ? json::Value(target->getName().str()) : json::Value(nullptr)},
          {"declaration", target ? json::Value(target->isDeclaration()) : json::Value(nullptr)},
          {"arguments", std::move(arguments)}, {"callbacks", std::move(callbacks)},
          {"signature", signature(*call->getFunctionType())}, {"callingConvention", static_cast<unsigned>(call->getCallingConv())},
          {"invoke", isa<InvokeInst>(call)}, {"noUnwind", call->doesNotThrow()}});
      }
    }
    json::Object summary{{"version", 1}, {"irSha256", identity}, {"complete", false},
      {"functions", std::move(functions)}, {"calls", std::move(calls)}};
    std::string encoded;
    raw_string_ostream buffer(encoded);
    buffer << json::Value(std::move(summary)) << "\n";
    buffer.flush();
    if (encoded.size() > 16 * 1024 * 1024) report_fatal_error("runtime effect inventory exceeds its limit");
    // Never follow or replace a file at the diagnostic output path
    const int descriptor = open(destination, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (descriptor < 0) report_fatal_error("runtime effect inventory could not be opened");
    raw_fd_ostream output(descriptor, true);
    output << encoded;
    output.flush();
    if (output.has_error()) report_fatal_error("runtime effect inventory could not be written");
    return PreservedAnalyses::all();
  }
};
