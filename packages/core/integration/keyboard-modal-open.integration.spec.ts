import { createServer, type Server } from "node:http";
import { expect, test } from "@playwright/test";
import { PlaywrightWebDriver } from "@tvdoctor/driver-web";
import type { StateSnapshot, UiNodeSnapshot } from "@tvdoctor/protocol";
import { compileIssueReplay, diagnoseKeyboardNavigation, executeReplay, explore } from "../src/index.js";
import type { CompiledReplayPlan } from "../src/replay-contracts.js";

function nodes(snapshot: StateSnapshot): readonly UiNodeSnapshot[] {
  if (snapshot.uiTree.status !== "available") throw new Error("Chromium did not expose the UI tree.");
  const flattened: UiNodeSnapshot[] = [];
  const pending = [...snapshot.uiTree.value];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry === undefined) continue;
    flattened.push(entry);
    pending.push(...entry.children);
  }
  const metadata = (snapshot as StateSnapshot & {
    readonly uiTreeMetadata?: { readonly status: string; readonly value?: { readonly truncated?: boolean } };
  }).uiTreeMetadata;
  if (metadata?.status !== "available" || metadata.value?.truncated !== false) {
    throw new Error("Chromium did not expose a complete UI tree.");
  }
  return flattened;
}

async function startFixture(): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const route = new URL(request.url ?? "/", "http://127.0.0.1");
    const fixed = route.searchParams.has("fixed");
    const modalId = route.searchParams.has("changed-id") ? "alternate-modal" : "preferences-modal";
    const modalName = route.searchParams.has("changed-name") ? "Unrelated preferences" : "Preferences";
    const removedOpener = route.searchParams.has("removed-opener");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    if (route.searchParams.has("focusloss")) {
      response.end(`<!doctype html><html lang="en"><head><title>Modal focus loss</title></head>
        <body><main><div id="focus-modal" role="dialog" aria-modal="true" aria-label="Keep focus">
          <button id="focus-action" type="button">Action</button>
          <button id="focus-cancel" type="button">Cancel</button>
        </div><button id="background-action" type="button">Background action</button></main>
        <script>
          const action = document.getElementById("focus-action");
          action.focus();
          document.addEventListener("keydown", (event) => {
            if (event.key !== "Tab" || !event.shiftKey) return;
            event.preventDefault();
            if (${JSON.stringify(fixed)}) {
              document.getElementById("focus-cancel").focus();
            } else {
              document.activeElement.blur();
            }
          });
        </script></body></html>`);
      return;
    }
    response.end(`<!doctype html><html lang="en"><head><title>Modal opener</title></head>
      <body><main>
        <button id="open-preferences" type="button">Open preferences</button>
        <div id="modal-host"></div>
      </main>
      <script>
        const trigger = document.getElementById("open-preferences");
        trigger.focus();
        trigger.addEventListener("click", () => {
          document.getElementById("modal-host").innerHTML =
            '<section id="${modalId}" role="dialog" aria-modal="true" aria-label="${modalName}">' +
            '<button id="save-preferences" type="button">Keep preferences</button></section>';
          if (${JSON.stringify(fixed)}) document.getElementById("save-preferences").focus();
          if (${JSON.stringify(removedOpener)}) trigger.remove();
        });
      </script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fixture did not bind a TCP port.");
  return {
    url: `http://127.0.0.1:${String(address.port)}/`,
    close: async () => await new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

test("production Chromium SELECT exposes a modal-open focus transfer failure and a corrected control", async () => {
  const fixture = await startFixture();
  const driver = new PlaywrightWebDriver({
    settle: { noResponseGraceMs: 10, quietWindowMs: 20, timeoutMs: 1_000 },
  });
  let originalPlan: CompiledReplayPlan | null = null;
  try {
    for (const fixed of [false, true]) {
      await driver.launch({
        id: fixed ? "modal-opener-fixed" : "modal-opener-broken",
        launchUri: fixed ? `${fixture.url}?fixed` : fixture.url,
      });
      const result = await explore(driver, {
        actions: ["SELECT"],
        replayActions: ["SELECT"],
        profile: "quick",
        budgets: { maxActions: 4, maxStates: 4, maxDepth: 1, maxDurationMs: 8_000 },
        settling: { strategy: "stable-snapshot", maxSnapshots: 2, requiredStableSnapshots: 2, pollIntervalMs: 10 },
      });
      const witnessed = result.graph.actions.filter((attempt) =>
        attempt.actionResult.outcome === "applied" && attempt.key === "SELECT"
        && attempt.beforeSnapshot.focusedElement.status === "available"
        && attempt.beforeSnapshot.focusedElement.value?.stableId === "open-preferences");
      expect(witnessed).toHaveLength(1);
      const observed = witnessed[0];
      if (observed === undefined) throw new Error("No observed modal opener action.");
      const beforeNodes = nodes(observed.beforeSnapshot);
      const afterNodes = nodes(observed.afterSnapshot);
      expect(observed.beforeSnapshot.location).toEqual(observed.afterSnapshot.location);
      expect(beforeNodes.filter((node) => node.modal === true && node.visible === true)).toHaveLength(0);
      expect(afterNodes.filter((node) => node.stableId === "preferences-modal")).toMatchObject([{
        role: "dialog", name: "Preferences", modal: true, visible: true,
      }]);
      expect(afterNodes.filter((node) => node.stableId === "open-preferences")).toMatchObject([{
        role: "button", name: "Open preferences", enabled: true, visible: true,
      }]);
      expect(observed.afterSnapshot.focusedElement).toMatchObject({
        status: "available",
        value: { stableId: fixed ? "save-preferences" : "open-preferences" },
      });
      const findings = diagnoseKeyboardNavigation(result).deterministicFindings.filter((finding) =>
        finding.issue.rule === "keyboard.modal-open-focus-not-transferred");
      if (fixed) {
        expect(findings).toHaveLength(0);
        if (originalPlan === null) throw new Error("Original deterministic replay was not compiled.");
        const replay = await executeReplay(driver, originalPlan);
        expect(replay.status, replay.reason?.message).toBe("fixed");
      } else {
        expect(findings).toHaveLength(1);
        expect(findings[0]?.issue).toMatchObject({
          confidence: "deterministic",
          severity: "high",
          transition: {
            fromElement: "open-preferences", action: "SELECT",
            expectedElement: "preferences-modal", observedElement: "open-preferences",
          },
          evidence: [expect.objectContaining({ kind: "deterministic-failure" }), expect.objectContaining({
            kind: "verified-fact", source: "tvdoctor.keyboard.modal-open/v1",
          })],
        });
        const witnessedModal = findings[0]?.issue.evidence.find((entry) => entry.kind === "verified-fact");
        if (witnessedModal === undefined) throw new Error("Missing modal identity evidence.");
        expect(JSON.parse(witnessedModal.summary)).toEqual({
          modal: { stableId: "preferences-modal", role: "dialog", name: "Preferences" },
          opener: { stableId: "open-preferences", role: "button", name: "Open preferences" },
        });
        const issue = findings[0]?.issue;
        if (issue === undefined) throw new Error("Missing original modal-open finding.");
        const compiled = compileIssueReplay(issue);
        expect(compiled.status).toBe("compiled");
        if (compiled.status !== "compiled") throw new Error("Original modal opener replay was unavailable.");
        expect(compiled.plan.keyboardOracle).toBe("modal-open-focus-not-transferred");
        originalPlan = compiled.plan;
        const replay = await executeReplay(driver, compiled.plan);
        expect(replay.status, replay.reason?.message).toBe("reproduced");
      }
    }
    if (originalPlan === null) throw new Error("Missing original modal opener replay.");
    for (const query of ["?fixed&changed-id", "?fixed&changed-name", "?fixed&removed-opener"]) {
      await driver.launch({ id: `adversarial-${query}`, launchUri: `${fixture.url}${query}` });
      const replay = await executeReplay(driver, originalPlan);
      expect(replay.status, `${query}: ${replay.reason?.message ?? "unexpected success"}`).toBe("inconclusive");
    }
  } finally {
    await driver.close();
    await fixture.close();
  }
});

test("production Chromium Shift+Tab blur of retained modal is deterministic while document root receives focus", async () => {
  const fixture = await startFixture();
  const driver = new PlaywrightWebDriver({
    settle: { noResponseGraceMs: 10, quietWindowMs: 20, timeoutMs: 1_000 },
  });
  let originalPlan: CompiledReplayPlan | null = null;
  try {
    for (const fixed of [false, true]) {
      await driver.launch({
        id: fixed ? "modal-focus-repaired" : "modal-focus-broken",
        launchUri: `${fixture.url}?focusloss${fixed ? "&fixed" : ""}`,
      });
      const result = await explore(driver, {
        actions: ["SHIFT_TAB"],
        replayActions: ["SHIFT_TAB"],
        profile: "quick",
        budgets: { maxActions: 4, maxStates: 4, maxDepth: 1, maxDurationMs: 8_000 },
        settling: { strategy: "stable-snapshot", maxSnapshots: 2, requiredStableSnapshots: 2, pollIntervalMs: 10 },
      });
      const attempt = result.graph.actions.find((entry) =>
        entry.key === "SHIFT_TAB" && entry.actionResult.outcome === "applied");
      if (attempt === undefined) throw new Error("Missing applied Shift+Tab witness.");
      expect(nodes(attempt.beforeSnapshot).filter((node) => node.stableId === "focus-modal")).toMatchObject([{
        role: "dialog", name: "Keep focus", modal: true, visible: true,
      }]);
      expect(nodes(attempt.afterSnapshot).filter((node) => node.stableId === "focus-modal")).toMatchObject([{
        role: "dialog", name: "Keep focus", modal: true, visible: true,
      }]);
      expect(attempt.afterSnapshot.location).toEqual(attempt.beforeSnapshot.location);
      if (!fixed) expect(attempt.afterSnapshot.focusedElement).toMatchObject({ status: "available", value: null });
      const issues = diagnoseKeyboardNavigation(result).deterministicFindings.filter((finding) =>
        finding.issue.rule === "keyboard.modal-tab-focus-loss");
      expect(issues).toHaveLength(fixed ? 0 : 1);
      if (!fixed) {
        expect(issues[0]?.issue.transition).toMatchObject({
          fromElement: "focus-action", action: "SHIFT_TAB",
          expectedElement: "focus-modal", observedElement: null,
        });
        const issue = issues[0]?.issue;
        if (issue === undefined) throw new Error("Missing original modal focus-loss finding.");
        const compiled = compileIssueReplay(issue);
        expect(compiled.status).toBe("compiled");
        if (compiled.status !== "compiled") throw new Error("Original null-focus replay was unavailable.");
        expect(compiled.plan.keyboardOracle).toBe("modal-tab-focus-loss");
        originalPlan = compiled.plan;
        const replay = await executeReplay(driver, compiled.plan);
        expect(replay.status, replay.reason?.message).toBe("reproduced");
      } else {
        if (originalPlan === null) throw new Error("Original null-focus replay was not compiled.");
        const replay = await executeReplay(driver, originalPlan);
        expect(replay.status, replay.reason?.message).toBe("fixed");
      }
    }
  } finally {
    await driver.close();
    await fixture.close();
  }
});
