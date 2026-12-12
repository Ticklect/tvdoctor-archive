import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli, type CliContext } from "../src/cli.js";
import { serveLocalUi, type LocalUiServer } from "../src/local-ui.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";
import { hashExpectedPublicMainText } from "../src/public-route-health.js";
import { chromium, type Browser } from "playwright";
import { installedFramework, startFramework } from "../../../fixtures/framework-market/shared/runner.mjs";

const LIVE = process.env["TVDOCTOR_FRAMEWORK_MARKET_LIVE"] === "1";
const STATE_ENV = "TVDOCTOR_PUBLIC_RECOVERY_STATE_FILE";
const HEADING = "Recovered public invoices";
const HEALTHY_MAIN = `${HEADING} The invoice documentation is available for the developer acceptance check.`;

describe.skipIf(!LIVE || !installedFramework("next"))("real Next.js public recovery via localhost UI", () => {
  it("captures a broken route, rejects counterfeit repair and accepts genuine repair with fresh QA", async () => {
    const root = await mkdtemp(join(tmpdir(), "tvdoctor-route-ui-live-"));
    const state = join(root, "private-state.txt");
    const previous = process.env[STATE_ENV];
    process.env[STATE_ENV] = state;
    let ui: LocalUiServer | undefined;
    let dashboardBrowser: Browser | undefined;
    let app: Awaited<ReturnType<typeof startFramework>> | undefined;
    try {
      await writeFile(state, "missing");
      app = await startFramework("next", `route-ui-${randomUUID()}`);
      const operations = createNodeCliOperations();
      ui = await serveLocalUi({ outputRoot: join(root, "ui"),
        async runScan() { throw new Error("unexpected old scanner"); },
        async runRouteHealth(request) {
          let stdout = "";
          let stderr = "";
          const ctx: CliContext = {
            environment: { nodeVersion: process.version, platform: process.platform,
              architecture: process.arch }, signal: request.signal,
            operations: { ...operations, inspectReport,
              verifyOriginalFinding: (input) => verifyOriginalFindingWorkflow(input, { operations }) },
            io: { writeStdout: (chunk) => { stdout += chunk; },
              writeStderr: (chunk) => { stderr += chunk; } },
          };
          const args = ["route-health", request.action, "--config", request.configPath,
            "--authorized", "--output", request.outputPath,
            ...(request.action === "accept" && request.originalPath !== undefined
              && request.originalSha256 !== undefined
              ? ["--original", request.originalPath, "--sha256", request.originalSha256] : []),
            "--json"];
          const code = await runCli(args, ctx);
          expect(stderr).toBe("");
          const outcome = JSON.parse(stdout) as {
            schemaVersion: string; exitCode: number; shouldFail: boolean;
          };
          expect(outcome.exitCode).toBe(code);
          expect(outcome.shouldFail).toBe(code !== 0);
          return outcome as Awaited<ReturnType<NonNullable<Parameters<typeof serveLocalUi>[0]["runRouteHealth"]>>>;
        },
      });
      const page = await (await fetch(ui.url)).text();
      expect(page).toContain('id="workflow-route-health"');
      expect(page).toContain('id="route-health-accept"');
      const token = /name="tvdoctor-csrf" content="([^"]+)"/u.exec(page)?.[1];
      if (token === undefined) throw new Error("Missing localhost CSRF token.");
      dashboardBrowser = await chromium.launch({ headless: true });
      const dashboard = await dashboardBrowser.newPage();
      await dashboard.goto(ui.url, { waitUntil: "domcontentloaded" });
      await dashboard.locator("#workflow-route-health").check();
      await dashboard.locator("#target").fill(`${app.origin}/`);
      await dashboard.locator("#route-health-path").fill("/public-recovery");
      await dashboard.locator("#route-health-heading").fill(HEADING);
      await dashboard.locator(".route-health-hash-helper summary").click();
      await dashboard.locator("#route-health-main-text").fill(HEALTHY_MAIN);
      await dashboard.locator("#route-health-compute-sha").click();
      await dashboard.waitForFunction(() => {
        const field = document.getElementById("route-health-sha") as HTMLInputElement | null;
        return field !== null && /^[a-f0-9]{64}$/.test(field.value);
      }, undefined, { timeout: 10_000 });
      expect(await dashboard.locator("#route-health-sha").inputValue())
        .toBe(hashExpectedPublicMainText(HEALTHY_MAIN));
      expect(await dashboard.locator("#route-health-main-text").inputValue()).toBe("");
      await dashboard.locator("#route-health-authorized").check();
      const status = async () => (await (await fetch(`${ui?.url}/api/status`)).json()) as
        Record<string, unknown>;
      const terminal = async (type: string, excludeId?: string) => {
        for (let index = 0; index < 300; index += 1) {
          const result = await status();
          if (result["type"] === type && result["id"] !== excludeId
            && ["completed", "partial", "failed", "cancelled"].includes(String(result["state"]))) {
            return result;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error("Local public route operation timed out.");
      };
      await dashboard.locator("#start").click();
      const original = await terminal("route-health");
      expect(original).toMatchObject({ state: "completed", type: "route-health",
        routeHealth: { status: "VERIFIED_ORIGINAL", acceptReady: true } });
      const originalId = String(original["id"]);
      const digest = (original["routeHealth"] as { originalSha256: string }).originalSha256;
      expect(digest).toMatch(/^[0-9a-f]{64}$/u);
      await dashboard.waitForFunction(() => {
        const button = document.getElementById("route-health-accept") as HTMLButtonElement | null;
        return button !== null && !button.hidden && !button.disabled;
      }, undefined, { timeout: 20_000 });
      expect(await dashboard.locator("#route-health-original-pin").textContent()).toBe(digest);
      const bytes = await readFile(join(root, "ui", originalId, "original.json"));

      await writeFile(state, "counterfeit-heading");
      await dashboard.locator("#route-health-accept").click();
      const counterfeit = await terminal("route-health-accept", originalId);
      expect(counterfeit["state"]).toBe("partial");
      expect((counterfeit["routeHealthAcceptance"] as { status: string }).status).toBe("INCONCLUSIVE");
      expect(counterfeit["routeHealthOriginalId"]).toBe(originalId);
      await writeFile(state, "fixed");
      await dashboard.waitForFunction(() => {
        const retry = document.getElementById("route-health-retry") as HTMLButtonElement | null;
        return retry !== null && !retry.hidden && !retry.disabled;
      }, undefined, { timeout: 20_000 });
      await dashboard.locator("#route-health-retry").click();
      const repaired = await terminal("route-health-accept", String(counterfeit["id"]));
      expect(repaired).toMatchObject({ state: "completed", type: "route-health-accept",
        routeHealthAcceptance: { status: "ROUTE_RESTORED",
          verification: { status: "FIXED" },
          postRegressionVerification: { status: "FIXED" },
          regression: { status: "COMPLETED", verified: 0 } } });
      const publicJson = JSON.stringify(repaired);
      expect(publicJson).not.toContain(app.origin);
      expect(publicJson).not.toContain(HEADING);
      expect(publicJson).not.toContain(root);
      expect((await readFile(join(root, "ui", originalId, "original.json"))).equals(bytes)).toBe(true);
      const acceptance = repaired["routeHealthAcceptance"] as {
        links: { summary: string; regression: string } };
      expect((await fetch(ui.url + acceptance.links.summary)).status).toBe(200);
      expect((await fetch(ui.url + acceptance.links.regression)).status).toBe(200);
      await dashboard.waitForFunction(() =>
        document.getElementById("route-health-accept-detail")?.textContent?.includes("ROUTE RESTORED"),
      undefined, { timeout: 20_000 });
      expect(await dashboard.locator("#route-health-final-status").textContent()).toContain("FIXED");
      // Browsing the original within this session must not rebaseline it or
      // let the live poll overwrite the previous result until explicitly back.
      await dashboard.locator("#history-refresh").click();
      const oldRow = dashboard.locator(`#history-list button[data-job-id="${originalId}"]`);
      await oldRow.waitFor({ state: "visible", timeout: 10_000 });
      await oldRow.click();
      await dashboard.waitForFunction(() =>
        document.getElementById("results-heading")?.textContent === "Previous run result",
      undefined, { timeout: 10_000 });
      expect(await dashboard.locator("#route-health-original-pin").textContent()).toBe(digest);
      expect(await dashboard.locator("#route-health-accept").isHidden()).toBe(true);
      const configLink = dashboard.locator(`#report-links a[href="/api/route-health/${originalId}/config"]`);
      await configLink.waitFor({ state: "visible", timeout: 10_000 });
      const configResponse = await fetch(ui.url + `/api/route-health/${originalId}/config`);
      expect(configResponse.status).toBe(200);
      expect(await configResponse.json()).toMatchObject({
        baseUrl: app.origin, path: "/public-recovery", heading: HEADING,
      });
      await dashboard.waitForTimeout(2400);
      expect(await dashboard.locator("#results-heading").textContent()).toBe("Previous run result");
      await dashboard.locator("#history-back-live").click();
      expect(await dashboard.locator("#results-heading").textContent()).toBe("Latest result");
      expect(await dashboard.locator("#route-health-accept-detail").textContent())
        .toContain("ROUTE RESTORED");
    } finally {
      await dashboardBrowser?.close();
      await ui?.close();
      await app?.close();
      if (previous === undefined) Reflect.deleteProperty(process.env, STATE_ENV);
      else process.env[STATE_ENV] = previous;
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
