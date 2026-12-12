import { diagnoseNavigation, explore } from "@tvdoctor/core";
import { availableObservation, unavailableObservation, type RemoteKey, type TVDoctorDriver } from "@tvdoctor/protocol";
import type { AndroidStateSnapshot, AndroidUiNodeSnapshot } from "@tvdoctor/driver-android";
import { describe, expect, it } from "vitest";

import { androidReplayHints } from "../src/android-replay-hints.js";
import { ANDROID_TRAVERSAL_RESTORATION } from "../src/android-product.js";

const applicationId = "org.tvdoctor.fixture.grid";
const positions = Object.entries({
  topLeft: [0, 0], topRight: [60, 0], bottomLeft: [0, 50], bottomRight: [60, 50],
});
function snapshot(focused: string, windowGeneration = 2, layout = positions): AndroidStateSnapshot {
  const nodes: AndroidUiNodeSnapshot[] = layout.map(([stableId, [x = 0, y = 0]]) => ({
    stableId, role: "button", name: stableId, text: null,
    bounds: { x, y, width: 50, height: 40 },
    packageName: applicationId, className: "android.widget.Button",
    visible: true, enabled: true, focusable: true, focused: focused === stableId,
    modal: null, selectionState: null, valueNow: null, clickable: true, scrollable: false, selected: false, children: [],
  }));
  const bounds = nodes.find((node) => node.stableId === focused)?.bounds;
  if (!bounds) throw new Error("Unknown fixture focus");
  return {
    capturedAt: "2026-11-23T00:00:00.000Z",
    location: availableObservation(`android://${applicationId}/Main`),
    focusedElement: availableObservation({ stableId: focused, bounds }),
    uiTree: availableObservation(nodes),
    device: unavailableObservation("fixture"),
    app: unavailableObservation("fixture"),
    hierarchyMetadata: availableObservation({ targetWindowActive: true, capturedNodeCount: nodes.length, maxNodeCount: 4096, maxDepth: 1, truncated: false }),
    restorationContext: {
      platform: "android-tv", applicationId, processId: 10, processGeneration: 1,
      processIdentitySource: "last-launch-or-reset-metadata", activity: "Main", activityGeneration: null,
      activityGenerationObservable: false, rootIdentity: "1", rootIdentitySource: "accessibility-window-id",
      windowId: 1, windowGeneration, observationSequence: 1, observerStructureFingerprint: "grid", observerStateFingerprint: focused,
    },
  };
}

describe("Android directional replay hints", () => {
  it("reuses prior focus identities on the same surface and verifies the current window generation", () => {
    const sourceSnapshot = snapshot("topLeft");
    const otherSurface = snapshot("bottomLeft");
    const states = new Map([
      ["start", { representativeSnapshot: sourceSnapshot }],
      ["across", { representativeSnapshot: snapshot("topRight", 1) }],
      ["below", { representativeSnapshot: {
        ...otherSurface,
        restorationContext: { ...otherSurface.restorationContext, observerStructureFingerprint: "different" },
      } }],
    ]);
    const result = androidReplayHints({ sourceSnapshot, sourceIdentity: "start", targetIdentity: "across", states });
    expect(result?.edges).toEqual([
      { fromIdentity: "start", toIdentity: "across", key: "RIGHT", expandable: true },
      { fromIdentity: "across", toIdentity: "start", key: "LEFT", expandable: true },
    ]);
    expect(result?.stillValid(snapshot("topRight", 3))).toBe(false);
    expect(result?.stillValid(snapshot("topRight"))).toBe(true);
  });

  it("rejects a tree with overlapping controls or a truncated observation", () => {
    const original = snapshot("topLeft");
    if (original.uiTree.status !== "available" || original.hierarchyMetadata.status !== "available") throw new Error("invalid fixture");
    const nodes = original.uiTree.value.map((node) => ({ ...node, bounds: node.bounds ? { ...node.bounds, width: 70 } : null }));
    const states = new Map([["start", { representativeSnapshot: original }]]);
    const propose = (sourceSnapshot: AndroidStateSnapshot) =>
      androidReplayHints({ sourceSnapshot, sourceIdentity: "start", targetIdentity: "start", states });
    expect(propose({ ...original, uiTree: availableObservation(nodes) })).toBeNull();
    expect(propose({ ...original, hierarchyMetadata: availableObservation({ ...original.hierarchyMetadata.value, truncated: true }) })).toBeNull();
  });

  it("preserves the ordered exploration and evidence with the Android scanner configuration", async () => {
    const directions = ["UP", "DOWN", "LEFT", "RIGHT"] as const;
    const moves = new Map<RemoteKey, readonly [number, number]>([
      ["UP", [0, -1]], ["DOWN", [0, 1]], ["LEFT", [-1, 0]], ["RIGHT", [1, 0]],
    ]);
    const layout: typeof positions = Array.from({ length: 14 }, (_, index) =>
      [String(index), [(index % 7) * 60, Math.floor(index / 7) * 50]]);
    const { directionalReplayHints, ...restoration } = ANDROID_TRAVERSAL_RESTORATION;
    const run = (mode: "root-only" | "verified-local", directionalReplay = true, maxActions = 1_000) => {
      let row = 0;
      let column = 0;
      let window = 0;
      const driver: TVDoctorDriver = {
        capabilities: async () => new Set(["remote-input", "ui-tree"] as const),
        reset: async () => { row = column = 0; window += 1; },
        snapshot: async () => snapshot(String(row * 7 + column), window, layout),
        press: async (key) => {
          const [dx, dy] = moves.get(key) ?? [0, 0];
          row = Math.min(1, Math.max(0, row + dy));
          column = Math.min(6, Math.max(0, column + dx));
          return { key, outcome: "applied", timing: { inputSentAtMs: 0 } };
        },
      };
      return explore(driver, {
        ...restoration,
        ...(directionalReplay ? { directionalReplayHints } : {}),
        restorationMode: mode,
        budgets: { maxActions },
        actions: directions,
        replayActions: directions,
        settling: { strategy: "driver" },
        replaySettling: { strategy: "driver" },
      });
    };
    const [control, verified, candidate, partial] = await Promise.all([
      run("root-only"), run("verified-local", false), run("verified-local"), run("verified-local", true, 40),
    ]);
    const evidence = (result: typeof control) => result.graph.actions.map((action) => ({
      key: action.key,
      from: action.beforeSnapshot.focusedElement,
      to: action.afterSnapshot.focusedElement,
      path: action.actionSequence,
    }));
    expect(candidate.termination).toEqual({ complete: true, reason: "queue-exhausted" });
    expect(evidence(candidate)).toEqual(evidence(control));
    expect(diagnoseNavigation(candidate).findings.map(({ issue }) => issue.id))
      .toEqual(diagnoseNavigation(control).findings.map(({ issue }) => issue.id));
    expect(candidate.statistics.explorationActions).toBe(56);
    expect(candidate.statistics.physicalActions).toBeLessThan(verified.statistics.physicalActions);
    expect(partial.statistics.physicalActions).toBe(40);
    expect(partial.termination).toMatchObject({ complete: false, reason: "max-actions" });
    expect(partial.termination.remainingCandidateActions).toBeGreaterThan(0);
  });
});
