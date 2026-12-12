import { describe, expect, test } from "vitest";
import {
  availableObservation,
  unavailableObservation,
  type StateSnapshot,
  type UiNodeSnapshot,
} from "@tvdoctor/protocol";
import {
  activeWebSurfaceEntries,
  distinctVisibleSurfaceChange,
  rankWebCandidates,
} from "../src/semantics.js";

function uiNode(
  stableId: string,
  role: string,
  name: string,
  children: readonly UiNodeSnapshot[] = [],
  modal = false,
): UiNodeSnapshot {
  return {
    stableId,
    role,
    name,
    text: null,
    bounds: null,
    visible: true,
    enabled: true,
    focusable: true,
    focused: false,
    modal,
    selectionState: null,
    valueNow: null,
    children,
  };
}

function snapshot(nodes: readonly UiNodeSnapshot[]): StateSnapshot {
  return {
    capturedAt: "2026-10-29T00:00:00.000Z",
    location: unavailableObservation("not relevant"),
    focusedElement: availableObservation(null),
    uiTree: availableObservation(nodes),
  };
}

describe("web semantic traversal and ranking", () => {
  test("keeps breadth-first order when selecting the first newly visible signature", () => {
    const before = snapshot([uiNode("root", "main", "Root", [
      uiNode("group", "group", "Group", [uiNode("deep", "button", "Old deep")]),
      uiNode("sibling", "button", "Old sibling"),
    ])]);
    const after = snapshot([uiNode("root", "main", "Root", [
      uiNode("group", "group", "Group", [uiNode("deep", "button", "New deep")]),
      uiNode("sibling", "button", "New sibling"),
    ])]);

    expect(distinctVisibleSurfaceChange(before, after)).toBe("new sibling");
  });

  test("chooses the first deepest visible modal and retains its descendants only", () => {
    const tree = [uiNode("root-modal", "dialog", "Root modal", [
      uiNode("first-modal", "dialog", "First modal", [uiNode("first-child", "button", "First child")], true),
      uiNode("second-modal", "dialog", "Second modal", [uiNode("second-child", "button", "Second child")], true),
    ], true)];

    expect(activeWebSurfaceEntries(snapshot(tree)).map((entry) => entry.node.stableId)).toEqual([
      "first-modal",
      "first-child",
    ]);
  });

  test("preserves candidate score, normalized text, role, and tree-order tie breakers", () => {
    const tree = [
      uiNode("button-first", "button", "Search"),
      uiNode("button-second", "BUTTON", "SEARCH"),
      uiNode("link-third", "link", "Search"),
      uiNode("unsafe-fourth", "button", "Search purchase"),
    ];

    expect(rankWebCandidates(snapshot(tree), "search-navigation").map((candidate) => candidate.node.stableId)).toEqual([
      "button-first",
      "button-second",
      "link-third",
    ]);
  });
});
