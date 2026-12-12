import { availableObservation, type Capability, type StateSnapshot, type TVDoctorDriver } from "@tvdoctor/protocol";
import { describe, expect, it } from "vitest";

import { explore } from "../src/index.js";

describe("foreground recovery after uncertain retry delivery", () => {
  it("does not dispatch a third key or invent a transition after an inconclusive retry", async () => {
    const snapshot: StateSnapshot = {
      capturedAt: "2026-11-22T00:00:00.000Z",
      location: availableObservation("app://home"),
      focusedElement: availableObservation({
        stableId: "home-button",
        role: "button",
        name: "Home",
        bounds: { x: 0, y: 0, width: 100, height: 50 },
      }),
      uiTree: availableObservation([{
        stableId: "home-button",
        role: "button",
        name: "Home",
        text: "Home",
        bounds: { x: 0, y: 0, width: 100, height: 50 },
        visible: true,
        enabled: true,
        focusable: true,
        focused: true,
        modal: false,
        selectionState: null,
        valueNow: null,
        children: [],
      }]),
    };
    let presses = 0;
    let resets = 0;
    const driver: TVDoctorDriver = {
      capabilities: async () => new Set<Capability>(["remote-input", "ui-tree"]),
      snapshot: async () => snapshot,
      reset: async () => { resets += 1; },
      press: async (key) => {
        presses += 1;
        return presses === 1
          ? { key, outcome: "failed", failureCode: "target-foreground-lost-before-input", timing: { inputSentAtMs: 0 } }
          : { key, outcome: "inconclusive", message: "input delivery uncertain", timing: { inputSentAtMs: 1 } };
      },
    };

    const result = await explore(driver, {
      actions: ["RIGHT"],
      budgets: { maxActions: 10, maxStates: 5, maxDepth: 2, maxDurationMs: 5000 },
    });

    expect(presses).toBe(2);
    expect(resets).toBe(3); // Initial reset, first preparation, verified retry restoration.
    expect(result.statistics.physicalActions).toBe(2);
    expect(result.statistics.explorationActions).toBe(2);
    expect(result.termination).toMatchObject({ reason: "driver-error", complete: false });
    expect(result.graph.actions).toHaveLength(0);
    expect(result.graph.focus.transitions).toHaveLength(0);
  });
});
