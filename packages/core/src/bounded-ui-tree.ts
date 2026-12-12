import { flattenUiTree, type FlatUiNode, type UiNodeSnapshot } from "@tvdoctor/protocol";

/** Independent defensive limits for snapshots supplied by third-party drivers. */
export const NAVIGATION_UI_TREE_LIMITS = {
  maxNodes: 10_000,
  maxDepth: 256,
  maxTextLength: 16_384,
} as const;

export type BoundedUiTreeEntry = FlatUiNode;

/**
 * Iteratively validates and flattens a driver-owned UI tree. The traversal is
 * deliberately independent from exploration budgets: an untrusted snapshot
 * cannot consume an unbounded call stack or defer validation to a later rule.
 * Delegates to the shared protocol traversal with navigation-diagnostic
 * limits and messages.
 */
export function flattenBoundedUiTree(
  roots: readonly UiNodeSnapshot[],
): readonly BoundedUiTreeEntry[] {
  return flattenUiTree(roots, NAVIGATION_UI_TREE_LIMITS, { scope: "navigation diagnostic" });
}
