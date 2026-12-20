// A coverage gap must stay visible without hiding an existing finding
import { checkOutcome, finding } from "../../../../src/core/review/check-registry";

let evaluated = 0;
let witnessed = false;
let incomplete = false;

// Vary the evidence independently to exercise precedence in the shared classifier
export function evaluate() {
  if (evaluated < 2) evaluated += 1;
}

export function retainFinding() { witnessed = true; }
export function loseCoverage() { incomplete = true; }

export function preservesEvidence() {
  const findings = witnessed ? [finding("mutex-deadlock", "cycle", "Wait cycle", [])] : [];
  const reason = incomplete ? "Partial coverage" : null;
  const result = checkOutcome(findings, evaluated, reason);
  if (result.evaluatedOccurrences !== evaluated || result.findings.length !== findings.length) return false;
  if (incomplete && result.reason !== reason) return false;
  if (witnessed) return result.status === "finding" && result.findings[0].id === "cycle";
  if (incomplete) return result.status === "incomplete";
  if (evaluated === 0) return result.status === "not-run";
  return result.status === "no-counterexample" && result.reason === null;
}
