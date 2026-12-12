import type { FocusTarget, StateSnapshot } from "@tvdoctor/protocol";

import type { PredicateEvaluation } from "./replay-evaluation.js";

function focusTargetMatches(target: FocusTarget, label: string): boolean {
  if (target.stableId !== undefined && target.stableId.trim().length > 0) return target.stableId === label;
  if (target.name !== undefined && target.name.trim().length > 0) return target.name === label;
  return target.role === label;
}

export function evaluateFocus(snapshot: StateSnapshot, expected: string | null): PredicateEvaluation {
  if (snapshot.focusedElement.status === "unavailable") {
    return { status: "unobservable", detail: `Focus is unavailable: ${snapshot.focusedElement.reason}` };
  }
  const actual = snapshot.focusedElement.value;
  if (expected === null) {
    return actual === null
      ? { status: "match", detail: "No focus target was observed, as asserted." }
      : { status: "mismatch", detail: "A focus target was observed where none was asserted." };
  }
  if (actual === null) return { status: "mismatch", detail: `Expected focus on ${expected}, but no focus target was observed.` };
  return focusTargetMatches(actual, expected)
    ? { status: "match", detail: `Focus matched ${expected}.` }
    : { status: "mismatch", detail: `Focus did not match ${expected}.` };
}
