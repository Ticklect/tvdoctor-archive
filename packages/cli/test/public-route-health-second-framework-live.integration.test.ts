import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chromium } from "playwright";
import { describe, expect, it } from "vitest";

import { installedFramework } from "../../../fixtures/framework-market/shared/runner.mjs";
import { startReactPublicRecovery } from "../../../fixtures/framework-market/react/public-recovery-server.mjs";
import { runCli, type CliContext } from "../src/cli.js";
import { createNodeCliOperations } from "../src/node-replay.js";
import { inspectReport } from "../src/node-triage.js";
import { verifyOriginalFindingWorkflow } from "../src/node-verify-workflow.js";
import { hashExpectedPublicMainText } from "../src/public-route-health.js";

const LIVE = process.env["TVDOCTOR_FRAMEWORK_MARKET_LIVE"] === "1";
// These expectations are independently authored before observing the missing page.
const HEADING = "Recovered React public invoices";
const MAIN_TEXT = `${HEADING} The React invoice documentation is available for independent developer acceptance.`;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function cli() {
  const operations = createNodeCliOperations();
  return async (args: readonly string[]) => {
    let stdout = "";
    let stderr = "";
    const context: CliContext = {
      environment: { nodeVersion: process.version, platform: process.platform,
        architecture: process.arch },
      operations: { ...operations, inspectReport,
        verifyOriginalFinding: (request) => verifyOriginalFindingWorkflow(request, { operations }) },
      io: { writeStdout: (value) => { stdout += value; },
        writeStderr: (value) => { stderr += value; } },
    };
    return { exit: await runCli(args, context), stdout, stderr };
  };
}

/** Vite transforms the entry; React renders the main document and hydrates it. */
describe.skipIf(!LIVE || !installedFramework("react"))(
  "React/Vite public document restoration with independent fresh QA", () => {
    it("proves real 404/410 originals and denies redirected, login, soft404 and counterfeit repairs", async () => {
      const root = await mkdtemp(join(tmpdir(), "tvdoctor-public-react-live-"));
      const state = join(root, "route-state.txt");
      let app: Awaited<ReturnType<typeof startReactPublicRecovery>> | undefined;
      try {
        await writeFile(state, "missing404");
        app = await startReactPublicRecovery(state);
        const url = `${app.origin}/public-recovery`;
        const request = async () => await fetch(url, { redirect: "manual" });
        expect((await request()).status).toBe(404);
        const config = join(root, "route-config.json");
        await writeFile(config, JSON.stringify({
          schemaVersion: "tvdoctor.public-route-health-config/v1",
          baseUrl: `${app.origin}/`, path: "/public-recovery", heading: HEADING,
          expectedMainTextSha256: hashExpectedPublicMainText(MAIN_TEXT),
        }));
        const invoke = cli();
        const capture = async (suffix: string) => await invoke([
          "route-health", "capture", "--config", config, "--authorized",
          "--output", join(root, `original-${suffix}`), "--json",
        ]);
        const first = await capture("404");
        expect(first.exit, first.stdout).toBe(1);
        expect(first.stderr).toBe("");
        const firstResult = JSON.parse(first.stdout) as {
          status: string; originalSha256: string; shouldFail: boolean;
        };
        expect(firstResult).toMatchObject({ status: "VERIFIED_ORIGINAL", shouldFail: true });
        expect(firstResult.originalSha256).toMatch(/^[a-f0-9]{64}$/u);
        const original = join(root, "original-404", "original.json");
        expect(sha(await readFile(original))).toBe(firstResult.originalSha256);
        expect(JSON.parse(await readFile(original, "utf8"))).toMatchObject({
          source: "chromium-main-frame-document-get", originalStatus: 404, redirects: 0,
        });

        await writeFile(state, "missing410");
        expect((await request()).status).toBe(410);
        const second = await capture("410");
        expect(second.exit, second.stdout).toBe(1);
        const secondResult = JSON.parse(second.stdout) as { originalSha256: string; status: string };
        expect(secondResult.status).toBe("VERIFIED_ORIGINAL");
        const old410 = join(root, "original-410", "original.json");
        expect(sha(await readFile(old410))).toBe(secondResult.originalSha256);
        expect(JSON.parse(await readFile(old410, "utf8"))).toMatchObject({
          source: "chromium-main-frame-document-get", originalStatus: 410, redirects: 0,
        });

        const verify = async (variant: string, evidence = original, pin = firstResult.originalSha256) =>
          await invoke(["route-health", "verify", "--config", config,
            "--original", evidence, "--sha256", pin, "--authorized",
            "--output", join(root, `verification-${variant}`), "--json"]);
        const missing410 = await verify("still-410", old410, secondResult.originalSha256);
        expect(missing410.exit, missing410.stdout).toBe(1);
        expect(JSON.parse(missing410.stdout)).toMatchObject({
          status: "REPRODUCED", regressionChecked: false,
        });

        const denied = [
          ["login-redirect", 302],
          ["login-shell", 200],
          ["soft404", 200],
          ["counterfeit-heading", 200],
          ["wrong-heading", 200],
          ["duplicate-heading", 200],
        ] as const;
        const publicOutputs = [first.stdout, second.stdout, missing410.stdout];
        for (const [variant, expectedStatus] of denied) {
          await writeFile(state, variant);
          const response = await request();
          expect(response.status, variant).toBe(expectedStatus);
          if (variant === "login-redirect") expect(response.headers.get("location")).toBe("/login");
          const checked = await verify(variant);
          expect(checked.exit, `${variant}: ${checked.stdout}`).toBe(3);
          expect(JSON.parse(checked.stdout)).toMatchObject({
            status: "INCONCLUSIVE", regressionChecked: false,
          });
          publicOutputs.push(checked.stdout);
        }

        await writeFile(state, "fixed");
        const healthy = await request();
        expect(healthy.status).toBe(200);
        expect(healthy.headers.get("content-type")).toContain("text/html");
        const serverRendered = await healthy.text();
        expect(serverRendered).toContain(`<h1>${HEADING}</h1>`);
        expect(serverRendered).toContain("/src/public-recovery-client.jsx");
        expect(serverRendered).toContain("/@vite/client");

        // The browser executes the Vite client entry and hydrates the React SSR markup.
        const browser = await chromium.launch({ headless: true });
        try {
          const page = await browser.newPage();
          await page.goto(url, { waitUntil: "domcontentloaded" });
          await expect.poll(async () => await page.locator("#root").getAttribute("data-hydrated"),
            { timeout: 10_000 }).toBe("true");
          await expect(page.getByRole("heading", { name: HEADING, exact: true }).count()).resolves.toBe(1);
          expect((await page.locator("main").innerText()).replace(/\s+/gu, " ").trim())
            .toBe(MAIN_TEXT);
        } finally { await browser.close(); }

        const repaired404 = await verify("repaired-404");
        expect(repaired404.exit, repaired404.stdout).toBe(0);
        expect(JSON.parse(repaired404.stdout)).toMatchObject({
          status: "FIXED", originalSha256: firstResult.originalSha256, regressionChecked: false,
        });
        const repaired410 = await verify("repaired-410", old410, secondResult.originalSha256);
        expect(repaired410.exit, repaired410.stdout).toBe(0);
        expect(JSON.parse(repaired410.stdout)).toMatchObject({ status: "FIXED",
          originalSha256: secondResult.originalSha256, regressionChecked: false });

        const accepted = await invoke(["route-health", "accept", "--config", config,
          "--original", original, "--sha256", firstResult.originalSha256, "--authorized",
          "--output", join(root, "acceptance"), "--json"]);
        expect(accepted.exit, accepted.stdout).toBe(0);
        expect(accepted.stderr).toBe("");
        const result = JSON.parse(accepted.stdout) as Record<string, unknown>;
        expect(result).toMatchObject({
          schemaVersion: "tvdoctor.public-route-health-accept/v1",
          status: "ROUTE_RESTORED", exitCode: 0, shouldFail: false,
          verification: { status: "FIXED", artifact: "verification/verification.json" },
          regression: { status: "COMPLETED", verified: 0,
            artifact: "regression/qa-summary.json" },
          postRegressionVerification: { status: "FIXED",
            artifact: "post-regression-verification/verification.json" },
        });
        const acceptanceArtifact = JSON.parse(await readFile(join(root, "acceptance",
          "route-health-accept.json"), "utf8")) as unknown;
        expect(acceptanceArtifact).toEqual(result);
        expect(JSON.parse(await readFile(join(root, "acceptance", "regression",
          "qa-summary.json"), "utf8"))).toMatchObject({ schemaVersion: "tvdoctor.qa/v1",
            source: "url", scanPolicy: { safeInteractions: false, safeLinks: false,
              mode: "quick", failOn: "any" } });
        expect(sha(await readFile(original))).toBe(firstResult.originalSha256);
        expect(sha(await readFile(old410))).toBe(secondResult.originalSha256);
        publicOutputs.push(repaired404.stdout, repaired410.stdout, accepted.stdout);
        const publicText = publicOutputs.join("\n");
        expect(publicText).not.toContain(HEADING);
        expect(publicText).not.toContain(MAIN_TEXT);
        expect(publicText).not.toContain(app.origin);
        expect(publicText).not.toContain(root);
      } finally {
        await app?.close();
        await rm(root, { recursive: true, force: true });
      }
    }, 240_000);
  },
);
