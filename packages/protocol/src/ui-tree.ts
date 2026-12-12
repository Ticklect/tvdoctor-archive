import type { UiNodeSnapshot } from "./driver.js";

export interface UiTreeLimits {
  readonly maxNodes: number;
  readonly maxDepth: number;
  readonly maxTextLength: number;
}

export interface FlatUiNode {
  readonly node: UiNodeSnapshot;
  readonly ancestors: readonly UiNodeSnapshot[];
  readonly order: number;
}

export interface FlattenUiTreeOptions {
  /** Scope phrase used in limit messages, e.g. "web semantic". */
  readonly scope: string;
  /** Whether undefined text fields are tolerated (packs) or rejected (core). */
  readonly allowUndefinedText?: boolean;
  /** Extra per-node validation, invoked after the shared text checks. */
  readonly validateNode?: (node: UiNodeSnapshot) => void;
}

function assertBoundedText(
  value: unknown,
  label: string,
  limits: UiTreeLimits,
  scope: string,
  allowUndefined: boolean,
): void {
  if (allowUndefined) {
    if (value !== null && value !== undefined && typeof value !== "string") {
      throw new TypeError(`${label} must be a string, null, or undefined.`);
    }
  } else if (value !== null && typeof value !== "string") {
    throw new TypeError(`${label} must be a string or null.`);
  }
  if (typeof value === "string" && value.length > limits.maxTextLength) {
    throw new RangeError(`${label} exceeded the ${scope} text limit.`);
  }
}

/**
 * Iteratively validates and flattens a driver-owned UI tree in preorder.
 * The single traversal shared by core diagnostics and both semantic packs;
 * callers differ only in limits, message scope, and extra node validation.
 */
export function flattenUiTree(
  roots: readonly UiNodeSnapshot[],
  limits: UiTreeLimits,
  options: FlattenUiTreeOptions,
): readonly FlatUiNode[] {
  const { scope, allowUndefinedText = false, validateNode } = options;
  if (!Array.isArray(roots)) throw new TypeError("The UI tree roots must be an array.");
  if (roots.length > limits.maxNodes) {
    throw new RangeError(`The UI tree exceeded the ${scope} node limit.`);
  }
  const result: FlatUiNode[] = [];
  const visited = new Set<UiNodeSnapshot>();
  const pending: { node: UiNodeSnapshot; ancestors: readonly UiNodeSnapshot[]; depth: number }[] = [];
  let scheduled = roots.length;
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    const node = roots[index];
    if (node !== undefined) pending.push({ node, ancestors: [], depth: 0 });
  }
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    const { node, ancestors, depth } = current;
    if (typeof node !== "object" || node === null || !Array.isArray(node.children)) {
      throw new TypeError("The UI tree contained a malformed node.");
    }
    if (visited.has(node)) {
      throw new RangeError("The UI tree contained a repeated or cyclic node reference.");
    }
    if (depth > limits.maxDepth) {
      throw new RangeError(`The UI tree exceeded the ${scope} depth limit.`);
    }
    visited.add(node);
    assertBoundedText(node.stableId, "UI node stableId", limits, scope, allowUndefinedText);
    assertBoundedText(node.role, "UI node role", limits, scope, allowUndefinedText);
    assertBoundedText(node.name, "UI node name", limits, scope, allowUndefinedText);
    assertBoundedText(node.text, "UI node text", limits, scope, allowUndefinedText);
    validateNode?.(node);
    result.push({ node, ancestors, order: result.length });
    if (node.children.length > limits.maxNodes) {
      throw new RangeError(`The UI tree exceeded the ${scope} node limit.`);
    }
    if (node.children.length > 0 && depth >= limits.maxDepth) {
      throw new RangeError(`The UI tree exceeded the ${scope} depth limit.`);
    }
    scheduled += node.children.length;
    if (scheduled > limits.maxNodes) {
      throw new RangeError(`The UI tree exceeded the ${scope} node limit.`);
    }
    const childAncestors = [...ancestors, node];
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child !== undefined) pending.push({ node: child, ancestors: childAncestors, depth: depth + 1 });
    }
  }
  return result;
}

/** Restricts entries to the deepest visible modal surface when one exists. */
export function restrictToDeepestModalSurface<E extends FlatUiNode>(
  entries: readonly E[],
): readonly E[] {
  let modal: E | undefined;
  for (const entry of entries) {
    if (entry.node.visible !== true || entry.node.modal !== true) continue;
    if (modal === undefined
      || entry.ancestors.length > modal.ancestors.length
      || (entry.ancestors.length === modal.ancestors.length && entry.order < modal.order)) {
      modal = entry;
    }
  }
  if (modal === undefined) return entries;
  const modalNode = modal.node;
  return entries.filter((entry) => entry.node === modalNode || entry.ancestors.includes(modalNode));
}

/** NFKC/lowercase alphanumeric normalisation shared by the semantic packs. */
export function normaliseUiText(value: string | null | undefined, maxInputLength: number): string {
  if (typeof value === "string" && value.length > maxInputLength) {
    throw new RangeError("Semantic text exceeded the bounded normalisation input limit.");
  }
  return value?.normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ") ?? "";
}
