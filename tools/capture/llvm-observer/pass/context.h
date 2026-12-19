// Observer pass configuration, hook declarations, and inventory emission

struct AssertionSite {
  unsigned line = 0;
  unsigned column = 0;
  unsigned offset = 0;
  bool emitted = false;
};

struct ObserverConfig {
  const char *sourceFile = nullptr;
  const char *language = nullptr;
  const char *debugSource = nullptr;
  bool isC = false;
  bool isRust = false;
  bool mixedProcess = false;
  bool atomicOnly = false;
  bool focusedLines = false;
  std::set<unsigned> lines;
  std::vector<AssertionSite> assertions;
  std::unique_ptr<raw_fd_ostream> inventoryFile;
  mutable DenseMap<const DIFile *, bool> sourceMatchCache;

  raw_ostream &inventory() const {
    return inventoryFile ? static_cast<raw_ostream &>(*inventoryFile) : errs();
  }

  bool sourceMatches(const DIFile *file) const {
    if (!file) return false;
    if (auto found = sourceMatchCache.find(file); found != sourceMatchCache.end()) return found->second;
    std::string name = file->getFilename().str();
    if (!name.empty() && name.front() != '/') name = (file->getDirectory() + "/" + name).str();
    const bool matched = name == (debugSource && *debugSource ? debugSource : sourceFile);
    sourceMatchCache[file] = matched;
    return matched;
  }
};

ObserverConfig parseObserverConfig() {
  ObserverConfig config;
  config.sourceFile = std::getenv("WL_OBSERVER_SOURCE");
  config.language = std::getenv("WL_OBSERVER_LANGUAGE");
  const char *observerMode = std::getenv("WL_OBSERVER_MODE");
  if (!config.sourceFile || !config.language ||
      (StringRef(config.language) != "c" && StringRef(config.language) != "rust"))
    report_fatal_error("observer source and language are required");
  if (!observerMode || StringRef(observerMode) != "memory")
    report_fatal_error("observer requires compiler memory mode");
  config.isC = StringRef(config.language) == "c";
  config.isRust = StringRef(config.language) == "rust";
  config.debugSource = std::getenv("WL_OBSERVER_DEBUG_SOURCE");

  const char *mixedSelection = std::getenv("WL_PROCESS_MIXED");
  config.mixedProcess = mixedSelection && StringRef(mixedSelection) == "1";
  if (mixedSelection && !config.mixedProcess) report_fatal_error("mixed process selection is invalid");

  const char *focusEnv = std::getenv("WL_OBSERVER_FOCUS");
  StringRef focus = focusEnv ? StringRef(focusEnv) : StringRef("all");
  config.atomicOnly = focus == "atomic";
  config.focusedLines = focus.consume_front("source-lines:");
  if (config.focusedLines && !focus.empty()) {
    SmallVector<StringRef, 64> parts;
    focus.split(parts, ',');
    if (parts.size() > 2000) report_fatal_error("observer focus has too many lines");
    for (StringRef part : parts) {
      unsigned line = 0;
      if (part.empty() || part.getAsInteger(10, line) || !line || line > 2000)
        report_fatal_error("observer focus has an invalid line");
      config.lines.insert(line);
    }
  }
  if (!config.focusedLines && !config.atomicOnly && focus != "all")
    report_fatal_error("observer focus is invalid");

  if (const char *selection = std::getenv("WL_ASSERT_SITES"); selection && *selection) {
    if (!config.isC) report_fatal_error("assertion sites require C source");
    SmallVector<StringRef, 32> entries;
    StringRef(selection).split(entries, ',');
    if (entries.size() > 128) report_fatal_error("too many assertion sites");
    for (StringRef entry : entries) {
      SmallVector<StringRef, 3> fields;
      entry.split(fields, ':');
      unsigned line = 0, column = 0, offset = 0;
      if (fields.size() != 3 || fields[0].getAsInteger(10, line) || !line ||
          fields[1].getAsInteger(10, column) || !column ||
          fields[2].getAsInteger(10, offset) || offset > 65536)
        report_fatal_error("invalid assertion site");
      for (const auto &existing : config.assertions) {
        if ((existing.line == line && existing.column == column) || existing.offset == offset)
          report_fatal_error("duplicate assertion site");
      }
      config.assertions.push_back({line, column, offset, false});
    }
  }

  if (const char *path = std::getenv("WL_OBSERVER_INVENTORY")) {
    std::error_code error;
    config.inventoryFile = std::make_unique<raw_fd_ostream>(path, error, sys::fs::OF_Text);
    if (error) report_fatal_error("observer inventory could not be opened");
  }
  return config;
}

struct ObserverHooks {
  IntegerType *u32 = nullptr;
  IntegerType *u64 = nullptr;
  FunctionCallee fence;
  FunctionCallee memory;
  FunctionCallee memRange;
  FunctionCallee compare;
  FunctionCallee rmw;
  FunctionCallee predicate;
  FunctionCallee callsite;
  FunctionCallee indirectCall;
  FunctionCallee moduleLoad;
  FunctionCallee heapAllocate;
  FunctionCallee heapDirectEnter;
  FunctionCallee heapFreeAttempt;
  FunctionCallee heapNonHeapFreeAttempt;
  FunctionCallee heapFreeComplete;
  FunctionCallee heapReallocAttempt;
  FunctionCallee heapReallocResult;
  FunctionCallee heapAccess;
  FunctionCallee rustAllocEnter;
  FunctionCallee rustAllocLeave;
  FunctionCallee rustDirectEnter;
  FunctionCallee rustDirectLeave;
  FunctionCallee rustHeapAllocate;
  FunctionCallee rustHeapFreeAttempt;
  FunctionCallee rustHeapFreeComplete;
  FunctionCallee rustHeapReallocAttempt;
  FunctionCallee rustHeapReallocResult;
  FunctionCallee heapTransferSame;
  FunctionCallee heapTransferUnavailable;
  FunctionCallee heapTransferAccess;
  FunctionCallee heapTransferFree;
  FunctionCallee heapThreadAvailable;
  FunctionCallee heapThreadBorrowOrigin;
  FunctionCallee heapThreadFree;
  FunctionCallee heapThreadAccess;
};

ObserverHooks declareObserverCoreHooks(Module &module) {
  LLVMContext &context = module.getContext();
  ObserverHooks hooks;
  hooks.u32 = Type::getInt32Ty(context);
  hooks.u64 = Type::getInt64Ty(context);
  auto *voidTy = Type::getVoidTy(context);
  auto *u32 = hooks.u32;
  auto *u64 = hooks.u64;
  hooks.fence = module.getOrInsertFunction("__wl_record_fence", voidTy, u32);
  hooks.memory = module.getOrInsertFunction("__wl_record_memory", voidTy, u32, u32, u32, u64, u64);
  hooks.memRange = module.getOrInsertFunction("__wl_record_memrange", voidTy, u32, u32, u32, u64, u64);
  hooks.compare = module.getOrInsertFunction("__wl_record_compare_exchange", voidTy,
    u32, u32, u64, u64, u64, u64, u32, u32, u32, u32);
  hooks.rmw = module.getOrInsertFunction("__wl_record_atomic_rmw", voidTy,
    u32, u32, u32, u64, u64, u64, u64, u32);
  hooks.predicate = module.getOrInsertFunction("__wl_record_comparison", voidTy,
    u32, u32, u32, u64, u64, u32);
  hooks.callsite = module.getOrInsertFunction("__wl_record_callsite", voidTy, u32);
  hooks.indirectCall = module.getOrInsertFunction("__wl_record_indirect_call", voidTy, u32, u64);
  hooks.moduleLoad = module.getOrInsertFunction("__wl_record_module_load", voidTy, u32, u32, u64);
  hooks.heapAllocate = module.getOrInsertFunction("__wl_heap_allocate", u64, u32, u64, u64, u32, u32);
  hooks.heapDirectEnter = module.getOrInsertFunction("__wl_heap_direct_enter", voidTy);
  hooks.heapFreeAttempt = module.getOrInsertFunction("__wl_heap_free_attempt", u64, u32, u64, u64, u32);
  hooks.heapNonHeapFreeAttempt = module.getOrInsertFunction("__wl_heap_non_heap_free_attempt", u64, u32, u64, u32, u32);
  hooks.heapFreeComplete = module.getOrInsertFunction("__wl_heap_free_complete", voidTy, u32, u64, u32);
  hooks.heapReallocAttempt = module.getOrInsertFunction("__wl_heap_realloc_attempt", u64, u32, u64, u64, u64, u32);
  hooks.heapReallocResult = module.getOrInsertFunction("__wl_heap_realloc_result", u64, u32, u32, u64, u64, u64, u64, u64, u64, u32);
  hooks.heapAccess = module.getOrInsertFunction("__wl_heap_access", voidTy, u32, u64, u64, u32, u32, u32, u32);
  hooks.rustAllocEnter = module.getOrInsertFunction("__wl_rust_alloc_enter", u64, u32, u32);
  hooks.rustAllocLeave = module.getOrInsertFunction("__wl_rust_alloc_leave", voidTy, u64);
  hooks.rustDirectEnter = module.getOrInsertFunction("__wl_rust_direct_enter", voidTy);
  hooks.rustDirectLeave = module.getOrInsertFunction("__wl_rust_direct_leave", voidTy);
  hooks.rustHeapAllocate = module.getOrInsertFunction("__wl_rust_heap_allocate", voidTy, u64, u64, u64);
  hooks.rustHeapFreeAttempt = module.getOrInsertFunction("__wl_rust_heap_free_attempt", u64, u64, u64, u64);
  hooks.rustHeapFreeComplete = module.getOrInsertFunction("__wl_rust_heap_free_complete", voidTy, u64);
  hooks.rustHeapReallocAttempt = module.getOrInsertFunction("__wl_rust_heap_realloc_attempt", u64, u64, u64, u64);
  hooks.rustHeapReallocResult = module.getOrInsertFunction("__wl_rust_heap_realloc_result", voidTy, u64, u64, u64, u64);
  return hooks;
}

void declareObserverTransferHooks(Module &module, ObserverHooks &hooks) {
  LLVMContext &context = module.getContext();
  auto *voidTy = Type::getVoidTy(context);
  auto *u32 = hooks.u32;
  auto *u64 = hooks.u64;
  hooks.heapTransferSame = module.getOrInsertFunction("__wl_heap_transfer_same", u32, u64, u64);
  hooks.heapTransferUnavailable = module.getOrInsertFunction("__wl_heap_transfer_unavailable", voidTy);
  hooks.heapTransferAccess = module.getOrInsertFunction("__wl_heap_transfer_access", voidTy, u32, u64, u64, u64, u32, u32, u32, u32);
  hooks.heapTransferFree = module.getOrInsertFunction("__wl_heap_transfer_free_attempt", u64, u32, u64, u64, u64, u32);
  hooks.heapThreadAvailable = module.getOrInsertFunction("__wl_heap_thread_available", u64, u64);
  hooks.heapThreadBorrowOrigin = module.getOrInsertFunction("__wl_heap_thread_borrow_origin", u64, PointerType::get(context, 0));
  hooks.heapThreadFree = module.getOrInsertFunction("__wl_heap_thread_free_attempt", u64, u32, u64, u32);
  hooks.heapThreadAccess = module.getOrInsertFunction("__wl_heap_thread_access", voidTy, u32, u64, u32, u32, u32, u32);
}

struct ObserverEmitter {
  const Module &module;
  const char *language = nullptr;
  raw_ostream &inventory;
  unsigned nextSite = 0;
  unsigned count = 0;
  unsigned skipped = 0;

  ObserverEmitter(const Module &unit, const ObserverConfig &config)
    : module(unit), language(config.language), inventory(config.inventory()),
      nextSite(config.isC ? 1000000U : 2000000U) {}

  unsigned site(StringRef kind, const Function &function, unsigned line, unsigned column,
                int parameter, bool isAtomic, bool isVolatile, unsigned widthBytes = 0,
                StringRef ordering = "", StringRef failureOrdering = "", StringRef operation = "", bool weak = false,
                StringRef predicate = "", StringRef callee = "", unsigned calleeLine = 0,
                const Value *storageAddress = nullptr, StringRef closedSite = "", unsigned rustCustody = 0,
                StringRef allocator = "c-malloc", StringRef provenance = "", bool peerClosed = false) {
    if (count++ >= siteLimit) report_fatal_error("observer site limit exceeded");
    unsigned id = ++nextSite;
    json::Object metadata{{"id", id}, {"kind", kind.str()}, {"language", language},
      {"functionName", function.getName().str()}, {"line", line}, {"column", column},
      {"atomic", isAtomic}, {"volatile", isVolatile}};
    if (parameter >= 0) metadata["parameter"] = parameter;
    if (widthBytes) metadata["widthBytes"] = widthBytes;
    if (!ordering.empty()) metadata["order"] = ordering.str();
    if (!operation.empty()) metadata["operation"] = operation.str();
    if (kind == "pthread" || kind == "pthread-barrier") metadata["abi"] = "c";
    if (!closedSite.empty()) metadata[operation == "pthread_mutex_init" ? "closedInitSite" :
      operation == "pthread_mutex_unlock" ? "closedUnlockSite" :
      operation == "pthread_mutex_destroy" ? "closedDestroySite" : "closedLockSite"] = closedSite.str();
    if (peerClosed) metadata["peerClosedSite"] = true;
    if (rustCustody) metadata["rustPthreadCustody"] = rustCustody;
    if (kind == "heapallocate" || kind == "heapfree") metadata["allocator"] = allocator.str();
    if (kind == "heapfree" && !provenance.empty()) metadata["provenance"] = provenance.str();
    if (!predicate.empty()) metadata["predicate"] = predicate.str();
    if (!callee.empty()) {
      metadata["callee"] = callee.str();
      metadata["calleeLine"] = calleeLine;
    }
    if (!failureOrdering.empty()) {
      metadata["failureOrder"] = failureOrdering.str();
      metadata["weak"] = weak;
    }
    if (auto storage = staticStorage(storageAddress, widthBytes, module.getDataLayout())) {
      metadata["storage"] = std::move(*storage);
    }
    inventory << "WL_SITE " << json::Value(std::move(metadata)) << "\n";
    return id;
  }

  void skipNamed(StringRef function, unsigned line, unsigned column, StringRef operation, StringRef reason) {
    if (skipped++ >= siteLimit) report_fatal_error("observer skipped site limit exceeded");
    json::Object metadata{{"language", language}, {"functionName", function.str()},
      {"line", line}, {"column", column}, {"operation", operation.str()}, {"reason", reason.str()}};
    inventory << "WL_SKIP " << json::Value(std::move(metadata)) << "\n";
  }

  void skip(const Function &function, unsigned line, unsigned column, StringRef operation, StringRef reason) {
    skipNamed(function.getName(), line, column, operation, reason);
  }
};
