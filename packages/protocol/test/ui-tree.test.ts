import { describe, expect, it } from "vitest";
import {
  flattenUiTree,
  normaliseUiText,
  restrictToDeepestModalSurface,
  type UiNodeSnapshot,
} from "../src/index.js";

function node(overrides: Partial<UiNodeSnapshot>): UiNodeSnapshot {
  return {
    stableId: "n",
    role: "button",
    name: null,
    text: null,
    bounds: null,
    visible: true,
    enabled: true,
    focusable: true,
    focused: false,
    modal: false,
    selectionState: null,
    valueNow: null,
    children: [],
    ...overrides,
  };
}

const limits = { maxNodes: 4, maxDepth: 3, maxTextLength: 64 } as const;

describe("flattenUiTree", () => {
  it("flattens in preorder with ancestors and order", () => {
    const child = node({ stableId: "c" });
    const root = node({ stableId: "r", children: [child] });
    const sibling = node({ stableId: "s" });
    const entries = flattenUiTree([root, sibling], limits, { scope: "web semantic", allowUndefinedText: true });
    expect(entries.map((e) => e.node.stableId)).toEqual(["r", "c", "s"]);
    expect(entries.map((e) => e.order)).toEqual([0, 1, 2]);
    expect(entries[1]?.ancestors).toEqual([root]);
  });

  it("rejects cycles, over-depth trees and oversized text with scoped messages", () => {
    const cyclic = node({ stableId: "x" });
    (cyclic.children as UiNodeSnapshot[]).push(cyclic);
    expect(() => flattenUiTree([cyclic], limits, { scope: "web semantic", allowUndefinedText: true }))
      .toThrowError(/repeated or cyclic/u);
    expect(() => flattenUiTree([node({ name: "x".repeat(65) })], limits, { scope: "web semantic", allowUndefinedText: true }))
      .toThrowError(/web semantic text limit/u);
    expect(() => flattenUiTree([node({}), node({}), node({}), node({}), node({})], limits, { scope: "web semantic", allowUndefinedText: true }))
      .toThrowError(/web semantic node limit/u);
  });

  it("preserves both undefined-text modes", () => {
    const sparse = { ...node({}), name: undefined } as unknown as UiNodeSnapshot;
    expect(() => flattenUiTree([sparse], limits, { scope: "navigation diagnostic" }))
      .toThrowError(/must be a string or null/u);
    expect(() => flattenUiTree([sparse], limits, { scope: "web semantic", allowUndefinedText: true }))
      .not.toThrow();
  });

  it("invokes extra node validation after shared checks", () => {
    const seen: string[] = [];
    flattenUiTree([node({ stableId: "a" })], limits, {
      scope: "web semantic",
      allowUndefinedText: true,
      validateNode: (n) => seen.push(n.stableId ?? "?"),
    });
    expect(seen).toEqual(["a"]);
  });
});

describe("restrictToDeepestModalSurface", () => {
  it("keeps only the deepest modal subtree", () => {
    const modal = node({ stableId: "m", modal: true });
    const inner = node({ stableId: "i" });
    const outside = node({ stableId: "o" });
    const entries = [
      { node: outside, ancestors: [], order: 0 },
      { node: modal, ancestors: [], order: 1 },
      { node: inner, ancestors: [modal], order: 2 },
    ];
    expect(restrictToDeepestModalSurface(entries).map((e) => e.node.stableId)).toEqual(["m", "i"]);
    expect(restrictToDeepestModalSurface(entries.slice(0, 1))).toEqual(entries.slice(0, 1));
  });
});

describe("normaliseUiText", () => {
  it("normalises punctuation/case and enforces the input bound", () => {
    expect(normaliseUiText("  Hello,\t WORLD! 42 ", 100)).toBe("hello world 42");
    expect(normaliseUiText(null, 100)).toBe("");
    expect(() => normaliseUiText("x".repeat(101), 100)).toThrowError(/bounded normalisation input limit/u);
  });
});
