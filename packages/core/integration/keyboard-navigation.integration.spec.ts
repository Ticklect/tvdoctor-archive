import { expect, test } from "@playwright/test";
import { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import { diagnoseKeyboardNavigation, explore, createNavigationFocusGraphV2 } from "../src/index.js";

test("real Chromium keyboard scan records and diagnoses a modal focus escape", async ({ baseURL }) => {
  if (baseURL === undefined) throw new Error("The fixture server URL is required.");
  const driver = new PlaywrightWebDriver({
    settle: { noResponseGraceMs: 10, quietWindowMs: 20, timeoutMs: 500 },
  });
  await driver.launch({ id: "keyboard-modal-fixture", launchUri: `${baseURL}/keyboard-modal-leak.html` });
  try {
    const result = await explore(driver, {
      actions: ["TAB", "SHIFT_TAB"],
      replayActions: ["TAB", "SHIFT_TAB"],
      profile: "quick",
      budgets: { maxActions: 20, maxStates: 8, maxDepth: 3, maxDurationMs: 15_000 },
      settling: { strategy: "stable-snapshot", maxSnapshots: 2, requiredStableSnapshots: 2, pollIntervalMs: 10 },
    });
    const diagnostics = diagnoseKeyboardNavigation(result);
    expect(result.graph.actions.some((action) => action.key === "TAB" && action.actionResult.outcome === "applied")).toBe(true);
    expect(diagnostics.findings.some((finding) => finding.issue.rule === "keyboard.modal-focus-escape")).toBe(true);
    const graph = createNavigationFocusGraphV2(result, diagnostics);
    expect(graph.configuredActions).toEqual(["TAB", "SHIFT_TAB"]);
    expect(graph.transitions.some((transition) => transition.action === "TAB")).toBe(true);
    expect(graph.problems.some((problem) => problem.kind === "keyboard-modal-focus-escape")).toBe(true);
  } finally {
    await driver.close();
  }
});
