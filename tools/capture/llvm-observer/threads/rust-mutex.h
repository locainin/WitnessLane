// Connects rustc-resolved calls to the pinned Linux std mutex backend
// Observes the actual futex word without replacing the native guard or result
// Leaves unmatched calls and unsupported transitions out of wait-cycle evidence

struct RustMutexSite {
  unsigned methodLine = 0;
  unsigned methodColumn = 0;
  std::string operation;
  bool expanded = true;
  bool emitted = false;
};

struct RustPthreadCustodySite {
  unsigned line = 0;
  unsigned column = 0;
  unsigned group = 0;
  unsigned start = 0;
  unsigned end = 0;
  std::string operation;
};

struct RustMutexInventory {
  std::vector<RustMutexSite> sites;
  std::vector<RustPthreadCustodySite> pthreadCustody;
  bool complete = false;
};

struct RustMutexBody {
  CallInst *compare = nullptr;
  ICmpInst *trySuccess = nullptr;
  SmallVector<ReturnInst *, 2> returns;
};

constexpr StringLiteral rustCompilerCommit = "ad3d0bc141a02cf446e384136d250a1f6950fed5";

bool rustStdFile(const DIFile *file, StringRef relative) {
  if (!file) return false;
  StringRef filename = file->getFilename();
  StringRef directory = file->getDirectory();
  // A source-free sysroot keeps rustc's virtual directory separate from the filename
  if (filename == relative) return directory.consume_front("/rustc/") && directory == rustCompilerCommit;
  return filename.consume_back(relative) && filename.ends_with("/");
}

StringRef rustMutexItem(const Function *function) {
  const auto *subprogram = function ? function->getSubprogram() : nullptr;
  const auto *type = subprogram ? dyn_cast_or_null<DICompositeType>(subprogram->getScope()) : nullptr;
  const auto *file = subprogram ? subprogram->getFile() : nullptr;
  if (!type || !rustStdFile(file, "library/std/src/sync/poison/mutex.rs") ||
      !type->getName().starts_with("Mutex")) return "";
  const auto *mutex = dyn_cast_or_null<DINamespace>(type->getScope());
  const auto *poison = mutex ? dyn_cast_or_null<DINamespace>(mutex->getScope()) : nullptr;
  const auto *sync = poison ? dyn_cast_or_null<DINamespace>(poison->getScope()) : nullptr;
  const auto *standard = sync ? dyn_cast_or_null<DINamespace>(sync->getScope()) : nullptr;
  if (!standard || standard->getName() != "std" || sync->getName() != "sync" ||
      poison->getName() != "poison" || mutex->getName() != "mutex") return "";
  StringRef name = subprogram->getName();
  if (type->getName().starts_with("Mutex<")) {
    if (name.starts_with("lock<")) return "rust-mutex-lock";
    if (name.starts_with("try_lock<")) return "rust-mutex-try-lock";
  }
  if ((type->getName().starts_with("MutexGuard<") || type->getName().starts_with("MappedMutexGuard<")) &&
      name.starts_with("drop<")) return "guard-drop";
  return "";
}

// A scope that directly borrows a local lock keeps that object alive even while
// nobody holds the lock. A move, a mutable loan or an indirect capture cannot prove this
static const DICompositeType *scopedRustLockType(const CallBase &call,
    const DenseMap<const Value *, const DIType *> &locals, StringRef sharedRefPrefix) {
  const auto *target = call.getCalledFunction();
  const auto *sub = target ? target->getSubprogram() : nullptr;
  if (!sub || !sub->getName().starts_with("scope<") || !rustStdFile(sub->getFile(), "library/std/src/thread/scoped.rs") ||
      call.isMustTailCall() || !call.getType()->isVoidTy() || call.arg_size() != 2 ||
      !isa<AllocaInst>(call.getArgOperand(0)) || !sub->getType() ||
      demangle(target->getName().str()).find("std::thread::scoped::scope::<") != 0) return nullptr;
  auto types = sub->getType()->getTypeArray();
  const auto *env = types.size() == 3 ? dyn_cast_or_null<DICompositeType>(types[1]) : nullptr;
  if (!env || !env->getName().starts_with("{closure_env#") || env->getSizeInBits() != 64 ||
      env->getElements().size() != 1) return nullptr;
  const auto *capture = dyn_cast<DIDerivedType>(env->getElements()[0]);
  const auto *ref = capture ? dyn_cast_or_null<DIDerivedType>(capture->getBaseType()) : nullptr;
  if (!ref || capture->getOffsetInBits() != 0 || ref->getTag() != dwarf::DW_TAG_pointer_type ||
      !ref->getName().starts_with(sharedRefPrefix)) return nullptr;
  const auto *lock = dyn_cast_or_null<DICompositeType>(ref->getBaseType());
  return lock == locals.lookup(call.getArgOperand(0)) ? lock : nullptr;
}

static std::optional<uint64_t> scopedRustMutexOffset(const CallBase &call,
    const DenseMap<const Value *, const DIType *> &locals) {
  const auto *mutex = scopedRustLockType(call, locals, "&std::sync::poison::mutex::Mutex<");
  if (!mutex) return std::nullopt;
  // The journal identifies the 32-bit futex word, which need not start at byte zero
  for (const DINode *node : mutex->getElements()) {
    const auto *field = dyn_cast<DIDerivedType>(node);
    if (field && field->getName() == "inner" && field->getSizeInBits() == 32 &&
        field->getOffsetInBits() % 32 == 0 && mutex->getSizeInBits() >= 32 &&
        field->getOffsetInBits() <= mutex->getSizeInBits() - 32) return field->getOffsetInBits() / 8;
  }
  return std::nullopt;
}

bool rustFutexLocation(const Instruction &instruction, StringRef operation) {
  for (auto *location = instruction.getDebugLoc().get(); location; location = location->getInlinedAt()) {
    const auto *file = location->getFile();
    const auto *subprogram = location->getScope()->getSubprogram();
    if (subprogram && rustStdFile(file, "library/std/src/sys/sync/mutex/futex.rs") &&
        subprogram->getName() == operation) return true;
  }
  return false;
}

bool constantEquals(const Value *value, uint64_t expected) {
  const auto *number = dyn_cast<ConstantInt>(value);
  return number && number->equalsInt(expected);
}

std::optional<RustMutexBody> rustMutexBody(Function &function, bool nonblocking) {
  RustMutexBody body{};
  for (auto &block : function) for (auto &instruction : block) {
    if (auto *returned = dyn_cast<ReturnInst>(&instruction)) body.returns.push_back(returned);
    auto *compare = dyn_cast<CallInst>(&instruction);
    if (!compare || !rustFutexLocation(instruction, nonblocking ? "try_lock" : "lock")) continue;
    const auto *target = compare->getCalledFunction();
    auto *type = dyn_cast<StructType>(compare->getType());
    // The pinned core helper returns Result<u32, u32> with tag zero for success
    if (!target || !target->getSubprogram() ||
        !target->getSubprogram()->getName().starts_with("atomic_compare_exchange<u32>") ||
        !type || type->getNumElements() != 2 || !type->getElementType(0)->isIntegerTy(32) ||
        !type->getElementType(1)->isIntegerTy(32) || compare->arg_size() != 5 ||
        !compare->getArgOperand(0)->getType()->isPointerTy() ||
        !constantEquals(compare->getArgOperand(1), 0) || !constantEquals(compare->getArgOperand(2), 1) ||
        !constantEquals(compare->getArgOperand(3), 2) || !constantEquals(compare->getArgOperand(4), 0)) continue;
    if (body.compare) return std::nullopt;
    body.compare = compare;
  }
  if (!body.compare || body.returns.empty()) return std::nullopt;
  DominatorTree dominators(function);
  for (auto *returned : body.returns) if (!dominators.dominates(body.compare, returned)) return std::nullopt;
  if (!nonblocking) return body;

  // Reuse the backend's actual branch condition, never a second load of the mutex
  for (auto *user : body.compare->users()) {
    auto *tag = dyn_cast<ExtractValueInst>(user);
    if (!tag || tag->getIndices() != ArrayRef<unsigned>{0}) continue;
    for (auto *consumer : tag->users()) {
      auto *extension = dyn_cast<ZExtInst>(consumer);
      if (!extension) continue;
      for (auto *check : extension->users()) {
        auto *success = dyn_cast<ICmpInst>(check);
        if (!success || success->getPredicate() != ICmpInst::ICMP_EQ ||
            success->getOperand(0) != extension || !constantEquals(success->getOperand(1), 0)) continue;
        if (body.trySuccess) return std::nullopt;
        body.trySuccess = success;
      }
    }
  }
  if (!body.trySuccess) return std::nullopt;
  for (auto *returned : body.returns) if (!dominators.dominates(body.trySuccess, returned)) return std::nullopt;
  return body;
}

std::optional<RustMutexInventory> rustMutexSites(const char *path) {
  auto file = MemoryBuffer::getFile(path, /*IsText=*/true);
  if (!file) return std::nullopt;
  StringRef data = (*file)->getBuffer();
  if (data.size() > 2'097'152U || !data.ends_with("\n")) return std::nullopt;
  const auto [first, remaining] = data.split('\n');
  auto header = json::parse(first);
  if (!header) {
    consumeError(header.takeError());
    return std::nullopt;
  }
  const auto *profile = header->getAsObject();
  if (!profile || profile->getInteger("schema") != 1 ||
      profile->getString("compiler") != rustCompilerCommit) return std::nullopt;
  const auto status = profile->getString("status");
  if (status != "complete" && status != "incomplete") return std::nullopt;
  auto count = profile->getInteger("count");
  if (!count || *count < 0 || *count > siteLimit) return std::nullopt;
  std::vector<RustMutexSite> result;
  std::vector<RustPthreadCustodySite> pthreadCustody;
  std::set<uint64_t> pthreadPositions;
  size_t parsed = 0;
  result.reserve(static_cast<size_t>(*count));
  data = remaining;
  while (!data.empty()) {
    if (parsed++ >= static_cast<size_t>(*count)) return std::nullopt;
    const auto [line, suffix] = data.split('\n');
    data = suffix;
    auto value = json::parse(line);
    if (!value) {
      consumeError(value.takeError());
      return std::nullopt;
    }
    const auto *row = value->getAsObject();
    if (!row) return std::nullopt;
    if (auto rowKind = row->getString("kind")) {
      if (*rowKind != "pthread-custody" || row->size() != 7) return std::nullopt;
      const auto operation = row->getString("operation");
      const auto group = row->getInteger("group");
      const auto rowLine = row->getInteger("line");
      const auto column = row->getInteger("column");
      const auto start = row->getInteger("start");
      const auto end = row->getInteger("end");
      if (!operation || (*operation != "pthread_mutex_init" && *operation != "pthread_mutex_lock" &&
          *operation != "pthread_mutex_trylock" && *operation != "pthread_mutex_unlock" &&
          *operation != "pthread_mutex_destroy") || !group || *group < 1 || *group > siteLimit ||
          !rowLine || *rowLine < 1 || *rowLine > 2000 || !column || *column < 1 || *column > 65536 ||
          !start || *start < 0 || !end || *end <= *start || *end > 65536) return std::nullopt;
      // A source position cannot prove two different compiler operations
      const uint64_t position = (static_cast<uint64_t>(*rowLine) << 32) | static_cast<uint64_t>(*column);
      if (!pthreadPositions.insert(position).second) return std::nullopt;
      pthreadCustody.push_back({static_cast<unsigned>(*rowLine), static_cast<unsigned>(*column),
        static_cast<unsigned>(*group), static_cast<unsigned>(*start), static_cast<unsigned>(*end), operation->str()});
      continue;
    }
    const auto operation = row->getString("operation");
    if (!operation) return std::nullopt;
    StringRef kind;
    if (*operation == "mutex-lock") kind = "rust-mutex-lock";
    else if (*operation == "mutex-try-lock") kind = "rust-mutex-try-lock";
    else if (operation->starts_with("condvar-wait")) kind = "rust-condvar-wait";
    else if (*operation == "mutex-guard-escape" || *operation == "mutex-guard-unknown") kind = "rust-mutex-guard-escape";
    else if (*operation == "mutex-indirect") kind = "rust-mutex-indirect";
    else if (*operation == "indirect-call") kind = "rust-indirect-call";
    else if (*operation == "condvar-notify-one" || *operation == "condvar-notify-all") continue;
    else return std::nullopt;
    const auto rowLine = row->getInteger("line");
    const auto column = row->getInteger("column");
    const auto methodLine = row->getInteger("methodLine");
    const auto methodColumn = row->getInteger("methodColumn");
    const auto expanded = row->getBoolean("expanded");
    if (!rowLine || *rowLine < 1 || *rowLine > 2000 || !column || *column < 1 || *column > 65536 ||
        !methodLine || *methodLine < 1 || *methodLine > 2000 || !methodColumn ||
        *methodColumn < 1 || *methodColumn > 65536 || !expanded) return std::nullopt;
    result.push_back({static_cast<unsigned>(*methodLine), static_cast<unsigned>(*methodColumn), kind.str(), *expanded});
  }
  if (parsed != static_cast<size_t>(*count) || (!pthreadCustody.empty() &&
      profile->getString("custodyProfile") != "boxed-pthread-v1")) return std::nullopt;
  return RustMutexInventory{std::move(result), std::move(pthreadCustody), status == "complete"};
}

bool rustMutexFence(const RustMutexSite &site) {
  return site.operation == "rust-condvar-wait" || site.operation == "rust-mutex-guard-escape" ||
    site.operation == "rust-mutex-indirect" || site.operation == "rust-indirect-call";
}

template <class Match, class Site, class Skip>
void observeRustMutexes(Module &module, Match sourceMatches, Site emitSite, Skip skipSite) {
  const char *path = std::getenv("WL_RUST_MUTEX_SITES");
  auto typed = path ? rustMutexSites(path) : std::nullopt;
  // Unconditionally instrument all valid std::sync::Mutex::lock/try_lock/MutexGuard::drop
  // monomorphizations unless out-of-scope Condvar::wait or uninstrumentable guard-drop is present.
  // Macro-expanded, generic, trait-object, and indirect calls fall back to wl-wrap-rust-mutex-* at runtime
  // while skipped gaps (e.g. rust-indirect-call) remain preserved for Axis-2 negative conservatism.
  bool blocked = typed && llvm::any_of(typed->sites, [](const RustMutexSite &site) {
    return site.operation == "rust-condvar-wait";
  });

  // These effects may occur in precompiled code and are not safe to model as a guard drop
  for (const Function &function : module) {
    const auto *subprogram = function.getSubprogram();
    const auto *file = subprogram ? subprogram->getFile() : nullptr;
    if (rustStdFile(file, "library/std/src/sync/poison/condvar.rs") &&
        subprogram->getName().starts_with("wait")) blocked = true;
  }

  DenseMap<Function *, RustMutexBody> bodies;
  SmallVector<AtomicRMWInst *, 8> unlocks;
  if (!blocked) for (Function &function : module) {
    StringRef operation = rustMutexItem(&function);
    if (function.isDeclaration()) {
      if (operation == "guard-drop") blocked = true;
      continue;
    }
    if (operation == "rust-mutex-lock" || operation == "rust-mutex-try-lock") {
      auto body = rustMutexBody(function, operation == "rust-mutex-try-lock");
      if (body) bodies.insert({&function, std::move(*body)});
    }
    // Match the standard backend's actual release, including drops on unwind
    unsigned unlockCount = 0;
    for (auto &block : function) for (auto &instruction : block) {
      auto *exchange = dyn_cast<AtomicRMWInst>(&instruction);
      if (!exchange || !rustFutexLocation(instruction, "unlock")) continue;
      if (exchange->getOperation() != AtomicRMWInst::Xchg || exchange->getOrdering() != AtomicOrdering::Release ||
          !exchange->getValOperand()->getType()->isIntegerTy(32) || !constantEquals(exchange->getValOperand(), 0)) {
        blocked = true;
      } else {
        unlocks.push_back(exchange);
        ++unlockCount;
      }
    }
    if (operation == "guard-drop" && unlockCount != 1) blocked = true;
  }

  LLVMContext &context = module.getContext();
  auto *pointer = PointerType::getUnqual(context);
  auto *voidType = Type::getVoidTy(context);
  auto *u32 = Type::getInt32Ty(context);
  auto *u64 = Type::getInt64Ty(context);
  auto setSite = module.getOrInsertFunction("__wl_rust_mutex_site", voidType, pointer);
  auto request = module.getOrInsertFunction("__wl_rust_mutex_request", u64, pointer, u32);
  auto result = module.getOrInsertFunction("__wl_rust_mutex_result", voidType, u64, pointer, u32);
  auto release = module.getOrInsertFunction("__wl_rust_mutex_release", voidType, pointer);
  auto released = module.getOrInsertFunction("__wl_rust_mutex_released", voidType, pointer);
  SmallPtrSet<Function *, 8> instrumented;
  for (Function &function : module) {
    for (auto &block : function) for (auto &instruction : block) {
      auto *call = dyn_cast<CallBase>(&instruction);
      const auto *location = instruction.getDebugLoc().get();
      if (!call || !location) continue;
      while (location && !sourceMatches(location->getFile())) location = location->getInlinedAt();
      if (!location) continue;
      auto *target = call->getCalledFunction();
      StringRef operation = rustMutexItem(target);
      if (operation != "rust-mutex-lock" && operation != "rust-mutex-try-lock") continue;
      RustMutexSite *match = nullptr;
      if (typed) for (auto &site : typed->sites) {
        if (site.operation != operation || site.expanded ||
            site.methodLine != location->getLine() || site.methodColumn != location->getColumn()) continue;
        if (match) { match = nullptr; break; }
        match = &site;
      }
      const auto *ordinary = dyn_cast<CallInst>(call);
      if (!match || blocked || !bodies.contains(target) || isa<CallBrInst>(call) ||
          (ordinary && ordinary->isMustTailCall())) {
        if (!match) skipSite(function.getName(), location->getLine(), location->getColumn(), operation,
          typed ? "unresolved-rust-mutex-site" : "rust-mutex-resolver-unavailable");
        continue;
      }
      const unsigned id = emitSite(function, match->methodLine, match->methodColumn, operation);
      match->emitted = true;
      IRBuilder<> before(call);
      before.CreateCall(setSite, {before.CreateGlobalString("g-r-rust-mutex-" + std::to_string(id))});
      instrumented.insert(target);
    }
  }
  // Instrument every valid Mutex::lock / Mutex::try_lock body unconditionally (not only direct matched calls)
  if (!blocked) {
    for (auto &entry : bodies) instrumented.insert(entry.first);
  }
  const bool lifecycleGap = blocked || (typed && (!typed->complete || llvm::any_of(typed->sites, rustMutexFence)));
  if (typed) {
    // Retain the causal gap before secondary exclusions it caused
    for (bool fence : {true, false}) for (const auto &site : typed->sites) {
      if (site.emitted || rustMutexFence(site) != fence) continue;
      skipSite("rustc-resolved", site.methodLine, site.methodColumn, site.operation,
        site.operation == "rust-indirect-call" ? "unknown-call-target" :
        lifecycleGap ? "unqualified-rust-mutex-lifecycle" : "unresolved-rust-mutex-site");
    }
  }
  if (blocked || instrumented.empty()) return;

  for (auto *function : instrumented) {
    auto &body = bodies.find(function)->second;
    Value *word = body.compare->getArgOperand(0);
    IRBuilder<> before(body.compare);
    Value *token = before.CreateCall(request, {word, ConstantInt::get(u32, body.trySuccess ? 0 : 1)});
    if (body.trySuccess) {
      IRBuilder<> after(body.trySuccess->getNextNode());
      after.CreateCall(result, {token, word, after.CreateZExt(body.trySuccess, u32)});
    } else {
      for (auto *returned : body.returns) {
        IRBuilder<> after(returned);
        after.CreateCall(result, {token, word, ConstantInt::get(u32, 1)});
      }
    }
  }
  for (auto *exchange : unlocks) {
    Value *word = exchange->getPointerOperand();
    IRBuilder<> before(exchange);
    IRBuilder<> after(exchange->getNextNode());
    before.CreateCall(release, {word});
    after.CreateCall(released, {word});
  }
}

// Bind a Rust-entry proof to the exact C IR used to build the companion object
struct InertCProof { std::string sourceSha256; std::string irSha256; };

std::optional<InertCProof> inertCCompanion(Module &rust, StringRef irPath) {
  const char *rustPath = std::getenv("WL_OBSERVER_SOURCE");
  if (!rustPath || sys::path::filename(irPath) != "c.observed.ll" ||
      sys::path::parent_path(irPath) != sys::path::parent_path(rustPath)) return {};
  auto *main = rust.getFunction("main");
  if (!main || main->isDeclaration() || !main->hasExternalLinkage() || main->getCallingConv() != CallingConv::C ||
      main->isVarArg() || !main->getReturnType()->isIntegerTy(32) || main->arg_size() != 2 ||
      !main->getArg(0)->getType()->isIntegerTy(32) || !main->getArg(1)->getType()->isPointerTy()) return {};

  auto ir = MemoryBuffer::getFile(irPath, /*IsText=*/true);
  if (!ir || (*ir)->getBufferSize() > 1024 * 1024) return {};
  LLVMContext context;
  SMDiagnostic error;
  auto unit = parseIR((*ir)->getMemBufferRef(), error, context);
  if (!unit || !unit->getModuleInlineAsm().empty() || !unit->global_empty() ||
      !unit->alias_empty() || !unit->ifunc_empty()) return {};
  // Even an unused definition or linker directive can change the linked program
  if (llvm::any_of(*unit, [](const Function &fn) { return !fn.isDeclaration() || !fn.use_empty(); })) return {};
  for (const NamedMDNode &item : unit->named_metadata()) {
    const StringRef name = item.getName();
    if (name != "llvm.dbg.cu" && name != "llvm.module.flags" && name != "llvm.ident") return {};
  }
  SmallVector<Module::ModuleFlagEntry, 8> flags;
  unit->getModuleFlagsMetadata(flags);
  for (const auto &flag : flags) {
    const StringRef name = flag.Key->getString();
    const uint64_t expected = name == "Dwarf Version" ? 5 : name == "Debug Info Version" ? 3 :
      (name == "PIC Level" || name == "PIE Level" || name == "uwtable" || name == "frame-pointer") ? 2 : 0;
    const auto *value = mdconst::dyn_extract<ConstantInt>(flag.Val);
    if (!expected || !value || value->getBitWidth() > 64 || value->getZExtValue() != expected) return {};
  }
  // Equivalent vendor names are accepted only for the same pinned platform ABI
  const Triple cTarget(unit->getTargetTriple());
  const Triple rustTarget(rust.getTargetTriple());
  if (cTarget.getArch() != Triple::x86_64 || rustTarget.getArch() != Triple::x86_64 ||
      cTarget.getOS() != Triple::Linux || rustTarget.getOS() != Triple::Linux ||
      cTarget.getEnvironment() != Triple::GNU || rustTarget.getEnvironment() != Triple::GNU ||
      unit->getDataLayoutStr() != rust.getDataLayoutStr()) return {};

  SmallString<256> source(sys::path::parent_path(irPath));
  sys::path::append(source, "source.c");
  if (StringRef(unit->getSourceFileName()) != source) return {};
  auto file = MemoryBuffer::getFile(source, /*IsText=*/true);
  if (!file || (*file)->getBufferSize() > 65536) return {};
  return InertCProof{sha256Hex((*file)->getBuffer()),
    sha256Hex((*ir)->getBuffer())};
}
