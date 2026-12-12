import { describe, expect, it } from "vitest";
import type { NavigationFocusGraphV2 } from "@tvdoctor/core";
import { renderNavigationGraphViewer } from "../src/navigation-graph-viewer.js";

function graph(name: string): NavigationFocusGraphV2 {
  return {
    schemaVersion: "tvdoctor.navigation-focus-graph/v2",
    coverage: "partial",
    configuredActions: ["TAB", "SHIFT_TAB"],
    screens: [{
      key: "screen-1", confidence: "high", firstSeenPath: [], focusTargetKeys: ["focus-1"],
      shortestKnownPath: [],
    }],
    focusTargets: [{
      key: "focus-1", screenKey: "screen-1", focusFingerprint: "focus-fp",
      confidence: "high", firstSeenPath: ["TAB"], shortestKnownPath: ["TAB"],
      observation: { status: "present", reason: null, evidenceClassification: "verified-fact", element: { stableId: "focus-1", role: "button", name, bounds: null } },
    }],
    transitions: [{
      key: "edge-1", fromScreenKey: "screen-1", fromFocusTargetKey: "focus-1", action: "TAB",
      toScreenKey: "screen-1", toFocusTargetKey: "focus-1", observedScreenKey: "screen-1",
      observedFocusTargetKey: "focus-1", outcome: "applied", reproductionPath: ["TAB"],
      evidenceClassification: "verified-fact",
    }],
    problems: [{
      kind: "keyboard-modal-focus-escape", issueId: "TVDOCTOR-NAV-123", rule: "keyboard.modal-focus-escape",
      evidenceClassification: "deterministic", evidenceKinds: ["deterministic-failure"],
      source: { screenKey: "screen-1", focusTargetKey: "focus-1", element: null },
      target: { screenKey: "screen-1", focusTargetKey: "focus-1", element: null, expectedElement: null, observedElement: null },
      reproductionPath: ["TAB"], locallyComplete: null,
    }],
    coverageSummary: {
      observedScreens: 1, observedFocusTargets: 1, observedTransitions: 1,
      locallyCompleteFocusTargetKeys: [],
      frontier: { status: "deferred", category: "budget", reason: "max-actions", remainingFrontierEntries: 1, remainingCandidateActions: 2, deferredStates: 0 },
    },
    cycles: [],
  };
}

describe("offline interactive navigation graph", () => {
  it("carries observed keyboard graph evidence, partial status, and accessible controls", () => {
    const html = renderNavigationGraphViewer(graph("Checkout"), "keyboard");
    expect(html).toContain("Navigation explorer");
    expect(html).toContain("aria-label=\"Search controls\"");
    expect(html).toContain("aria-label=\"Filter by action\"");
    expect(html).toContain("navigation-graph.json");
    expect(html).toContain('"coverage":"partial"');
    expect(html).toContain('"mode":"keyboard"');
    expect(html).toContain('"kind":"keyboard-modal-focus-escape"');
    expect(html).toContain('"action":"TAB"');
  });

  it("does not allow page-controlled text to close the data element or inject script", () => {
    const hostile = '</script><script>alert("xss")</script>\u2028<&';
    const html = renderNavigationGraphViewer(graph(hostile), "keyboard");
    expect(html).not.toContain(hostile);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("\\u003c/script\\u003e");
    expect(html.match(/<script/gmu)).toHaveLength(2);
    expect(html.match(/<\/script>/gmu)).toHaveLength(2);
  });

  it("caps visualized nodes and explicitly reports omitted evidence", () => {
    const input = graph("A");
    const exampleTarget = input.focusTargets[0];
    if (exampleTarget === undefined) throw new Error("Fixture must contain focus target");
    const nodes = Array.from({ length: 103 }, (_, index) => ({
      ...exampleTarget, key: `focus-${index}`,
    }));
    const html = renderNavigationGraphViewer({ ...input, focusTargets: nodes }, "remote");
    expect(html).toContain('"focus":7');
    expect(html).toContain('"mode":"remote"');
    expect(html).toContain('"focus":103');
    expect(html).not.toContain('"key":"focus-102"');
  });
});
