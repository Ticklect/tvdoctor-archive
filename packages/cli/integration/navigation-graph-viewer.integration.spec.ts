import { expect, test } from "@playwright/test";
import type { NavigationFocusGraphV2 } from "@tvdoctor/core";
import { renderNavigationGraphViewer } from "../src/navigation-graph-viewer.js";

function graph(): NavigationFocusGraphV2 {
  return {
    schemaVersion: "tvdoctor.navigation-focus-graph/v2",
    coverage: "partial", configuredActions: ["TAB", "SHIFT_TAB"],
    screens: [{
      key: "screen-a", confidence: "high", firstSeenPath: [], shortestKnownPath: [],
      focusTargetKeys: ["focus-a", "focus-b"],
    }],
    focusTargets: [
      { key: "focus-a", screenKey: "screen-a", focusFingerprint: "fp-a", confidence: "high",
        firstSeenPath: [], shortestKnownPath: [],
        observation: { status: "present", reason: null, evidenceClassification: "verified-fact", element: { stableId: "a", role: "button", name: "First control", bounds: null } } },
      { key: "focus-b", screenKey: "screen-a", focusFingerprint: "fp-b", confidence: "high",
        firstSeenPath: ["TAB"], shortestKnownPath: ["TAB"],
        observation: { status: "present", reason: null, evidenceClassification: "verified-fact", element: { stableId: "b", role: "link", name: "Second control", bounds: null } } },
    ],
    transitions: [{
      key: "edge-a-b", fromScreenKey: "screen-a", fromFocusTargetKey: "focus-a", action: "TAB",
      toScreenKey: "screen-a", toFocusTargetKey: "focus-b", observedScreenKey: "screen-a",
      observedFocusTargetKey: "focus-b", outcome: "applied", reproductionPath: ["TAB"],
      evidenceClassification: "verified-fact",
    }],
    problems: [], cycles: [],
    coverageSummary: {
      observedScreens: 1, observedFocusTargets: 2, observedTransitions: 1,
      locallyCompleteFocusTargetKeys: [],
      frontier: { status: "deferred", category: "budget", reason: "max-duration", remainingFrontierEntries: 1, remainingCandidateActions: 1, deferredStates: 0 },
    },
  };
}

test("offline graph viewer allows focus selection, filtering, and keyboard navigation", async ({ page }) => {
  await page.setContent(renderNavigationGraphViewer(graph(), "keyboard"));
  await expect(page.locator("#coverage")).toContainText("PARTIAL");
  await expect(page.locator("#metric-focus")).toHaveText("2");
  await expect(page.locator("#map .node")).toHaveCount(2);

  await page.locator("#map .node").nth(1).click();
  await expect(page.locator("#detail-name")).toHaveText("Second control");
  await expect(page.locator("#detail-path")).toHaveText("TAB");
  await expect(page.locator("#map .edge.active")).toHaveCount(1);

  await page.getByRole("searchbox", { name: "Search controls" }).fill("First");
  await expect(page.locator("#map .node")).toHaveCount(1);
  await page.getByRole("searchbox", { name: "Search controls" }).fill("missing text");
  await expect(page.locator("#empty")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search controls" }).fill("");

  await page.locator("#map .node").first().focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#detail-name")).toHaveText("First control");
});
