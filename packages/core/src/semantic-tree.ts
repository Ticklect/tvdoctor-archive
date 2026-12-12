import {
  normaliseUiText,
  type FocusTarget,
  type StateSnapshot,
  type UiNodeSnapshot,
} from "@tvdoctor/protocol";

/**
 * Shared semantic-tree leaf helpers for the web and streaming packs. The
 * packs differ in limits and vocabulary, so every helper takes its bound
 * (and, for assertions, its scope wording) as a parameter; behavioural
 * parity is pinned by each pack's existing tests.
 */

export function assertBoundedSemanticText(
  value: unknown,
  label: string,
  maxTextLength: number,
  scope: string,
): asserts value is string | null | undefined {
  if (value !== null && value !== undefined && typeof value !== "string") {
    throw new TypeError(`${label} must be a string, null, or undefined.`);
  }
  if (typeof value === "string" && value.length > maxTextLength) {
    throw new RangeError(`${label} exceeded the ${scope} semantic text limit.`);
  }
}

export function semanticFocusMatchesNode(
  focus: FocusTarget | null,
  node: UiNodeSnapshot,
  maxNormalisedInput: number,
): boolean {
  if (focus?.stableId === undefined || node.stableId === null || focus.stableId !== node.stableId) {
    return false;
  }
  const roleMatches = focus.role === undefined
    || (node.role !== null
      && normaliseUiText(focus.role, maxNormalisedInput) === normaliseUiText(node.role, maxNormalisedInput));
  const nodeName = node.name ?? node.text;
  const nameMatches = focus.name === undefined
    || (nodeName !== null
      && normaliseUiText(focus.name, maxNormalisedInput) === normaliseUiText(nodeName, maxNormalisedInput));
  return roleMatches && nameMatches;
}

/** The unique entry whose node matches the snapshot focus, or null. */
export function focusedSemanticEntry<E extends { readonly node: UiNodeSnapshot }>(
  snapshot: StateSnapshot,
  entries: readonly E[],
  maxNormalisedInput: number,
): E | null {
  if (snapshot.focusedElement.status !== "available") return null;
  const focus = snapshot.focusedElement.value;
  if (focus?.stableId === undefined) return null;
  let match: E | undefined;
  for (const entry of entries) {
    if (entry.node.stableId !== focus.stableId) continue;
    if (match !== undefined) return null;
    match = entry;
  }
  return match !== undefined && semanticFocusMatchesNode(focus, match.node, maxNormalisedInput)
    ? match
    : null;
}
