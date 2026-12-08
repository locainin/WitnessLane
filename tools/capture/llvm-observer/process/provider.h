bool containsInlineAssembly(const Module &module) {
  if (!module.getModuleInlineAsm().empty()) return true;
  for (const Function &function : module)
    for (const BasicBlock &block : function)
      for (const Instruction &instruction : block)
        if (const auto *call = dyn_cast<CallBase>(&instruction); call && call->isInlineAsm()) return true;
  return false;
}

// Other processes and replacement programs do not share the capture coverage
bool processBoundaryName(StringRef name) {
  static constexpr StringLiteral operations[] = {
    "fork", "_Fork", "__fork", "__libc_fork", "forkpty", "vfork", "__vfork", "__libc_vfork",
    "clone", "__clone", "clone3", "daemon",
    "execl", "execle", "execlp", "execv", "execve", "execvp", "execvpe", "execveat", "fexecve",
    "posix_spawn", "posix_spawnp", "pidfd_spawn", "pidfd_spawnp",
    "system", "__libc_system", "popen", "popen64", "_IO_popen", "wordexp", "syscall", "__syscall"};
  if (std::any_of(std::begin(operations), std::end(operations), [&](StringRef operation) { return name == operation; }))
    return true;
  // Rust's public process methods enter the precompiled standard library
  if (!name.contains("7process") || !name.contains("7Command")) return false;
  const std::string symbol = demangle(name.str());
  const StringRef resolved(symbol);
  return resolved.contains("std::process::Command") &&
    (resolved.ends_with(">::spawn") || resolved.ends_with(">::status") || resolved.ends_with(">::output") || resolved.ends_with(">::exec"));
}

// A terminating call cannot be classified as having no process effect
bool processTerminationName(StringRef name) {
  return name == "_Exit" || name == "_exit" || name == "exit" || name == "quick_exit" || name == "abort";
}

bool processBoundaryCall(const CallBase &call) {
  if (call.isInlineAsm()) {
    const auto *assembly = dyn_cast<InlineAsm>(call.getCalledOperand());
    return !assembly || !assembly->getAsmString().empty();
  }
  const auto *target = dyn_cast<Function>(call.getCalledOperand()->stripPointerCastsAndAliases());
  return !target || processBoundaryName(target->getName());
}

// A shared-address-space child must never resume in instrumented caller code
bool unsafeCloneFlags(const Value *value) {
  const auto *constant = dyn_cast<ConstantInt>(value);
  const uint64_t unsafeMask = static_cast<uint64_t>(CLONE_VM) | static_cast<uint64_t>(CLONE_VFORK);
  return !constant || (constant->getValue().getLimitedValue() & unsafeMask) != 0;
}

bool sharedProcessSymbol(StringRef name) {
  return name == "vfork" || name == "__vfork" || name == "__libc_vfork" || name == "clone" ||
    name == "__clone" || name == "clone3" || name == "syscall" || name == "__syscall";
}

bool unsafeProcessAssembly(StringRef assembly) {
  const std::string lower = assembly.lower();
  const StringRef text(lower);
  // Directives may encode instructions without spelling out their mnemonic
  return text.contains('.') || text.contains("syscall") || text.contains("sysenter") || text.contains("vfork") ||
    text.contains("clone") || text.contains("int") || text.contains("call") || text.contains("jmp");
}

// Unwrap Rust's uninlined CStr::as_ptr identity helper at -O0 without allowing dynamic lookup
bool resolveConstantDlsymSymbol(const Value *operand, StringRef &symbol) {
  if (getConstantStringInfo(operand, symbol)) return true;
  const auto *call = dyn_cast<CallBase>(operand->stripPointerCasts());
  if (!call || call->arg_size() != 2 || call->hasOperandBundles()) return false;
  const Function *callee = call->getCalledFunction();
  if (!callee || callee->isDeclaration() || !callee->hasLocalLinkage() ||
      callee->arg_size() != 2 || callee->size() != 1 || callee->getInstructionCount() > 32) return false;
  const std::string resolved = demangle(callee->getName().str());
  const StringRef name(resolved);
  if (!name.contains("core::ffi::c_str::CStr") || !name.contains("::as_ptr")) return false;
  const Argument *first = callee->getArg(0);
  if (!first->getType()->isPointerTy()) return false;
  bool returned = false;
  for (const Instruction &instruction : callee->getEntryBlock()) {
    if (isa<DbgInfoIntrinsic>(&instruction) || isa<AllocaInst>(&instruction) || isa<GetElementPtrInst>(&instruction)) continue;
    if (const auto *store = dyn_cast<StoreInst>(&instruction); store &&
        isa<AllocaInst>(getUnderlyingObject(store->getPointerOperand()))) continue;
    if (const auto *ret = dyn_cast<ReturnInst>(&instruction); ret && ret->getReturnValue() == first) {
      returned = true;
      continue;
    }
    return false;
  }
  return returned && getConstantStringInfo(call->getArgOperand(0), symbol);
}

bool sharedProcessCall(const CallBase &call) {
  if (call.isInlineAsm()) {
    const auto *assembly = dyn_cast<InlineAsm>(call.getCalledOperand());
    return !assembly || unsafeProcessAssembly(assembly->getAsmString());
  }
  const auto *target = dyn_cast<Function>(call.getCalledOperand()->stripPointerCastsAndAliases());
  if (!target) return false;
  const StringRef name = target->getName();
  if (name == "vfork" || name == "__vfork" || name == "__libc_vfork") return true;
  if (name == "clone3") return true;
  if (name == "clone" || name == "__clone") return call.arg_size() < 3 || unsafeCloneFlags(call.getArgOperand(2));
  if (name == "syscall" || name == "__syscall") {
    if (call.arg_empty()) return true;
    const auto *number = dyn_cast<ConstantInt>(call.getArgOperand(0));
    if (!number) return true;
    const uint64_t value = number->getValue().getLimitedValue();
    if (value == SYS_vfork || value == SYS_clone3) return true;
    return value == SYS_clone && (call.arg_size() < 2 || unsafeCloneFlags(call.getArgOperand(1)));
  }
  if (name == "dlsym" || name == "dlvsym") {
    StringRef symbol;
    if (call.arg_size() < 2 || !resolveConstantDlsymSymbol(call.getArgOperand(1), symbol)) return true;
    return sharedProcessSymbol(symbol);
  }
  return false;
}

struct ProcessCallbackEffect {
  unsigned argument = 0;
  std::optional<unsigned> slot;
  std::vector<std::string> arguments;
  std::string returns;
};

struct ProcessProviderEffect {
  std::string name;
  std::string abi;
  std::string symbolVersion;
  std::string effect;
  std::string providerClass;
  std::string providerIdentity;
  std::string providerSha256;
  std::string compilerSha256;
  std::vector<std::string> arguments;
  std::string returns;
  std::vector<ProcessCallbackEffect> callbacks;
};

struct ProcessEffects {
  std::vector<ProcessProviderEffect> symbols;
  std::string digest;
  bool recognized = false;
};

struct ProcessObligation {
  const CallBase *call = nullptr;
  const ProcessProviderEffect *provider = nullptr;
  std::vector<std::vector<std::string>> callbackTargets;
};

// These bytes identify the reviewed process-effect assumptions, not a loaded provider
constexpr StringLiteral processProviderProfileSha256 = "91554227a6a9fd58770539585fc738aebba06848036fc82331efdbe65ce330c2";

bool processArgumentRole(StringRef role, bool allowCallback) {
  return role == "scalar32" || role == "scalar64" || role == "data-pointer" || role == "return-derived-pointer" ||
    (allowCallback && role == "callback-pointer");
}

bool processReturnRole(StringRef role) {
  return role == "void" || role == "scalar32" || role == "scalar64" || role == "data-pointer" ||
    role == "return-derived-pointer" || role == "unknown";
}

// Lowercase hexadecimal identities have one canonical representation
bool processIdentity(StringRef value, size_t minimum, size_t maximum) {
  if (value.size() < minimum || value.size() > maximum || value.size() % 2) return false;
  return llvm::all_of(value, [](char ch) { return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'); });
}

// LLVM's JSON object map keeps only one value for a repeated property
size_t processSummaryFields(StringRef text) {
  size_t fields = 0;
  bool quoted = false, escaped = false;
  for (char ch : text) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch == '\\') escaped = true;
      else if (ch == '"') quoted = false;
    } else if (ch == '"') quoted = true;
    else if (ch == ':') ++fields;
  }
  return fields;
}

[[noreturn]] void failProcessEffectSummary() {
  report_fatal_error("process effect summary failed verification");
}

ProcessEffects processEffectSummary(StringRef source) {
  const char *path = std::getenv("WL_PROCESS_SUMMARY");
  const char *hash = std::getenv("WL_PROCESS_SUMMARY_SHA256");
  if (!path && !hash) return {};
  if (!path || !hash || !processIdentity(hash, 64, 64) || !sys::path::is_absolute(path) ||
      sys::path::parent_path(path) != sys::path::parent_path(source)) failProcessEffectSummary();
  auto contents = MemoryBuffer::getFile(path);
  if (!contents || (*contents)->getBufferSize() > 1024 * 1024 ||
      toHex(SHA256::hash(arrayRefFromStringRef((*contents)->getBuffer())), true) != hash) failProcessEffectSummary();
  auto document = json::parse((*contents)->getBuffer());
  if (!document) failProcessEffectSummary();
  const auto *root = document->getAsObject();
  const auto *symbols = root ? root->getArray("symbols") : nullptr;
  const auto version = root ? root->getInteger("version") : std::nullopt;
  const auto *interpreter = root ? root->getObject("interpreter") : nullptr;
  if (!root || !version || (*version != 1 && *version != 2) || root->size() != (*version == 1 ? 2U : 3U) ||
      !symbols || symbols->empty() || symbols->size() > 512) failProcessEffectSummary();
  if (*version == 2) {
    const auto interpreterPath = interpreter ? interpreter->getString("path") : std::nullopt;
    const auto object = interpreter ? interpreter->getString("objectSha256") : std::nullopt;
    const auto buildId = interpreter ? interpreter->getString("buildId") : std::nullopt;
    if (!interpreter || interpreter->size() != 3 || !interpreterPath || !sys::path::is_absolute(*interpreterPath) || interpreterPath->size() <= 1 || interpreterPath->size() > 4096 ||
        interpreterPath->contains('\0') || interpreterPath->contains('$') || interpreterPath->contains(':') || interpreterPath->contains("//") ||
        interpreterPath->contains("/./") || interpreterPath->contains("/../") || interpreterPath->ends_with("/.") || interpreterPath->ends_with("/..") || interpreterPath->ends_with("/") ||
        !object || !processIdentity(*object, 64, 64) || !buildId || !processIdentity(*buildId, 32, 128)) failProcessEffectSummary();
  }
  std::vector<ProcessProviderEffect> result;
  std::set<std::string> names;
  size_t fields = root->size() + (interpreter ? interpreter->size() : 0);
  for (const auto &entry : *symbols) {
    const auto *row = entry.getAsObject();
    const auto name = row ? row->getString("name") : std::nullopt;
    const auto abi = row ? row->getString("abi") : std::nullopt;
    const auto symbolVersion = row ? row->getString("symbolVersion") : std::nullopt;
    const auto effect = row ? row->getString("effect") : std::nullopt;
    const auto *provider = row ? row->getObject("provider") : nullptr;
    const auto *arguments = row ? row->getArray("arguments") : nullptr;
    const auto returns = row ? row->getString("returns") : std::nullopt;
    const auto *callbacks = row ? row->getArray("callbacks") : nullptr;
    if (!row || row->size() != 8 || !name || name->empty() || name->size() > 512 ||
        !abi || *abi != "sysv-amd64" || !symbolVersion || symbolVersion->empty() || symbolVersion->size() > 64 || !effect ||
        (*effect != "none" && *effect != "terminate" && *effect != "boundary" && *effect != "shared-address-space" && *effect != "unknown") ||
        !provider || !arguments || arguments->size() > 255 || !returns || !processReturnRole(*returns) ||
        !callbacks || callbacks->size() > 16 || !names.insert(name->str()).second) failProcessEffectSummary();
    fields += row->size() + provider->size();
    for (char ch : *name) if (!(isAlnum(ch) || ch == '_' || ch == '.' || ch == '$')) failProcessEffectSummary();
    if ((processBoundaryName(*name) || sharedProcessSymbol(*name) || processTerminationName(*name)) && *effect == "none") failProcessEffectSummary();
    const auto providerClass = provider->getString("class");
    if (!providerClass) failProcessEffectSummary();
    ProcessProviderEffect parsed;
    parsed.name = name->str();
    parsed.abi = abi->str();
    parsed.symbolVersion = symbolVersion->str();
    parsed.effect = effect->str();
    parsed.providerClass = providerClass->str();
    parsed.returns = returns->str();
    for (const auto &item : *arguments) {
      const auto argument = item.getAsString();
      if (!argument || !processArgumentRole(*argument, true)) failProcessEffectSummary();
      parsed.arguments.push_back(argument->str());
    }
    if (*providerClass == "glibc") {
      const auto buildId = provider->getString("buildId");
      const auto object = provider->getString("objectSha256");
      if (!symbolVersion->starts_with("GLIBC_") || symbolVersion->size() <= 6 || provider->size() != 3 || !buildId || !processIdentity(*buildId, 32, 128) ||
          !object || !processIdentity(*object, 64, 64)) failProcessEffectSummary();
      for (char ch : symbolVersion->drop_front(6)) if (!(isDigit(ch) || ch == '.')) failProcessEffectSummary();
      parsed.providerIdentity = buildId->str();
      parsed.providerSha256 = object->str();
    } else if (*providerClass == "rust-std") {
      const auto archive = provider->getString("archiveSha256");
      const auto object = provider->getString("moduleSha256");
      const auto compiler = provider->getString("rustcSha256");
      if (*symbolVersion != "unversioned" || provider->size() != 4 || !archive || !processIdentity(*archive, 64, 64) ||
          !object || !processIdentity(*object, 64, 64) || !compiler || !processIdentity(*compiler, 64, 64)) failProcessEffectSummary();
      parsed.providerIdentity = archive->str();
      parsed.providerSha256 = object->str();
      parsed.compilerSha256 = compiler->str();
    } else failProcessEffectSummary();
    std::set<unsigned> positions;
    for (const auto &item : *callbacks) {
      const auto *callback = item.getAsObject();
      const auto argument = callback ? callback->getInteger("argument") : std::nullopt;
      const auto dispatch = callback ? callback->getString("dispatch") : std::nullopt;
      const auto callbackABI = callback ? callback->getString("abi") : std::nullopt;
      const auto *callbackArgs = callback ? callback->getArray("arguments") : nullptr;
      const auto callbackReturn = callback ? callback->getString("returns") : std::nullopt;
      if (!callback || !argument || *argument < 0 || *argument > 255 || !dispatch || !callbackABI ||
          *callbackABI != "sysv-amd64" || !callbackArgs || callbackArgs->size() > 255 ||
          !callbackReturn || !processReturnRole(*callbackReturn) || *callbackReturn == "unknown") failProcessEffectSummary();
      // The position is bounded before conversion and before indexing arguments
      const unsigned argumentIndex = static_cast<unsigned>(*argument);
      if (argumentIndex >= parsed.arguments.size() || parsed.arguments[argumentIndex] != "callback-pointer" ||
          !positions.insert(argumentIndex).second) failProcessEffectSummary();
      fields += callback->size();
      std::optional<unsigned> slot;
      if (*dispatch == "direct") {
        if (callback->size() != 5) failProcessEffectSummary();
      } else if (*dispatch == "vtable") {
        const auto value = callback->getInteger("slot");
        if (callback->size() != 6 || !value || *value < 0 || *value > 255) failProcessEffectSummary();
        slot = static_cast<unsigned>(*value);
      } else failProcessEffectSummary();
      ProcessCallbackEffect callbackEffect{argumentIndex, slot, {}, callbackReturn->str()};
      for (const auto &callbackArg : *callbackArgs) {
        const auto role = callbackArg.getAsString();
        if (!role || !processArgumentRole(*role, false)) failProcessEffectSummary();
        callbackEffect.arguments.push_back(role->str());
      }
      parsed.callbacks.push_back(std::move(callbackEffect));
    }
    for (size_t index = 0; index < parsed.arguments.size(); ++index)
      if (parsed.arguments[index] == "callback-pointer" && positions.find(static_cast<unsigned>(index)) == positions.end()) failProcessEffectSummary();
    result.push_back(std::move(parsed));
  }
  if (processSummaryFields((*contents)->getBuffer()) != fields) failProcessEffectSummary();
  return {std::move(result), hash, StringRef(hash) == processProviderProfileSha256};
}
