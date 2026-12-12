import { randomUUID } from "node:crypto";

import { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import type { StateSnapshot, UiNodeSnapshot } from "@tvdoctor/protocol";
import { describe, expect, it } from "vitest";

import { startFramework } from "../../../fixtures/framework-market/shared/runner.mjs";

// Run separately under the exclusive Chromium slot:
// TVDOCTOR_MARKET_NEXT_EVIDENCE_DIAGNOSTIC=1 npx vitest run --config vitest.config.ts packages/cli/test/market-next-evidence-diagnostic.integration.test.ts
const LIVE = process.env["TVDOCTOR_MARKET_NEXT_EVIDENCE_DIAGNOSTIC"] === "1";
const ORIGINAL_FOCUS = "Review export";
const AUTH_HEADING = "Next.js workspace";
const READINESS_MS = 2_500;

interface ReadinessProbe {
  readonly sameUrl: boolean;
  readonly originMatches: boolean;
  readonly headingVisible: boolean;
  readonly buttonVisible: boolean;
  readonly actualButtonFocused: boolean;
  readonly snapshotFocusAvailable: boolean;
  readonly focusedIdentityMatches: boolean;
  readonly focusedRoleMatches: boolean;
  readonly focusedNameMatches: boolean;
  readonly focusedStableIdPresent: boolean;
  readonly treeAvailable: boolean;
  readonly matchingTreeNodes: number;
  readonly matchingTreeNodeReady: boolean;
  readonly stableIdNullVsUndefined: boolean;
  readonly strictStableIdEqual: boolean;
  readonly semanticWitness: boolean;
  readonly productionGateWitness: boolean;
}

function focusedIdentity(snapshot: StateSnapshot): string | null {
  if (snapshot.focusedElement.status !== "available") return null;
  const target = snapshot.focusedElement.value;
  return [target?.stableId, target?.name, target?.role]
    .map((value) => value?.trim())
    .find((value) => value !== undefined && value !== "") ?? null;
}

/** Mirror each gate of modalFocusReady without copying page content into output. */
async function probe(driver: PlaywrightWebDriver, target: string): Promise<ReadinessProbe> {
  const page = driver.getPage();
  const button = page.getByRole("button", { name: ORIGINAL_FOCUS, exact: true });
  const heading = page.getByRole("heading", { name: AUTH_HEADING, exact: true });
  const [buttonCount, headingCount, snapshot] = await Promise.all([
    button.count(), heading.count(), driver.snapshot(),
  ]);
  const liveUrl = page.url();
  const sameUrl = liveUrl === target;
  let originMatches = false;
  if (snapshot.location.status === "available") {
    try { originMatches = new URL(snapshot.location.value).origin === new URL(target).origin; }
    catch { /* A redacted or unavailable location must fail the production gate. */ }
  }
  const focused = snapshot.focusedElement.status === "available"
    ? snapshot.focusedElement.value : null;
  const matches: UiNodeSnapshot[] = [];
  if (snapshot.uiTree.status === "available") {
    const pending = [...snapshot.uiTree.value];
    let examined = 0;
    while (pending.length > 0 && examined < 4_096) {
      const node = pending.shift();
      if (node === undefined) break;
      examined++;
      if ((node.stableId?.trim() || node.name?.trim()) === ORIGINAL_FOCUS) matches.push(node);
      pending.push(...node.children);
    }
    // An over-budget tree must never qualify as unique.
    if (pending.length > 0) matches.push(...pending);
  }
  const treeMatch = matches.length === 1 ? matches[0] : undefined;
  const focusedIdentityMatches = focusedIdentity(snapshot) === ORIGINAL_FOCUS;
  const treeMatchReady = treeMatch !== undefined
    && treeMatch.focused === true && treeMatch.visible === true
    && treeMatch.enabled === true && treeMatch.focusable === true
    && treeMatch.role === focused?.role && treeMatch.name === focused?.name;
  const stableIdNullVsUndefined = treeMatch?.stableId === null && focused?.stableId === undefined;
  const strictStableIdEqual = treeMatch !== undefined
    && treeMatch.stableId === focused?.stableId;
  const semanticWitness = sameUrl && originMatches && focusedIdentityMatches
    && treeMatchReady && buttonCount === 1;
  return {
    sameUrl, originMatches,
    headingVisible: headingCount === 1 && await heading.isVisible(),
    buttonVisible: buttonCount === 1 && await button.isVisible(),
    actualButtonFocused: buttonCount === 1
      && await button.evaluate((element) => element === document.activeElement),
    snapshotFocusAvailable: snapshot.focusedElement.status === "available"
      && focused !== null,
    focusedIdentityMatches,
    focusedRoleMatches: focused?.role === "button",
    focusedNameMatches: focused?.name === ORIGINAL_FOCUS,
    focusedStableIdPresent: typeof focused?.stableId === "string"
      && focused.stableId.trim().length > 0,
    treeAvailable: snapshot.uiTree.status === "available",
    matchingTreeNodes: matches.length,
    matchingTreeNodeReady: treeMatchReady,
    stableIdNullVsUndefined, strictStableIdEqual, semanticWitness,
    productionGateWitness: semanticWitness && strictStableIdEqual,
  };
}

describe.skipIf(!LIVE)("real Next.js evidence readiness in a restored HttpOnly session", () => {
  it("isolates authentication, hydration, focused identity and the exact modalFocusReady blocker", async () => {
    const secret = `next-evidence-diagnostic-${randomUUID()}`;
    const gateway = await startFramework("next", secret);
    const auth = new PlaywrightWebDriver({
      browserLaunchOptions: { handleSIGINT: false },
      settle: { ambientChurnEscape: true },
    });
    let restored: PlaywrightWebDriver | undefined;
    try {
      const target = `${gateway.origin}/app/invoices`;
      await auth.launch({ id: "next-gateway-login", launchUri: `${gateway.origin}/login` });
      const page = auth.getPage();
      await page.getByRole("textbox", { name: "Workspace passphrase" }).fill(secret);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL(target, { timeout: 12_000 });
      await page.getByRole("heading", { name: AUTH_HEADING, exact: true })
        .waitFor({ state: "visible", timeout: 12_000 });
      await page.getByRole("button", { name: ORIGINAL_FOCUS, exact: true })
        .waitFor({ state: "visible", timeout: 12_000 });

      const state = await page.context().storageState();
      const session = state.cookies.find((cookie) => cookie.name === "market-session");
      expect(session?.httpOnly).toBe(true);
      expect(gateway.events).toContain("login-approved");
      await auth.close();

      // This matches the CLI's createSessionDriver path: a separate browser
      // context with exactly the stored HttpOnly session, then a direct route launch.
      restored = new PlaywrightWebDriver({
        browserLaunchOptions: { handleSIGINT: false },
        contextOptions: { storageState: state },
        settle: { ambientChurnEscape: true },
      });
      await restored.launch({ id: "next-isolated-evidence", launchUri: target });

      const began = performance.now();
      let samples = 0;
      let semanticStreak = 0;
      let gateStreak = 0;
      let everSemantic = false;
      let everGate = false;
      let everNullUndefinedMismatch = false;
      let everAuthHeading = false;
      let everActualFocus = false;
      let lastSemantic = false;
      let lastGate = false;
      let latest: ReadinessProbe | undefined;
      while (performance.now() - began < READINESS_MS) {
        const current = await probe(restored, target);
        samples++;
        latest = current;
        everSemantic ||= current.semanticWitness;
        everGate ||= current.productionGateWitness;
        everNullUndefinedMismatch ||= current.semanticWitness
          && current.stableIdNullVsUndefined && !current.strictStableIdEqual;
        everAuthHeading ||= current.headingVisible;
        everActualFocus ||= current.actualButtonFocused;
        semanticStreak = current.semanticWitness && lastSemantic ? semanticStreak + 1
          : current.semanticWitness ? 1 : 0;
        gateStreak = current.productionGateWitness && lastGate ? gateStreak + 1
          : current.productionGateWitness ? 1 : 0;
        lastSemantic = current.semanticWitness;
        lastGate = current.productionGateWitness;
        if (semanticStreak >= 2 && everNullUndefinedMismatch) break;
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      // Report only bounded booleans/counts. No session tokens, URLs, DOM text,
      // page console messages or raw Playwright storage state leave this test.
      const diagnostic = {
        httpOnlyCookieRestored: session?.httpOnly === true,
        sameProtectedRoute: latest?.sameUrl === true,
        authHeadingSeen: everAuthHeading,
        reviewExportFocusedInDom: everActualFocus,
        originalFocusedIdentityEverRestored: everSemantic,
        consecutiveSemanticWitnesses: semanticStreak >= 2,
        productionGateEverPassed: everGate,
        consecutiveProductionGateWitnesses: gateStreak >= 2,
        nullUndefinedStableIdMismatchObserved: everNullUndefinedMismatch,
        samples,
        final: latest,
      };
      process.stdout.write(`NEXT_EVIDENCE_DIAGNOSTIC ${JSON.stringify(diagnostic)}\n`);
      expect(latest?.sameUrl, "The isolated browser must remain on the original protected route")
        .toBe(true);
      expect(everAuthHeading, "The saved HttpOnly session must restore authenticated Next content")
        .toBe(true);
      expect(everActualFocus, "Hydration should focus the actual authored Review export control")
        .toBe(true);
      expect(everSemantic, "An actual original semantic focus witness should be observable")
        .toBe(true);
    } finally {
      await restored?.close();
      await auth.close();
      await gateway.close();
    }
  }, 120_000);
});
