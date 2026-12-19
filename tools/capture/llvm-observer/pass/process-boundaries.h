// Process provider obligation analysis, boundary call marking, and receipt emission

struct ProcessBoundaryState {
  ProcessEffects summaries;
  std::optional<MixedProcessAnalysis> mixedAnalysis;
  SingleProcessAnalysis singleAnalysis;
  std::vector<ProcessObligation> obligations;
  std::string mixedCRows;
  std::string mixedRustRows;
  std::string mixedCPeerRows;
  std::string mixedRustPeerRows;
  DenseSet<const Function *> reachable;
  bool unmappedBoundary = false;
  bool traversalLimited = false;
};

ProcessBoundaryState analyzeProcessBoundaries(Module &module, const ObserverConfig &config) {
  ProcessBoundaryState state;
  state.summaries = processEffectSummary(config.sourceFile);
  if (config.mixedProcess) {
    state.mixedAnalysis = mixedProcessAnalyze(module, config.sourceFile, config.language, state.summaries);
    if (state.mixedAnalysis->closed) {
      SmallString<256> cSource(sys::path::parent_path(config.sourceFile));
      SmallString<256> rustSource(sys::path::parent_path(config.sourceFile));
      sys::path::append(cSource, "source.c");
      sys::path::append(rustSource, "source.rs");
      state.mixedCRows = mixedProcessRows(state.mixedAnalysis->c, cSource, "c", state.summaries);
      state.mixedRustRows = mixedProcessRows(state.mixedAnalysis->rust, rustSource, "rust", state.summaries);
      state.mixedCPeerRows = mixedProcessPeerRows(state.mixedAnalysis->cPeers, "c");
      state.mixedRustPeerRows = mixedProcessPeerRows(state.mixedAnalysis->rustPeers, "rust");
      state.obligations = config.isC ? state.mixedAnalysis->c : state.mixedAnalysis->rust;
    }
  } else {
    state.singleAnalysis = rejectSharedProcessControl(module, config.isC,
      config.isC && mixedTrustedHeader(module, config.sourceFile), state.summaries);
    state.obligations = std::move(state.singleAnalysis.obligations);
  }
  return state;
}

void emitProcessProviderObligations(const ProcessBoundaryState &state, const ObserverConfig &config) {
  raw_ostream &inventory = config.inventory();
  if (config.mixedProcess) {
    if (state.mixedAnalysis && state.mixedAnalysis->closed) {
      inventory << (config.isC ? state.mixedCRows : state.mixedRustRows);
      inventory << (config.isC ? state.mixedCPeerRows : state.mixedRustPeerRows);
    }
    return;
  }
  if (!state.singleAnalysis.closed || state.obligations.empty()) return;
  const auto sourceHash = mixedSourceHash(config.sourceFile);
  if (!sourceHash) report_fatal_error("process provider source identity is unavailable");
  unsigned ordinal = 0;
  for (const ProcessObligation &obligation : state.obligations) {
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
    const bool unitLocation = location && mixedSourceMatches(location->getFile(),
      config.debugSource && *config.debugSource ? config.debugSource : config.sourceFile);
    json::Object metadata{{"version", 1}, {"siteId", (Twine("provider-") + config.language + "-" + Twine(++ordinal)).str()},
      {"language", config.language}, {"sourceSha256", *sourceHash}, {"summarySha256", state.summaries.digest},
      {"inventorySha256", nullptr}, {"callKind", "direct"}, {"symbol", provider.name}, {"abi", provider.abi},
      {"symbolVersion", provider.symbolVersion}, {"effect", provider.effect},
      {"provider", json::Object{{"class", provider.providerClass}, {"buildId", provider.providerIdentity},
        {"objectSha256", provider.providerSha256}}}, {"arguments", std::move(arguments)},
      {"returns", provider.returns}, {"callbacks", std::move(callbacks)},
      {"functionName", obligation.call->getFunction()->getName().str()},
      {"locationSource", unitLocation ? json::Value("compiled-unit") : json::Value(nullptr)},
      {"line", location ? location->getLine() : 0U}, {"column", location ? location->getColumn() : 0U}};
    inventory << "WL_PROCESS_PROVIDER_OBLIGATION " << json::Value(std::move(metadata)) << "\n";
  }
}

// Header and generated bodies can contain calls without an authored location
void scanUnmappedProcessBoundaries(const Module &module, const ObserverConfig &config,
                                   ProcessBoundaryState &state, ObserverEmitter &emitter) {
  if (config.isRust) {
    SmallVector<const Function *, 32> pending;
    for (const Function &function : module) {
      const auto *subprogram = function.getSubprogram();
      if (!function.isDeclaration() && subprogram && config.sourceMatches(subprogram->getFile()) &&
          state.reachable.insert(&function).second)
        pending.push_back(&function);
    }
    unsigned work = siteLimit * 64;
    for (size_t index = 0; index < pending.size() && !state.unmappedBoundary; ++index) {
      for (const BasicBlock &block : *pending[index]) for (const Instruction &instruction : block) {
        if (!work) { state.traversalLimited = true; state.unmappedBoundary = true; break; }
        --work;
        const auto *call = dyn_cast<CallBase>(&instruction);
        const auto *target = call ? dyn_cast<Function>(call->getCalledOperand()->stripPointerCastsAndAliases()) : nullptr;
        if (target && !target->isDeclaration() && state.reachable.insert(target).second) pending.push_back(target);
      }
    }
  }
  for (const Function &function : module) {
    if (state.unmappedBoundary) break;
    const auto *subprogram = function.getSubprogram();
    if (function.isDeclaration() || (subprogram && config.sourceMatches(subprogram->getFile()))) continue;
    for (const BasicBlock &block : function) for (const Instruction &instruction : block) {
      const auto *call = dyn_cast<CallBase>(&instruction);
      // Unreachable generic dispatch does not imply an escape from authored code
      if (call && (config.isC || state.reachable.contains(&function) || call->isInlineAsm() ||
          isa<Function>(call->getCalledOperand()->stripPointerCastsAndAliases())) && processBoundaryCall(*call))
        state.unmappedBoundary = true;
    }
    if (state.unmappedBoundary) break;
  }
  // A named process function can be passed into otherwise unlocated dispatch code
  for (const Function &function : module) {
    if (state.unmappedBoundary) break;
    if (!processBoundaryName(function.getName())) continue;
    if (llvm::any_of(function.uses(), [](const Use &use) {
          const auto *call = dyn_cast<CallBase>(use.getUser());
          return !call || !call->isCallee(&use);
        })) {
      state.unmappedBoundary = true;
    }
  }
  if (state.unmappedBoundary) emitter.skipNamed("<unmapped>", 0, 0, "process-boundary",
    state.traversalLimited ? "analysis-limit" : "unsupported-operation");
}

// Mark only calls that actually execute, before an operation can leave the process group
void markProcessBoundaries(Module &module, const ObserverConfig &config,
                           const ProcessBoundaryState &state, ObserverEmitter &emitter) {
  LLVMContext &context = module.getContext();
  bool boundaryAddressTaken = false;
  for (const Function &function : module) {
    const StringRef name = function.getName();
    if (!processBoundaryName(name) && name != "dlopen" && name != "dlmopen") continue;
    if (llvm::any_of(function.uses(), [](const Use &use) {
          const auto *call = dyn_cast<CallBase>(use.getUser());
          return !call || !call->isCallee(&use);
        })) {
      boundaryAddressTaken = true;
      break;
    }
  }
  SmallVector<CallBase *, 64> processCalls;
  SmallVector<CallBase *, 64> indirectBoundaryChecks;
  bool unmarkableProcessBoundary = state.unmappedBoundary || !module.getModuleInlineAsm().empty();
  for (Function &function : module) {
    if (function.isDeclaration()) continue;
    const auto *subprogram = function.getSubprogram();
    const bool authored = subprogram && config.sourceMatches(subprogram->getFile());
    for (BasicBlock &block : function) for (Instruction &instruction : block) {
      auto *call = dyn_cast<CallBase>(&instruction);
      if (!call) continue;
      const auto *target = dyn_cast<Function>(call->getCalledOperand()->stripPointerCastsAndAliases());
      const bool loader = target && (target->getName() == "dlopen" || target->getName() == "dlmopen");
      const bool boundary = loader || ((config.isC || authored || state.reachable.contains(&function) ||
          state.traversalLimited || call->isInlineAsm() || target) && processBoundaryCall(*call));
      if (!boundary) continue;
      // A naked function cannot safely call the marker using the normal ABI
      if (function.hasFnAttribute(Attribute::Naked)) unmarkableProcessBoundary = true;
      else if (!target && !call->isInlineAsm() && !boundaryAddressTaken) indirectBoundaryChecks.push_back(call);
      else processCalls.push_back(call);
    }
  }
  if (!processCalls.empty()) {
    if (module.getNamedValue("__wl_mark_process_boundary")) report_fatal_error("reserved process boundary symbol");
    auto marker = module.getOrInsertFunction("__wl_mark_process_boundary", Type::getVoidTy(context));
    cast<Function>(marker.getCallee())->setVisibility(GlobalValue::HiddenVisibility);
    for (CallBase *call : processCalls) {
      IRBuilder<> before(call);
      before.CreateCall(marker);
    }
  }
  if (!indirectBoundaryChecks.empty()) {
    if (module.getNamedValue("__wl_check_indirect_boundary")) report_fatal_error("reserved process boundary symbol");
    auto *voidPtr = PointerType::getUnqual(context);
    auto checker = module.getOrInsertFunction("__wl_check_indirect_boundary", Type::getVoidTy(context), voidPtr);
    cast<Function>(checker.getCallee())->setVisibility(GlobalValue::HiddenVisibility);
    for (CallBase *call : indirectBoundaryChecks) {
      IRBuilder<> before(call);
      Value *callee = call->getCalledOperand();
      if (callee->getType() != voidPtr) callee = before.CreatePointerCast(callee, voidPtr);
      before.CreateCall(checker, {callee});
    }
  }
  // A paired profile requires explicit marker coverage from both passes. Neither
  // unresolved library calls nor cross-object bindings can be discharged here
  if (state.mixedAnalysis && state.mixedAnalysis->closed && !unmarkableProcessBoundary &&
      state.mixedAnalysis->c.empty() && state.mixedAnalysis->rust.empty() &&
      state.mixedAnalysis->cPeers.empty() && state.mixedAnalysis->rustPeers.empty())
    config.inventory() << "WL_PROCESS_PROVIDER_BOUNDARIES {\"version\":1}\n";
  if (!config.mixedProcess && state.singleAnalysis.closed && !unmarkableProcessBoundary && state.obligations.empty())
    config.inventory() << "WL_PROCESS_BOUNDARY_PROFILE {\"version\":1}\n";
  if (!module.getModuleInlineAsm().empty())
    emitter.skipNamed("<module>", 0, 0, "process-boundary", "unsupported-control-flow");
}

// A final receipt makes a truncated inventory fail the builder's check
void emitProcessProviderSummary(const ProcessBoundaryState &state, const ObserverConfig &config) {
  raw_ostream &inventory = config.inventory();
  if (config.mixedProcess && state.mixedAnalysis) {
    if (state.mixedAnalysis->closed) {
      inventory << "WL_PROCESS_PROVIDER_SUMMARY {\"version\":2,\"summarySha256\":\"" << state.summaries.digest
        << "\",\"obligations\":" << state.obligations.size()
        << ",\"cObligations\":" << state.mixedAnalysis->c.size()
        << ",\"rustObligations\":" << state.mixedAnalysis->rust.size()
        << ",\"cObligationsSha256\":\"" << sha256Hex(state.mixedCRows)
        << "\",\"rustObligationsSha256\":\"" << sha256Hex(state.mixedRustRows)
        << "\",\"cPeerObligations\":" << state.mixedAnalysis->cPeers.size()
        << ",\"rustPeerObligations\":" << state.mixedAnalysis->rustPeers.size()
        << ",\"cPeerObligationsSha256\":\"" << sha256Hex(state.mixedCPeerRows)
        << "\",\"rustPeerObligationsSha256\":\"" << sha256Hex(state.mixedRustPeerRows) << "\"}\n";
    } else {
      json::Object incomplete{{"reason", state.mixedAnalysis->reason.substr(0, 512)},
        {"summarySha256", state.summaries.digest}, {"version", 2}};
      inventory << "WL_PROCESS_PROVIDER_INCOMPLETE " << json::Value(std::move(incomplete)) << "\n";
    }
  } else if (config.isC && state.summaries.recognized) {
    if (state.singleAnalysis.closed) {
      inventory << "WL_PROCESS_PROVIDER_SUMMARY {\"version\":1,\"summarySha256\":\"" << state.summaries.digest
        << "\",\"obligations\":" << state.obligations.size() << "}\n";
    } else {
      json::Object incomplete{{"reason", state.singleAnalysis.reason.substr(0, 512)},
        {"summarySha256", state.summaries.digest}, {"version", 1}};
      inventory << "WL_PROCESS_PROVIDER_INCOMPLETE " << json::Value(std::move(incomplete)) << "\n";
    }
  }
}
