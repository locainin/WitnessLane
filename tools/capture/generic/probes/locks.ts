// Plans probes for supported lock operations
// Selects C wrappers and tracks supported Rust scoped workers
// Keeps unsupported synchronization outside recorded ownership

import { Parser, type Node as SyntaxNode, type Tree } from "web-tree-sitter";
import { walk } from "../../../../src/server/parsers/common";
import { loadLanguages, parseWithDeadline } from "../../../../src/server/parsers/loader";
import { rustBindingNames } from "../source/scope";
import { cCallContext, defaultMutexes, hasOpaqueCArguments, type CCallContext } from "./c-lock-context";

export interface LockEdit {
  start: number;
  end: number;
  text: string;
  order?: number;
}

export interface LockSite {
  id: string;
  language: "c" | "rust";
  kind: "lock-request" | "lock-release" | "lock-init" | "lock-destroy" | "thread-create" | "thread-detach" | "join" |
    "barrier-init" | "barrier-wait" | "barrier-destroy";
  start: number;
  end: number;
}

export interface LockPlan {
  edits: { c: LockEdit[]; rust: LockEdit[] };
  sites: LockSite[];
  limitations: string[];
  coverage: "partial";
  coverageAssumptions: string[];
}

type Language = "c" | "rust";

function addSite(plan: LockPlan, language: Language, kind: LockSite["kind"], node: SyntaxNode): LockSite {
  const site: LockSite = { id: `${language === "c" ? "c" : "r"}-${kind}-${node.startIndex}`, language, kind,
    start: node.startIndex, end: node.endIndex };
  plan.sites.push(site);
  return site;
}

const cCalls: Record<string, { wrapper: string; kind: LockSite["kind"]; arguments: number }> = {
  pthread_mutex_lock: { wrapper: "witness_mutex_lock", kind: "lock-request", arguments: 1 },
  pthread_mutex_trylock: { wrapper: "witness_mutex_trylock", kind: "lock-request", arguments: 1 },
  pthread_mutex_unlock: { wrapper: "witness_mutex_unlock", kind: "lock-release", arguments: 1 },
  pthread_mutex_init: { wrapper: "witness_mutex_init", kind: "lock-init", arguments: 2 },
  pthread_mutex_destroy: { wrapper: "witness_mutex_destroy", kind: "lock-destroy", arguments: 1 },
  pthread_create: { wrapper: "witness_thread_create", kind: "thread-create", arguments: 4 },
  pthread_join: { wrapper: "witness_thread_join", kind: "join", arguments: 2 },
  pthread_detach: { wrapper: "witness_thread_detach", kind: "thread-detach", arguments: 1 },
  pthread_barrier_init: { wrapper: "witness_barrier_init", kind: "barrier-init", arguments: 3 },
  pthread_barrier_wait: { wrapper: "witness_barrier_wait", kind: "barrier-wait", arguments: 1 },
  pthread_barrier_destroy: { wrapper: "witness_barrier_destroy", kind: "barrier-destroy", arguments: 1 },
};
const cRuntimeNames = new Set([...Object.values(cCalls).map((call) => call.wrapper),
  "witness_mutex_lock_default", "witness_mutex_trylock_default", "witness_mutex_unlock_default",
  "witness_thread_id",
  "witness_thread_token", "witness_thread_observe", "witness_join_observe"]);

function noteCMacro(node: SyntaxNode, plan: LockPlan): void {
  if (["preproc_def", "preproc_function_def"].includes(node.type) &&
      (node.type === "preproc_function_def" || node.childForFieldName("value")?.text.includes("pthread_"))) {
    plan.limitations.push("C macro expansion may hide synchronization");
  }
}

function isIndirectCCall(node: SyntaxNode): boolean {
  if (node.type !== "identifier" || !Object.hasOwn(cCalls, node.text)) return false;
  const parent = node.parent;
  return parent?.type !== "call_expression" || !parent.childForFieldName("function")?.equals(node);
}

function ambiguousCCalls(root: SyntaxNode, plan: LockPlan): Set<string> {
  const ambiguous = new Set<string>();
  for (const node of walk(root)) {
    noteCMacro(node, plan);
    if (!isIndirectCCall(node)) continue;
    ambiguous.add(node.text);
    plan.limitations.push(`Indirect or redeclared ${node.text} synchronization is not observed`);
  }
  return ambiguous;
}

function isDefaultCCall(fn: SyntaxNode, args: SyntaxNode, defaults: Set<string>): boolean {
  const address = args.namedChildren[0];
  const target = address?.childForFieldName("argument");
  const name = target?.type === "identifier" ? target.text :
    target?.type === "subscript_expression" && target.childForFieldName("argument")?.type === "identifier"
      ? target.childForFieldName("argument")!.text : null;
  return ["pthread_mutex_lock", "pthread_mutex_trylock", "pthread_mutex_unlock"].includes(fn.text) &&
    address?.type === "pointer_expression" && address.firstChild?.text === "&" &&
    name !== null && defaults.has(name);
}

function noteUnsupportedCCall(fn: SyntaxNode, args: SyntaxNode, plan: LockPlan): void {
  if (fn.text.startsWith("pthread_mutex_") && !fn.text.startsWith("pthread_mutexattr_")) {
    plan.limitations.push(`Unsupported ${fn.text} synchronization`);
  } else if (["pthread_cond_wait", "pthread_cond_timedwait", "pthread_cond_clockwait"].includes(fn.text)) {
    plan.limitations.push(`${fn.text} does not establish signal ordering`);
  } else if (["pthread_cancel",
    "pthread_barrier_init", "pthread_barrier_wait", "pthread_barrier_destroy", "fork", "vfork"].includes(fn.text)) {
    plan.limitations.push(`Unsupported ${fn.text} synchronization`);
  } else if (fn.text === "pthread_mutexattr_settype" && args.namedChildren[1]?.text !== "PTHREAD_MUTEX_NORMAL") {
    plan.limitations.push("Unsupported pthread mutex type attributes");
  } else if (fn.text.startsWith("pthread_mutexattr_set") && fn.text !== "pthread_mutexattr_settype") {
    plan.limitations.push(`Unsupported ${fn.text} synchronization`);
  }
}

function noteCThreadAttributes(fn: SyntaxNode, args: SyntaxNode, plan: LockPlan): void {
  if (fn.text === "pthread_create" && !["0", "NULL"].includes(args.namedChildren[1]?.text ?? "")) {
    plan.limitations.push("pthread_create with attributes may create detached threads");
  }
}

function addCProbe(node: SyntaxNode, fn: SyntaxNode, args: SyntaxNode, defaults: Set<string>, plan: LockPlan): void {
  const spec = cCalls[fn.text]!;
  if (args.namedChildren.length !== spec.arguments) {
    plan.limitations.push(`Unsupported ${fn.text} argument list`);
    return;
  }
  noteCThreadAttributes(fn, args, plan);
  if (fn.text === "pthread_detach") plan.limitations.push("Unsupported pthread_detach synchronization");
  const site = addSite(plan, "c", spec.kind, node);
  if (spec.kind.startsWith("barrier-")) {
    plan.limitations.push("C barrier generations and reused lifetimes are not inferred from addresses");
  }
  const defaultMutex = isDefaultCCall(fn, args, defaults);
  plan.edits.c.push({ start: fn.startIndex, end: fn.endIndex, text: `${spec.wrapper}${defaultMutex ? "_default" : ""}` });
  plan.edits.c.push({ start: args.endIndex - 1, end: args.endIndex - 1, text: `, "${site.id}"` });
}

function planCCall(node: SyntaxNode, defaults: Set<string>, ambiguous: Set<string>, context: CCallContext, plan: LockPlan): void {
  if (node.type !== "call_expression") return;
  const fn = node.childForFieldName("function");
  const args = node.childForFieldName("arguments");
  if (!fn || fn.type !== "identifier" || !args) return;
  if (!cCalls[fn.text]) noteUnsupportedCCall(fn, args, plan);
  else if (!ambiguous.has(fn.text)) {
    if (hasOpaqueCArguments(node, context)) plan.limitations.push("Synchronization in opaque C call arguments is not observed");
    else addCProbe(node, fn, args, defaults, plan);
  }
}

function planC(root: SyntaxNode, plan: LockPlan): void {
  const ambiguous = ambiguousCCalls(root, plan);
  const defaults = defaultMutexes(root);
  const context = cCallContext(root);
  for (const node of walk(root)) planCCall(node, defaults, ambiguous, context, plan);
}

const rustNamedTypes = new Set(["struct_item", "enum_item", "union_item", "type_item", "trait_item",
  "mod_item", "extern_crate_declaration", "type_parameter"]);

function rustTypeConflict(node: SyntaxNode): boolean {
  return rustNamedTypes.has(node.type) && ["std", "sync", "thread", "Mutex"].includes(node.childForFieldName("name")?.text ?? "");
}

function safeUnsafeRustAttribute(attribute: SyntaxNode): boolean {
  const argumentsNode = attribute.childForFieldName("arguments");
  return argumentsNode?.namedChildren.length === 1 && argumentsNode.namedChildren[0]?.text === "no_mangle";
}

function rustUncertainAttribute(node: SyntaxNode): boolean {
  if (!["attribute_item", "inner_attribute_item"].includes(node.type)) return false;
  const attribute = node.namedChildren[0];
  const name = attribute?.namedChildren[0];
  if (name?.type !== "identifier") return true;
  if (["no_mangle", "inline", "cold", "allow", "warn", "deny", "forbid", "must_use", "track_caller"].includes(name.text)) return false;
  return name.text !== "unsafe" || !attribute || !safeUnsafeRustAttribute(attribute);
}

function ambiguousRustTypes(root: SyntaxNode): boolean {
  for (const node of walk(root)) {
    if (["use_as_clause", "use_wildcard"].includes(node.type) || rustTypeConflict(node) || rustUncertainAttribute(node)) return true;
  }
  return false;
}

function importsStdThread(root: SyntaxNode, ambiguous: boolean): boolean {
  if (ambiguous) return false;
  return root.namedChildren.some((node) => {
    const argument = node.type === "use_declaration" ? node.childForFieldName("argument") : null;
    return argument?.type === "scoped_identifier" && argument.childForFieldName("path")?.text === "std" &&
      argument.childForFieldName("name")?.text === "thread";
  });
}

interface RustScopeParts { body: SyntaxNode; name: string }
interface RustSpawn { call: SyntaxNode; closure: SyntaxNode }

function rustScopeClosure(node: SyntaxNode): SyntaxNode | null {
  const args = node.childForFieldName("arguments");
  const closure = args?.namedChildren[0];
  if (args?.namedChildren.length !== 1 || closure?.type !== "closure_expression") return null;
  return closure;
}

function rustScopeParts(node: SyntaxNode): RustScopeParts | null {
  const closure = rustScopeClosure(node);
  if (!closure) return null;
  const body = closure.childForFieldName("body");
  const params = closure.childForFieldName("parameters")?.namedChildren;
  if (body?.type !== "block" || params?.length !== 1 || params[0]?.type !== "identifier") return null;
  return { body, name: params[0].text };
}

function isRustScope(fn: SyntaxNode | null): boolean {
  return fn?.type === "scoped_identifier" && ["std::thread::scope", "thread::scope"].includes(fn.text);
}

function isRustScopeSpawn(fn: SyntaxNode | null, scopeName: string): boolean {
  return fn?.type === "field_expression" && fn.childForFieldName("value")?.text === scopeName &&
    fn.childForFieldName("field")?.text === "spawn";
}

function rustSpawn(node: SyntaxNode): RustSpawn | null {
  const args = node.childForFieldName("arguments")?.namedChildren;
  const work = args?.[0];
  // Explicit handle joins need their own target-lifetime tracking
  if (node.parent?.type !== "expression_statement" || args?.length !== 1 || work?.type !== "closure_expression") return null;
  return { call: node, closure: work };
}

function rustScopeSpawns(body: SyntaxNode, scopeName: string, plan: LockPlan): RustSpawn[] | null {
  const spawns: RustSpawn[] = [];
  for (const child of walk(body)) {
    if (rustBindingNames(child).includes(scopeName)) {
      plan.limitations.push("Rust thread creation and join relationships are not qualified");
      return null;
    }
    if (child.type !== "call_expression") continue;
    const fn = child.childForFieldName("function");
    if (isRustScope(fn)) {
      plan.limitations.push("Nested Rust scoped threads are not observed");
      return null;
    }
    if (!isRustScopeSpawn(fn, scopeName)) continue;
    const spawn = rustSpawn(child);
    if (!spawn) {
      plan.limitations.push("Unsupported Rust scoped thread handle");
      return null;
    }
    spawns.push(spawn);
  }
  return spawns;
}

function addRustScopeEdits(node: SyntaxNode, body: SyntaxNode, spawns: RustSpawn[], plan: LockPlan): void {
  const site = addSite(plan, "rust", "join", node);
  const group = `__witnesslane_lock_scope_${node.startIndex}`;
  const groupRef = `__witnesslane_lock_scope_ref_${node.startIndex}`;
  const result = `__witnesslane_lock_result_${node.startIndex}`;
  plan.edits.rust.push({ start: node.startIndex, end: node.startIndex,
    text: `{ let ${group} = __witnesslane_locks::Scope::new(c"${site.id}"); let ${groupRef} = &${group}; let ${result} = `, order: -2 });
  plan.edits.rust.push({ start: node.endIndex, end: node.endIndex,
    text: `; ${group}.finish(); ${result} }`, order: 2 });
  plan.edits.rust.push({ start: body.startIndex + 1, end: body.startIndex + 1,
    text: ` let __witnesslane_lock_wait_${node.startIndex} = ${groupRef}.before_join(); ` });
  for (const spawn of spawns) {
    const spawnSite = addSite(plan, "rust", "thread-create", spawn.call);
    plan.edits.rust.push({ start: spawn.closure.startIndex, end: spawn.closure.startIndex,
      text: `${groupRef}.wrap(c"${spawnSite.id}", `, order: -2 });
    plan.edits.rust.push({ start: spawn.closure.endIndex, end: spawn.closure.endIndex, text: ")", order: 2 });
  }
}

function planRustScope(node: SyntaxNode, plan: LockPlan): void {
  const scope = rustScopeParts(node);
  if (!scope) {
    plan.limitations.push("Unsupported Rust scoped thread form");
    return;
  }
  const spawns = rustScopeSpawns(scope.body, scope.name, plan);
  if (!spawns || spawns.length === 0) return;
  addRustScopeEdits(node, scope.body, spawns, plan);
}

interface RustContext { ambiguous: boolean; thread: boolean }

function insideRustModule(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "mod_item") return true;
  }
  return false;
}

function planRustScopeCall(node: SyntaxNode, fn: SyntaxNode, context: RustContext, plan: LockPlan): void {
  if (!insideRustModule(node) && !context.ambiguous && (fn.text === "std::thread::scope" || context.thread)) planRustScope(node, plan);
  else plan.limitations.push("Rust thread creation and join relationships are not qualified");
}

function planRustCall(node: SyntaxNode, context: RustContext, plan: LockPlan): void {
  if (node.type !== "call_expression") return;
  const fn = node.childForFieldName("function");
  if (!fn) return;
  if (isRustScope(fn)) { planRustScopeCall(node, fn, context, plan); return; }
  if (fn.type === "field_expression" && fn.childForFieldName("field")?.text === "spawn_scoped") {
    plan.limitations.push("Rust thread creation and join relationships are not qualified");
  }
}

function planRust(root: SyntaxNode, plan: LockPlan): void {
  const ambiguous = ambiguousRustTypes(root);
  const context = { ambiguous, thread: importsStdThread(root, ambiguous) };
  // Scoped implicit joins park on an internal AtomicUsize rather than pthread_join,
  // so keep thread::scope tracking while thread::spawn/Builder/JoinHandle are observed
  // unconditionally by link-time __wrap_pthread_create / __wrap_pthread_join.
  for (const node of walk(root)) planRustCall(node, context, plan);
}

function isReservedIdentifier(node: SyntaxNode, language: Language): boolean {
  if (!["identifier", "field_identifier", "type_identifier"].includes(node.type)) return false;
  if (/^(?:r#)?(?:__witnesslane_|__wl_rust_(?:mutex|barrier)_)/.test(node.text)) return true;
  return language === "c" && cRuntimeNames.has(node.text);
}

function checkReservedIdentifiers(root: SyntaxNode, language: Language): void {
  for (const node of walk(root)) {
    if (isReservedIdentifier(node, language)) throw new Error("Reserved instrumentation identifier");
  }
}

/** Plans edits against caller-owned trees with original UTF-16 source offsets. */
export function planGenericLockRoots(roots: Readonly<Partial<Record<Language, SyntaxNode>>>): LockPlan {
  const plan: LockPlan = { edits: { c: [], rust: [] }, sites: [], limitations: [], coverage: "partial",
    coverageAssumptions: ["Synchronization through uninstrumented code, macros, aliases, or foreign libraries may be missed",
      "Mutex state is assumed to change only through observed operations"] };
  for (const language of ["c", "rust"] as const) {
    const root = roots[language];
    if (!root) continue;
    checkReservedIdentifiers(root, language);
    if (language === "c") planC(root, plan);
    else planRust(root, plan);
  }
  plan.limitations = [...new Set(plan.limitations)];
  return plan;
}

/** Parses the units with a deadline and plans edits without modifying their source. */
export async function planGenericLocks(units: Readonly<Record<Language, string>>,
  deadline = performance.now() + 2000): Promise<LockPlan> {
  const languages = await loadLanguages();
  const parsers: Parser[] = [];
  const trees: Tree[] = [];
  const roots: Partial<Record<Language, SyntaxNode>> = {};
  try {
    for (const language of ["c", "rust"] as const) {
      const parser = new Parser().setLanguage(languages[language]);
      parsers.push(parser);
      const tree = parseWithDeadline(parser, units[language], deadline);
      trees.push(tree);
      roots[language] = tree.rootNode;
    }
    return planGenericLockRoots(roots);
  } finally {
    for (const tree of trees) tree.delete();
    for (const parser of parsers) parser.delete();
  }
}
