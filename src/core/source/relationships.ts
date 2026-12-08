// Builds relationships between source functions and calls
// Uses parsed symbols and argument bindings from both languages
// Keeps unresolved targets separate from established relationships

import type { FunctionFact, Language, SourceRange, SourceRegion, SourceRelationship } from "./protocol";
import { truncateText } from "../text";

export type DirectCall = {
  language: Language;
  callee: string;
  arguments: (string | null)[];
  callerId: string;
  range: SourceRange;
  scope: string;
  resolution: "direct" | "unresolved-direct" | "indirect" | "macro";
  callForm?: NonNullable<SourceRelationship["callForm"]>;
  receiver?: string | null;
  method?: string | null;
  path?: string | null;
  argumentFacts?: NonNullable<SourceRelationship["arguments"]>;
  conditional: boolean;
};

export const MAX_RELATIONSHIPS = 512;
const MAX_SYMBOL = 512;

type Context = {
  functions: FunctionFact[];
  declarations: FunctionFact[];
  definitions: FunctionFact[];
  parameters: Record<string, (string | null)[]>;
  scopes: Record<string, string>;
  regions: SourceRegion[];
};

function symbolTarget(declaration: FunctionFact, context: Context): FunctionFact | null {
  // Matching names alone do not establish linkage or ABI compatibility
  if (!linkable(declaration)) return null;
  const targets = context.definitions.filter((item) => item.language !== declaration.language && item.symbol === declaration.symbol && linkable(item));
  const sources = context.declarations.filter((item) => item.language === declaration.language && item.symbol === declaration.symbol && linkable(item));
  return targets.length === 1 && sources.length === 1 ? targets[0]! : null;
}

const cCompatibleAbis = new Set(["C", "C-unwind", "system", "system-unwind", "sysv64", "sysv64-unwind"]);

export function isCCompatibleAbi(abi: string | null | undefined): boolean {
  return typeof abi === "string" && cCompatibleAbis.has(abi);
}

function linkable(item: FunctionFact): boolean {
  return item.symbol !== null && isCCompatibleAbi(item.abi) && !item.conditional;
}

function regionFor(item: FunctionFact, regions: SourceRegion[]): SourceRegion | undefined {
  // A nested comment or code block owns its contents before the surrounding region
  return regions.filter((region) => region.language === item.language && region.range.start <= item.range.start &&
    region.range.end >= item.range.end).sort((a, b) => (a.range.end - a.range.start) - (b.range.end - b.range.start))[0];
}

function uncertainty(items: FunctionFact[], context: Context, conditional = false): string | null {
  const reasons = new Set<string>();
  for (const item of items) {
    const region = regionFor(item, context.regions);
    if (!region || region.buildParticipation !== "source" || region.status !== "resolved") {
      reasons.add(`Build participation ${region ? `in the ${region.context} region ` : ""}is unconfirmed`);
    }
    if (item.conditional) conditional = true;
  }
  if (conditional) reasons.add("Conditional compilation is not resolved");
  return [...reasons].join("; ") || null;
}

function declaration(item: FunctionFact, context: Context): SourceRelationship {
  const caveat = uncertainty([item], context);
  return {
    id: `declares:${item.id}`, kind: "declares", status: caveat ? "candidate" : "source",
    fromId: item.id, toId: null, callerId: null, fromLanguage: item.language, toLanguage: null,
    symbol: truncateText(item.symbol ?? item.name, MAX_SYMBOL), range: item.range,
    reason: `The source contains this function declaration${caveat ? `; ${caveat}` : ""}`,
  };
}

function symbolMatch(item: FunctionFact, target: FunctionFact, context: Context): SourceRelationship {
  const caveat = uncertainty([item, target], context);
  return {
    id: `symbol-match:${item.id}:${target.id}`, kind: "symbol-match", status: "candidate",
    fromId: item.id, toId: target.id, callerId: null, fromLanguage: item.language, toLanguage: target.language,
    symbol: truncateText(item.symbol!, MAX_SYMBOL), range: item.range,
    reason: `A unique foreign definition has the same external symbol; linkage and ABI compatibility are not verified${caveat ? `; ${caveat}` : ""}`,
  };
}

function scopeChain(scope: string): string[] {
  const parts = scope ? scope.split(":") : [];
  const scopes: string[] = [];
  while (true) {
    scopes.push(parts.join(":"));
    // A Rust module does not inherit bare names from its parent module
    if (!parts.at(-1)?.startsWith("f")) break;
    parts.pop();
  }
  return scopes;
}

function sameRegion(left: FunctionFact, right: FunctionFact, context: Context): boolean {
  const region = regionFor(left, context.regions);
  return !!region && region.id === regionFor(right, context.regions)?.id;
}

function ownScope(scopes: Readonly<Record<string, string>>, id: string): string {
  return Object.hasOwn(scopes, id) ? scopes[id] ?? "" : "";
}

function localTarget(call: DirectCall, caller: FunctionFact, context: Context): FunctionFact | null {
  for (const scope of scopeChain(call.scope)) {
    const matches = context.functions.filter((item) => item.language === call.language && item.name === call.callee &&
      ownScope(context.scopes, item.id) === scope && sameRegion(caller, item, context));
    if (!matches.length) continue;
    return preferredTarget(matches);
  }
  return null;
}

function preferredTarget(matches: FunctionFact[]): FunctionFact | null {
  const definitions = matches.filter((item) => item.kind === "definition");
  if (definitions.length) return definitions.length === 1 ? definitions[0]! : null;
  return matches.length === 1 ? matches[0]! : null;
}

function callReason(call: DirectCall, target: FunctionFact | null, foreign: boolean, uncertainty: string | null): string {
  const reason = call.resolution === "macro" ? "Macro expansion is not resolved" :
    call.resolution === "indirect" ? "The callee is a binding or expression whose target is not resolved" :
      call.resolution === "unresolved-direct" ? "A nested function name prevents resolution without block scope analysis" :
      !target ? "No unique target is known for this direct identifier call" :
        foreign ? "The direct call names a declaration matched to a foreign definition by its external symbol" :
          `The direct call names a ${target.kind} in the visible source scope`;
  return `${reason}${uncertainty ? `; ${uncertainty}` : ""}`;
}

function targetFields(target: FunctionFact | null): Pick<SourceRelationship, "toId" | "toLanguage"> {
  return { toId: target?.id ?? null, toLanguage: target?.language ?? null };
}

function callDetails(call: DirectCall, status: SourceRelationship["status"]): Pick<SourceRelationship,
  "callForm" | "resolution" | "receiver" | "method" | "path" | "arguments"> {
  return { callForm: call.callForm ?? defaultCallForm(call), resolution: status === "source" ? "resolved" : status,
    receiver: call.receiver ?? null, method: call.method ?? null, path: call.path ?? null, arguments: call.argumentFacts ?? [] };
}

function callRelationship(call: DirectCall, caller: FunctionFact, local: FunctionFact | null,
  target: FunctionFact | null, context: Context): SourceRelationship {
  const foreign = !!local && !!target && target.id !== local.id;
  const caveat = uncertainty(target ? [caller, target] : [caller], context, call.conditional);
  const resolvedTarget = call.resolution === "direct" ? target : null;
  const status = callStatus(!!resolvedTarget, foreign, caveat);
  return {
    id: `call:${call.callerId}:${call.range.start}:${call.range.end}`,
    kind: callKind(call), status,
    fromId: caller.id, callerId: caller.id, fromLanguage: caller.language, ...targetFields(resolvedTarget),
    symbol: truncateText(call.callee, MAX_SYMBOL), range: call.range,
    reason: callReason(call, resolvedTarget, foreign, caveat),
    ...callDetails(call, status),
  };
}

function defaultCallForm(call: DirectCall): NonNullable<SourceRelationship["callForm"]> {
  return call.resolution === "macro" ? "macro" : "identifier";
}

function callKind(call: DirectCall): SourceRelationship["kind"] {
  if (call.callForm === "method" || call.callForm === "qualified") return "direct-call";
  return call.resolution === "indirect" || call.resolution === "macro" ? "unresolved-indirect" : "direct-call";
}

function callStatus(resolved: boolean, foreign: boolean, caveat: string | null): SourceRelationship["status"] {
  if (!resolved) return "unresolved";
  return foreign || caveat ? "candidate" : "source";
}

function callbackTarget(call: DirectCall, caller: FunctionFact, argument: string, context: Context): FunctionFact | null {
  for (const scope of scopeChain(call.scope)) {
    const matches = context.definitions.filter((item) => item.language === call.language && item.name === argument &&
      !item.conditional && (item.language === "c" || isCCompatibleAbi(item.abi)) && ownScope(context.scopes, item.id) === scope &&
      sameRegion(caller, item, context));
    if (!matches.length) continue;
    return matches.length === 1 ? matches[0]! : null;
  }
  return null;
}

function callbacks(call: DirectCall, caller: FunctionFact, declaration: FunctionFact, target: FunctionFact,
  context: Context, limit: number): SourceRelationship[] {
  const results: SourceRelationship[] = [];
  const parameters = Object.hasOwn(context.parameters, declaration.id) ? (context.parameters[declaration.id] ?? []) : [];
  for (let index = 0; index < parameters.length && results.length < limit; index++) {
    const parameter = parameters[index];
    const argument = call.arguments[index];
    if (!parameter || !declaration.callbackParameters.includes(parameter) || !argument) continue;
    const callback = callbackTarget(call, caller, argument, context);
    if (!callback) continue;
    const caveat = uncertainty([caller, target, callback], context, call.conditional);
    // Passing a callback does not establish that the foreign function invokes it
    results.push({
      id: `callback-argument:${call.callerId}:${call.range.start}:${call.range.end}:${index}`,
      kind: "callback-argument", status: "candidate", fromId: target.id, toId: callback.id, callerId: call.callerId,
      fromLanguage: target.language, toLanguage: callback.language, symbol: truncateText(argument, MAX_SYMBOL), range: call.range,
      reason: `The function is passed at this call site as a callback argument; invocation is not established${caveat ? `; ${caveat}` : ""}`,
    });
  }
  return results;
}

function appendCall(call: DirectCall, context: Context, results: SourceRelationship[]): void {
  const caller = context.functions.find((item) => item.id === call.callerId);
  if (!caller) return;
  const local = call.resolution === "direct" ? localTarget(call, caller, context) : null;
  const foreign = local?.kind === "declaration" ? symbolTarget(local, context) : null;
  results.push(callRelationship(call, caller, local, foreign ?? local, context));
  if (foreign && local) results.push(...callbacks(call, caller, local, foreign, context, MAX_RELATIONSHIPS - results.length));
}

function appendDeclarations(context: Context, results: SourceRelationship[]): void {
  for (const item of context.declarations) {
    if (results.length >= MAX_RELATIONSHIPS) return;
    const target = symbolTarget(item, context);
    if (target) results.push(symbolMatch(item, target, context));
    if (results.length >= MAX_RELATIONSHIPS) return;
    results.push(declaration(item, context));
  }
}

export function findRelationships(functions: FunctionFact[], calls: DirectCall[],
  parameters: Record<string, (string | null)[]> = {}, scopes: Record<string, string> = {}, regions: SourceRegion[] = [],
): SourceRelationship[] {
  const context: Context = { functions, declarations: functions.filter((item) => item.kind === "declaration"),
    definitions: functions.filter((item) => item.kind === "definition"), parameters, scopes, regions };
  const results: SourceRelationship[] = [];
  for (const call of calls) {
    if (results.length >= MAX_RELATIONSHIPS) return results;
    appendCall(call, context, results);
  }
  appendDeclarations(context, results);
  return results;
}
