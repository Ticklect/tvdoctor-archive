import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { availableObservation, type RemoteKey, type StateSnapshot } from "@tvdoctor/protocol";
import type { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { createNodeAuditOperation } from "../src/node-audit.js";

describe("keyboard scan exploration wiring", () => {
  it("explores and replays Tab / Shift+Tab, records keyboard mode and omits TV navigation findings", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-keyboard-scan-"));
    let focusIndex = 0;
    const inputs: RemoteKey[] = [];
    const snapshot = (): StateSnapshot => ({
      capturedAt: "2026-10-11T20:00:00.000Z",
      location: availableObservation("https://example.test/keyboard"),
      focusedElement: availableObservation({
        stableId: `control-${String(focusIndex)}`,
        role: "button",
        name: focusIndex === 0 ? "First" : "Second",
      }),
      uiTree: availableObservation([0, 1].map((index) => ({
        stableId: `control-${String(index)}`,
        role: "button",
        name: index === 0 ? "First" : "Second",
        text: index === 0 ? "First" : "Second",
        bounds: { x: 50 + index * 160, y: 50, width: 120, height: 40 },
        visible: true,
        enabled: true,
        focusable: true,
        focused: index === focusIndex,
        modal: false,
        selectionState: null,
        valueNow: null,
        children: [],
      }))),
    });
    try {
      const operation = createNodeAuditOperation({
        createDriver: () => ({
          launch: async () => undefined,
          capabilities: async () => new Set(["remote-input", "ui-tree"]),
          reset: async () => { focusIndex = 0; },
          snapshot: async () => snapshot(),
          press: async (key: RemoteKey) => {
            inputs.push(key);
            if (key === "TAB") focusIndex = (focusIndex + 1) % 2;
            if (key === "SHIFT_TAB") focusIndex = (focusIndex + 1) % 2;
            return {
              key,
              outcome: "applied" as const,
              timing: { inputSentAtMs: Date.now() },
              postActionSnapshot: snapshot(),
            };
          },
          getPerformanceProfile: () => null,
          // The Chromium driver includes runtime pageerror telemetry; this
          // deterministic keyboard-only fixture deliberately observes none.
          getLastActionRuntimeEvidence: () => null,
          consumeActionRuntimeErrors: () => ({ events: [], droppedRecords: 0 }),
          close: async () => undefined,
        } as unknown as PlaywrightWebDriver),
      });

      const result = await operation({
        target: "https://example.test/keyboard",
        packs: ["navigation"],
        mode: "quick",
        inputMode: "keyboard",
        outputPath: join(root, "bundle"),
        searchQuery: "N",
        maxDurationMs: 10_000,
        navigationBudgets: { maxActions: 30, maxStates: 4, maxDepth: 2 },
        disableRepetitionCompression: true,
        screenshots: false,
      });

      expect(result.status, JSON.stringify(result.details)).not.toBe("failed");
      expect(inputs).toContain("TAB");
      expect(inputs).toContain("SHIFT_TAB");
      expect(inputs.every((key) => key === "TAB" || key === "SHIFT_TAB")).toBe(true);
      expect(result.details).toContain("Input mode: keyboard (Tab / Shift+Tab)");
      const graph = JSON.parse(await readFile(join(root, "bundle", "navigation-graph.json"), "utf8")) as {
        configuredActions: readonly string[];
        transitions: readonly { action: string }[];
      };
      expect(graph.configuredActions).toEqual(["TAB", "SHIFT_TAB"]);
      expect(graph.transitions.length).toBeGreaterThan(0);
      expect(graph.transitions.every((transition) => ["TAB", "SHIFT_TAB"].includes(transition.action))).toBe(true);
      const report = JSON.parse(await readFile(join(root, "bundle", "report.json"), "utf8")) as {
        target: { environment: { inputMode: string } };
        issues: readonly { rule: string }[];
        coverage: { actionsSent: number };
      };
      expect(report.target.environment.inputMode).toBe("keyboard");
      expect(report.issues.every((issue) => !issue.rule.startsWith("remote."))).toBe(true);
      expect(report.coverage.actionsSent).toBe(inputs.length);
      const ledger = JSON.parse(await readFile(join(root, "bundle", "stage-ledger.json"), "utf8")) as {
        inputMode: string;
        navigation: { statistics: { replayActions: number } };
      };
      expect(ledger.inputMode).toBe("keyboard");
      expect(ledger.navigation.statistics.replayActions).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
